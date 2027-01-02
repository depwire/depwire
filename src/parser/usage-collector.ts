import { canonicalPath, canonicalSymbolId } from '../graph/paths.js';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getParser } from './wasm-init.js';
import type { SymbolNode, SymbolKind } from './types.js';
import type { Binding, Declaration, Expr, FileUsage, Member, Type, UseKind } from './usage-model.js';

type Scope = { names: Map<string, number>; parent?: Scope; isFunction?: boolean };
type FunctionState = { declaration: Declaration; thisOf?: number; /** `function f(this: X)` */ thisType?: Type };

const UNKNOWN: Expr = ['unknown'];
const BASIC: Expr = ['basic'];
const BASIC_TYPE: Type = ['basic'];
/** Methods of lists and promises that give what their callback returns. */
const GIVES_RESULTS = new Set(['map', 'flatMap', 'then']);
const PLAIN_TYPES = new Set(['string', 'number', 'boolean', 'void']);
const UNKNOWN_TYPE: Type = ['unknown'];
const FUNCTIONS = new Set(['function_declaration', 'generator_function_declaration', 'function_expression', 'function',
  'generator_function', 'arrow_function', 'method_definition', 'function_signature']);
const FUNCTION_VALUES = new Set(['function_expression', 'function', 'generator_function', 'arrow_function']);
/** What can stand between a declaration and the comment that describes it. */
const COMMENTED = new Set(['variable_declarator', 'lexical_declaration', 'variable_declaration', 'assignment_expression',
  'expression_statement', 'export_statement', 'pair']);
const BLOCKS = new Set(['statement_block', 'for_statement', 'for_in_statement', 'switch_body', 'class_static_block', 'catch_clause']);
const PLAIN_NAME = /^#?[\p{L}_$][\p{L}\p{N}_$]*$/u;

/** Reads the names, values and uses of one parsed file, and adds symbols for functions set on objects. */
export function collectUsage(
  root: SyntaxNode,
  filePath: string,
  symbols: SymbolNode[],
  resolveModule: (specifier: string) => string | null,
): FileUsage {
  // Windows paths become graph paths here, because canonicalParsedFile does not look inside.
  return new Collector(root, canonicalPath(filePath), symbols, resolveModule).run();
}

/** Where the brace opened just before `start` closes. */
function closingBrace(text: string, start: number): number {
  let end = start;
  for (let depth = 1; end < text.length; end++) {
    if (text[end] === '{') depth++;
    else if (text[end] === '}' && --depth === 0) break;
  }
  return end;
}

const isThisParameter = (node: SyntaxNode): boolean => (node.childForFieldName('pattern') ?? node.namedChild(0))?.type === 'this';

/** A plain `{}` already has a `constructor`, which is a real member name here. */
const noMembers = (): Record<string, Member> => Object.create(null);

class Collector {
  private readonly bindings: Binding[] = [];
  private readonly declarations: Declaration[] = [];
  private readonly usage: FileUsage;
  private readonly openNames = new Set<string>();
  private readonly symbolsAt = new Map<string, SymbolNode[]>();
  private readonly claimed = new Set<string>();
  private readonly symbolIds: Set<string>;
  private readonly objectCounts = new Map<string, number>();
  private readonly expandos = new Map<number, number>();
  private readonly fileId: string;
  private scope: Scope = { names: new Map(), isFunction: true };
  private owner: string;
  private functions: FunctionState[] = [];
  private isModule = false;
  /** JavaScript writes its types in comments. */
  private readonly isJavaScript: boolean;
  private inComment = false;

  constructor(
    private readonly root: SyntaxNode,
    private readonly filePath: string,
    private readonly symbols: SymbolNode[],
    private readonly resolveModule: (specifier: string) => string | null,
  ) {
    this.fileId = `${filePath}::__file__`;
    this.owner = this.fileId;
    this.isJavaScript = /\.[cm]?jsx?$/.test(filePath);
    this.symbolIds = new Set(symbols.map(symbol => canonicalSymbolId(symbol.id)));
    for (const symbol of symbols) {
      const key = `${symbol.name}@${symbol.startLine}`;
      const list = this.symbolsAt.get(key);
      if (list) list.push(symbol); else this.symbolsAt.set(key, [symbol]);
    }
    this.usage = { bindings: this.bindings, declarations: this.declarations, exports: Object.create(null), wildcards: [], uses: [] };
  }

  run(): FileUsage {
    this.hoist(this.root);
    if (this.isJavaScript) this.bindCommentTypes();
    for (const child of this.root.namedChildren) if (child) this.visit(child);
    if (!this.isModule) this.usage.script = true;
    this.usage.exports = { ...this.usage.exports };
    if (this.openNames.size) this.usage.open = [...this.openNames];
    return this.usage;
  }

  // ── Names ────────────────────────────────────────────────

  private line(node: SyntaxNode): number { return node.startPosition.row + 1; }

  private symbolAt(name: string, node: SyntaxNode, kinds?: SymbolKind[]): string | undefined {
    if (this.inComment) return undefined;
    const found = this.symbolsAt.get(`${name}@${this.line(node)}`)?.find(symbol => !kinds || kinds.includes(symbol.kind));
    return found && canonicalSymbolId(found.id);
  }

  private bind(scope: Scope, name: string, binding: Binding): number {
    const existing = scope.names.get(name);
    if (existing !== undefined) {
      // A name can be both a value and a type, and a function can have several signatures.
      const old = this.bindings[existing];
      for (const key of ['symbol', 'value', 'type', 'typeOf'] as const) {
        if (old[key] === undefined && binding[key] !== undefined) (old as Record<string, unknown>)[key] = binding[key];
      }
      return existing;
    }
    this.bindings.push(binding);
    scope.names.set(name, this.bindings.length - 1);
    return this.bindings.length - 1;
  }

  private find(name: string): number | undefined {
    for (let scope: Scope | undefined = this.scope; scope; scope = scope.parent) {
      const found = scope.names.get(name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  private named(name: string): Expr {
    const found = this.find(name);
    if (found !== undefined) return ['local', found];
    this.openNames.add(name);
    return ['global', name];
  }

  private declare(declaration: Declaration): number {
    this.declarations.push(declaration);
    return this.declarations.length - 1;
  }

  private use(node: SyntaxNode, kind: UseKind, expr: Expr): void {
    if (expr[0] === 'local') {
      const binding = this.bindings[expr[1]];
      if (!binding.symbol && !['import', 'module', 'member'].includes(binding.value?.[0] ?? '')) return;
    }
    if (expr[0] === 'member' && (expr[1][0] === 'basic' || expr[1][0] === 'external')) return;
    this.usage.uses.push([this.owner, this.line(node), kind, expr]);
  }

  private inScope<T>(run: () => T, isFunction = false): T {
    this.scope = { names: new Map(), parent: this.scope, isFunction };
    try { return run(); } finally { this.scope = this.scope.parent!; }
  }

  private inside<T>(owner: string | undefined, run: () => T): T {
    const before = this.owner;
    if (owner) this.owner = owner;
    try { return run(); } finally { this.owner = before; }
  }

  /** Declares the names of a block before its code is read, because code can use a name above its declaration. */
  private hoist(block: SyntaxNode): void {
    for (const child of block.namedChildren) {
      if (!child) continue;
      this.hoistStatement(child);
    }
    if (this.scope.isFunction && /\bvar\b/.test(block.text)) this.hoistVars(block);
  }

  private hoistVars(node: SyntaxNode): void {
    for (const child of node.namedChildren) {
      if (!child || FUNCTIONS.has(child.type) || child.type === 'class_body') continue;
      if (child.type === 'variable_declaration') this.hoistVariables(child);
      this.hoistVars(child);
    }
  }

  private hoistStatement(node: SyntaxNode): void {
    const name = node.childForFieldName('name');
    switch (node.type) {
      case 'export_statement':
      case 'ambient_declaration': {
        this.isModule ||= node.type === 'export_statement';
        for (const child of node.namedChildren) if (child) this.hoistStatement(child);
        return;
      }
      case 'expression_statement':
        // `namespace X {}` is an expression in this grammar.
        if (node.namedChild(0)?.type === 'internal_module') this.hoistStatement(node.namedChild(0)!);
        return;
      case 'import_statement': this.isModule = true; this.hoistImport(node); return;
      case 'function_declaration':
      case 'generator_function_declaration':
      case 'function_signature': {
        if (!name) return;
        const symbol = this.symbolAt(name.text, node, ['function']);
        const index = this.declare({ kind: 'function', symbol, members: noMembers(), statics: noMembers() });
        const binding = this.bind(this.scope, name.text, { symbol, value: ['declaration', index] });
        // An overload shares one declaration with its implementation.
        const value = this.bindings[binding].value;
        if (value?.[0] === 'declaration') {
          this.prepared.set(node.id, value[1]);
          this.declarations[value[1]].symbol ??= symbol;
        }
        return;
      }
      case 'class_declaration':
      case 'abstract_class_declaration':
      case 'class': {
        if (!name) return;
        const symbol = this.symbolAt(name.text, node, ['class']);
        const index = this.declare({ kind: 'class', symbol, members: noMembers(), statics: noMembers() });
        this.prepared.set(node.id, index);
        this.bind(this.scope, name.text, { symbol, value: ['declaration', index], typeOf: index });
        return;
      }
      case 'interface_declaration':
      case 'type_alias_declaration': {
        if (!name) return;
        const isAlias = node.type === 'type_alias_declaration';
        const symbol = this.symbolAt(name.text, node, [isAlias ? 'type_alias' : 'interface']);
        const old = this.scope.names.get(name.text);
        const merged = old === undefined ? undefined : this.bindings[old].typeOf;
        const index = typeof merged === 'number' ? merged : this.declare({ kind: isAlias ? 'alias' : 'interface', symbol, members: noMembers() });
        this.prepared.set(node.id, index);
        this.bind(this.scope, name.text, { symbol, typeOf: index });
        return;
      }
      case 'enum_declaration': {
        if (!name) return;
        const symbol = this.symbolAt(name.text, node, ['enum']);
        const index = this.declare({ kind: 'enum', symbol, members: noMembers() });
        this.bind(this.scope, name.text, { symbol, value: ['declaration', index], typeOf: index });
        return;
      }
      case 'internal_module':
      case 'module': {
        if (name?.type !== 'identifier') return;
        const symbol = this.symbolAt(name.text, node);
        const index = this.declare({ kind: 'module', symbol, members: noMembers(), statics: noMembers() });
        this.prepared.set(node.id, index);
        this.bind(this.scope, name.text, { symbol, value: ['declaration', index], typeOf: index });
        return;
      }
      case 'lexical_declaration': this.hoistVariables(node); return;
    }
  }

  /** Declarations made while hoisting, by syntax node. */
  private readonly prepared = new Map<number, number>();

  private hoistVariables(node: SyntaxNode): void {
    for (const declarator of node.namedChildren) {
      if (declarator?.type !== 'variable_declarator') continue;
      const name = declarator.childForFieldName('name');
      if (name) this.bindPattern(name, undefined, declarator);
    }
  }

  /** Binds every name in a pattern. `value` is what the whole pattern receives, when known. */
  private bindPattern(pattern: SyntaxNode, value: Expr | undefined, declarator?: SyntaxNode, type?: Type): void {
    switch (pattern.type) {
      case 'identifier':
      case 'shorthand_property_identifier_pattern': {
        const symbol = declarator && this.symbolAt(pattern.text, declarator, ['variable', 'function', 'constant']);
        const index = this.bind(this.scope, pattern.text, { ...(symbol ? { symbol } : {}) });
        const binding = this.bindings[index];
        if (value && !binding.value) binding.value = value;
        if (type && !binding.type) binding.type = type;
        return;
      }
      case 'object_pattern':
        for (const child of pattern.namedChildren) {
          if (!child) continue;
          const source: Expr | undefined = type ? ['typed', type] : value;
          const field = (name: string, at: SyntaxNode): Expr | undefined => {
            if (!source) return undefined;
            const expr: Expr = ['member', source, name];
            this.use(at, 'references', expr);
            return expr;
          };
          if (child.type === 'shorthand_property_identifier_pattern') {
            this.bindPattern(child, field(child.text, child), declarator);
          } else if (child.type === 'pair_pattern') {
            const key = child.childForFieldName('key');
            const target = child.childForFieldName('value');
            if (target) this.bindPattern(target, key ? field(key.text.replace(/^['"]|['"]$/g, ''), key) : undefined, declarator);
          } else if (child.type === 'object_assignment_pattern') {
            const left = child.childForFieldName('left');
            if (left) this.bindPattern(left, field(left.text, left), declarator);
            const right = child.childForFieldName('right');
            if (source && right) this.visit(right);
          } else if (child.type === 'rest_pattern' && child.namedChild(0)) {
            this.bindPattern(child.namedChild(0)!, source, declarator);
          }
        }
        return;
      case 'array_pattern':
        for (const child of pattern.namedChildren) {
          if (child) this.bindPattern(child, type ? ['element', ['typed', type]] : value && ['element', value], declarator);
        }
        return;
      case 'assignment_pattern': {
        const left = pattern.childForFieldName('left');
        const right = pattern.childForFieldName('right');
        const fallback = right && value ? this.visit(right) : undefined;
        if (left) this.bindPattern(left, value && fallback ? ['any', [value, fallback]] : value, declarator, type);
        return;
      }
      case 'rest_pattern':
        if (pattern.namedChild(0)) this.bindPattern(pattern.namedChild(0)!, value, declarator, type);
    }
  }

  private hoistImport(node: SyntaxNode): void {
    const requireClause = node.namedChildren.find(child => child?.type === 'import_require_clause');
    const source = node.childForFieldName('source') ?? requireClause?.childForFieldName('source');
    if (!source) return;
    const target = this.module(source.text.slice(1, -1));
    const typeOnly = /^import\s+type\b/.test(node.text);
    const bind = (local: SyntaxNode, imported: string | null, isType = typeOnly) => {
      const value: Expr = target[0] !== 'module' ? target : imported === null ? target : ['import', target[1], imported];
      this.bind(this.scope, local.text, { value, typeOf: value });
      if (value[0] === 'import') this.usage.uses.push([this.fileId, this.line(node), isType ? 'references-type' : 'imports', value]);
    };
    if (requireClause) {
      const name = requireClause.namedChildren.find(child => child?.type === 'identifier');
      if (name) bind(name, null);
      return;
    }
    const clause = node.namedChildren.find(child => child?.type === 'import_clause');
    for (const child of clause?.namedChildren ?? []) {
      if (child?.type === 'identifier') bind(child, 'default');
      else if (child?.type === 'namespace_import') {
        const name = child.namedChildren.find(item => item?.type === 'identifier');
        if (name) bind(name, null);
      } else if (child?.type === 'named_imports') {
        for (const item of child.namedChildren) {
          const name = item?.childForFieldName('name');
          if (item && name) bind(item.childForFieldName('alias') ?? name, name.text, typeOnly || /^type\s/.test(item.text));
        }
      }
    }
  }

  private module(specifier: string): Expr {
    const target = this.resolveModule(specifier);
    if (target) return ['module', canonicalPath(target)];
    return specifier.startsWith('.') ? UNKNOWN : ['external'];
  }

  // ── Statements and expressions ───────────────────────────

  private children(node: SyntaxNode): Expr {
    for (const child of node.namedChildren) if (child) this.visit(child);
    return UNKNOWN;
  }

  /** Reads a node, records what it uses, and says what value it has. */
  private visit(node: SyntaxNode, expected?: Type, path?: string): Expr {
    const type = node.type;
    if (BLOCKS.has(type)) {
      return this.inScope(() => {
        if (type === 'for_in_statement') return this.visitForIn(node);
        if (type === 'catch_clause') {
          const parameter = node.childForFieldName('parameter');
          if (parameter) this.bindPattern(parameter, UNKNOWN);
        }
        this.hoist(node);
        if (type === 'switch_body') for (const branch of node.namedChildren) if (branch) this.hoist(branch);
        return this.children(node);
      });
    }
    switch (type) {
      case 'comment': case 'import_statement': case 'property_identifier': case 'statement_identifier': return UNKNOWN;
      case 'string': case 'number': case 'true': case 'false': case 'null': case 'undefined': case 'regex':
        return BASIC;
      case 'template_string': this.children(node); return BASIC;
      case 'identifier': return this.visitName(node, 'references');
      case 'this': {
        const state = this.functions.at(-1);
        if (state?.thisType) return ['typed', state.thisType];
        return state?.thisOf === undefined ? UNKNOWN : ['this', state.thisOf];
      }
      case 'super': {
        const state = this.functions.at(-1);
        return state?.thisOf === undefined ? UNKNOWN : ['super', state.thisOf];
      }
      case 'parenthesized_expression': {
        const inner = node.namedChildren.filter(child => child?.type !== 'comment').at(-1);
        return inner ? this.visit(inner, expected, path) : UNKNOWN;
      }
      case 'sequence_expression': return node.namedChildren.map(child => child ? this.visit(child) : UNKNOWN).at(-1) ?? UNKNOWN;
      case 'non_null_expression': return node.namedChild(0) ? this.visit(node.namedChild(0)!, expected) : UNKNOWN;
      case 'as_expression':
      case 'satisfies_expression': {
        const [value, target] = node.namedChildren;
        const isConst = !target || target.text === 'const';
        const declared = isConst ? undefined : this.visitType(target);
        const result = value ? this.visit(value, declared ?? expected, path) : UNKNOWN;
        if (isConst || type === 'satisfies_expression' || declared?.[0] === 'unknown' || declared?.[0] === 'basic') return result;
        return ['typed', declared!];
      }
      case 'await_expression': return ['await', node.namedChild(0) ? this.visit(node.namedChild(0)!) : UNKNOWN];
      case 'binary_expression': return this.visitBinary(node, expected);
      case 'unary_expression': case 'update_expression': this.children(node); return BASIC;
      case 'ternary_expression': {
        this.visit(node.childForFieldName('condition')!);
        return ['any', ['consequence', 'alternative'].map(name => this.visit(node.childForFieldName(name)!, expected))];
      }
      case 'array': {
        const item: Type | undefined = expected && ['field', expected, '[]'];
        return ['array', node.namedChildren.filter(child => child && child.type !== 'comment').map((child): Expr =>
          child!.type === 'spread_element' ? ['element', this.visit(child!.namedChild(0)!)] : this.visit(child!, item))];
      }
      case 'object': return this.visitObject(node, expected, path);
      case 'member_expression': return this.visitMember(node, 'references');
      case 'subscript_expression': {
        const object = this.visit(node.childForFieldName('object')!);
        const index = node.childForFieldName('index');
        if (index) this.visit(index);
        if (index?.type !== 'string') {
          const isSet = node.parent?.type === 'assignment_expression' && node.parent.childForFieldName('left')?.id === node.id;
          if (index && index.type !== 'number' && !isSet) this.use(node, 'references', ['element', object]);
          return ['element', object];
        }
        const expr: Expr = ['member', object, index.text.slice(1, -1)];
        this.use(node, 'references', expr);
        return expr;
      }
      case 'call_expression': return this.visitCall(node);
      case 'new_expression': {
        const target = node.childForFieldName('constructor');
        const value = target ? this.visitCallee(target) : UNKNOWN;
        this.visitArguments(node, value);
        return value[0] === 'global' && ['Map', 'Set', 'WeakMap', 'Array', 'Promise'].includes(value[1])
          ? ['typed', ['name', value, this.typeArguments(node)]] : ['new', value];
      }
      case 'assignment_expression': return this.visitAssignment(node);
      case 'augmented_assignment_expression': return this.children(node);
      case 'yield_expression': return this.children(node);
      case 'variable_declaration':
      case 'lexical_declaration':
        for (const child of node.namedChildren) if (child?.type === 'variable_declarator') this.visitDeclarator(child);
        return UNKNOWN;
      case 'function_declaration':
      case 'generator_function_declaration':
      case 'function_signature': {
        const index = this.prepared.get(node.id) ?? this.hoistLate(node);
        if (index !== undefined) this.visitFunction(node, index, index);
        return UNKNOWN;
      }
      case 'function_expression': case 'function': case 'generator_function': case 'arrow_function':
        return this.visitFunctionValue(node, expected);
      case 'class_declaration': case 'abstract_class_declaration': case 'class':
        return this.visitClass(node);
      case 'interface_declaration': this.visitInterface(node); return UNKNOWN;
      case 'type_alias_declaration': {
        const index = this.prepared.get(node.id) ?? this.hoistLate(node);
        const value = node.childForFieldName('value');
        this.inside(index === undefined ? undefined : this.declarations[index].symbol, () => this.inScope(() => {
          this.bindTypeParameters(node);
          const alias = value ? this.visitType(value) : UNKNOWN_TYPE;
          if (index !== undefined) this.declarations[index].alias = alias;
        }));
        return UNKNOWN;
      }
      case 'internal_module':
      case 'module': return this.visitNamespace(node);
      case 'return_statement': {
        const value = node.namedChildren.find(child => child?.type !== 'comment');
        const declaration = this.functions.at(-1)?.declaration;
        const result = value ? this.visit(value, declaration?.returns && this.awaited(declaration)) : BASIC;
        if (declaration && value) (declaration.results ??= []).push(result);
        return UNKNOWN;
      }
      case 'export_statement': return this.visitExport(node);
      case 'jsx_opening_element':
      case 'jsx_self_closing_element': {
        const name = node.childForFieldName('name');
        if (name && !(name.type === 'identifier' && /^[a-z]/.test(name.text))) this.visitCallee(name, 'references');
        for (const child of node.namedChildren) if (child && child.id !== name?.id) {
          if (child.type === 'type_arguments') this.visitType(child); else this.visit(child);
        }
        return BASIC;
      }
      case 'jsx_closing_element': return UNKNOWN;
      case 'type_annotation': case 'type_arguments': case 'type_parameters': this.visitType(node); return UNKNOWN;
      case 'enum_declaration': return UNKNOWN;
      default: return this.children(node);
    }
  }

  private hoistLate(node: SyntaxNode): number | undefined {
    this.hoistStatement(node);
    return this.prepared.get(node.id);
  }

  private visitName(node: SyntaxNode, kind: UseKind): Expr {
    if (node.text === 'undefined') return BASIC;
    if (node.text === 'exports' && this.find('exports') === undefined) return ['module', this.filePath];
    const expr = this.named(node.text);
    if (expr[0] === 'global' && !this.isModule) this.usage.uses.push([this.owner, this.line(node), kind, expr]);
    else this.use(node, kind, expr);
    return expr;
  }

  private visitMember(node: SyntaxNode, kind: UseKind): Expr {
    const object = node.childForFieldName('object') ?? node.namedChild(0);
    let property = node.childForFieldName('property') ?? node.lastNamedChild;
    // In `typeof a.b.c` the grammar also gives the outer part the inner part's field.
    if (object && property && property.startIndex < object.endIndex) property = node.lastNamedChild;
    if (!object || !property) return this.children(node);
    if (object.text === 'module' && property.text === 'exports' && this.find('module') === undefined) return ['module', this.filePath];
    const expr: Expr = ['member', this.visit(object), property.text];
    this.use(property, kind, expr);
    return expr;
  }

  private visitCallee(node: SyntaxNode, kind: UseKind = 'calls'): Expr {
    if (node.type === 'identifier') return this.visitName(node, kind);
    if (node.type === 'member_expression' || node.type === 'nested_identifier') return this.visitMember(node, kind);
    if (node.type === 'parenthesized_expression' || node.type === 'non_null_expression') {
      const inner = node.namedChildren.filter(child => child?.type !== 'comment').at(-1);
      if (inner) return this.visitCallee(inner, kind);
    }
    return this.visit(node);
  }

  private typeArguments(node: SyntaxNode): Type[] {
    const list = node.childForFieldName('type_arguments') ?? node.namedChildren.find(child => child?.type === 'type_arguments');
    return list?.namedChildren.map(child => child ? this.visitType(child) : UNKNOWN_TYPE) ?? [];
  }

  private visitArguments(node: SyntaxNode, callee: Expr): Expr[] {
    const list = node.childForFieldName('arguments');
    if (!list) return [];
    if (list.type === 'template_string') { this.visit(list); return []; }
    return list.namedChildren.filter(child => child && child.type !== 'comment')
      .map((child, index) => this.visit(child!, ['argument', callee, index]));
  }

  private visitCall(node: SyntaxNode): Expr {
    const target = node.childForFieldName('function');
    if (!target) return this.children(node);
    const first = node.childForFieldName('arguments')?.namedChildren.find(child => child?.type !== 'comment');
    if (target.type === 'import' || (target.text === 'require' && this.find('require') === undefined)) {
      if (first?.type !== 'string') { if (first) this.visit(first); return UNKNOWN; }
      if (target.type !== 'import') this.isModule = true;
      const module = this.module(first.text.slice(1, -1));
      // `require('./x')(1)` and `use(require('./x'))` use what the file exports. A variable or a member is followed later.
      const parent = node.parent?.type ?? '';
      if (target.type !== 'import' && !['variable_declarator', 'member_expression', 'expression_statement'].includes(parent)) {
        this.use(node, parent === 'call_expression' ? 'calls' : 'references', module);
      }
      return module;
    }
    const value = this.visitCallee(target);
    if (value[0] !== 'global') this.typeArguments(node);
    const values = this.visitArguments(node, value);
    // React hands these back unchanged. Its package is not read, so say so here.
    const hook = target.text.replace(/^React\./, '');
    if (values[0] && this.isExternal(value)) {
      if (hook === 'useMemo') return ['call', values[0]];
      if (hook === 'useCallback') return values[0];
    }
    if (value[0] === 'member' && value[1][0] === 'global' && value[1][1] === 'Object' && value[2] === 'defineProperty') {
      const [, name, descriptor] = node.childForFieldName('arguments')?.namedChildren.filter(child => child?.type !== 'comment') ?? [];
      // With a new value or getter, this declares another member instead of changing the one that exists.
      const replaces = descriptor?.type !== 'object' || descriptor.namedChildren.some(child => ['get', 'set', 'value']
        .includes((child?.childForFieldName('key') ?? child?.childForFieldName('name') ?? child)?.text ?? ''));
      if (name?.type === 'string' && !replaces) this.use(name, 'references', ['member', values[0], name.text.slice(1, -1)]);
    }
    if (value[0] === 'member') {
      if (value[1][0] === 'global' && value[1][1] === 'Object' && ['freeze', 'seal', 'assign'].includes(value[2])) return ['any', values];
      // `f.bind(x)` is still f, and `f.call(x)` still gives what f gives.
      if (value[2] === 'bind') return value[1];
      if (value[2] === 'call' || value[2] === 'apply') return ['call', value[1]];
    }
    return value[0] === 'member' && GIVES_RESULTS.has(value[2]) && values[0] ? ['call', value, values[0]] : ['call', value];
  }

  private isExternal(expr: Expr): boolean {
    if (expr[0] === 'member') return this.isExternal(expr[1]);
    return expr[0] === 'external' || (expr[0] === 'local' && this.bindings[expr[1]].value?.[0] === 'external');
  }

  private visitBinary(node: SyntaxNode, expected?: Type): Expr {
    // A long `a + b + c` is nested on the left, so it is walked in a loop and not by recursion.
    const steps: SyntaxNode[] = [];
    let first: SyntaxNode | null = node;
    for (; first?.type === 'binary_expression'; first = first.childForFieldName('left')) steps.push(first);
    let result = first ? this.visit(first, expected) : UNKNOWN;
    let choices: Expr[] | undefined;
    for (const step of steps.reverse()) {
      const operator = step.childForFieldName('operator')?.type;
      const right = step.childForFieldName('right');
      const value = right ? this.visit(right, expected) : UNKNOWN;
      if (operator === '||' || operator === '??') {
        if (choices) choices.push(value); else result = ['any', choices = [result, value]];
        continue;
      }
      choices = undefined;
      result = operator === '&&' ? value : BASIC;
    }
    return result;
  }

  private visitForIn(node: SyntaxNode): Expr {
    const left = node.childForFieldName('left');
    const right = node.childForFieldName('right');
    const value = right ? this.visit(right) : UNKNOWN;
    if (left && node.childForFieldName('kind')) {
      this.bindPattern(left, /\bof\b/.test(node.childForFieldName('operator')?.text ?? 'of') ? ['element', value] : BASIC);
    } else if (left) this.visit(left);
    const body = node.childForFieldName('body');
    if (body) this.visit(body);
    return UNKNOWN;
  }

  private visitDeclarator(node: SyntaxNode): void {
    const name = node.childForFieldName('name');
    let valueNode = node.childForFieldName('value');
    const typeNode = node.childForFieldName('type');
    if (!name) return;
    // `const f: F = function f() {} as any` is still that function.
    if (typeNode && valueNode?.type === 'as_expression' && FUNCTION_VALUES.has(valueNode.namedChild(0)?.type ?? '')) {
      const cast = valueNode.namedChild(1);
      if (cast) this.visitType(cast);
      valueNode = valueNode.namedChild(0);
    }
    const index = name.type === 'identifier' ? this.find(name.text) : undefined;
    const symbol = index === undefined ? undefined : this.symbolAt(name.text, node, ['variable', 'function', 'constant']);
    const type = typeNode ? this.inside(symbol, () => this.visitType(typeNode)) : this.commentTypes(node).get('type');
    if (!valueNode) {
      if (index !== undefined && type) this.bindings[index].type ??= type;
      return;
    }
    // Inside a function, that function is the user. At the top level the variable is.
    const owner = this.functions.length || !symbol ? undefined : symbol;
    const value = FUNCTION_VALUES.has(valueNode.type)
      ? this.visitFunctionValue(valueNode, type, symbol)
      : this.inside(owner, () => this.visit(valueNode, type, symbol ?? (name.type === 'identifier' ? this.child(name.text) : undefined)));
    if (index !== undefined) {
      const binding = this.bindings[index];
      if (type) binding.type ??= type;
      binding.value = binding.value && binding.value[0] !== 'declaration' ? ['any', [binding.value, value]] : value;
    } else this.bindPattern(name, value, undefined, type);
  }

  /** The id of something named inside the current owner. */
  private child(name: string): string {
    return this.owner === this.fileId ? `${this.filePath}::${name}` : `${this.owner}.${name}`;
  }

  // ── Functions, classes and objects ───────────────────────

  private bindTypeParameters(node: SyntaxNode): void {
    const list = node.childForFieldName('type_parameters');
    for (const parameter of list?.namedChildren ?? []) {
      const name = parameter?.childForFieldName('name');
      if (!parameter || !name) continue;
      const limit = parameter.childForFieldName('constraint');
      const alias = limit ? this.visitType(limit.namedChild(0) ?? limit) : UNKNOWN_TYPE;
      const fallback = parameter.childForFieldName('value');
      if (fallback) this.visitType(fallback);
      this.bind(this.scope, name.text, { typeOf: this.declare({ kind: 'alias', members: noMembers(), alias }) });
    }
  }

  private awaited(declaration: Declaration): Type {
    const type = declaration.returns!;
    return declaration.async && type[0] === 'name' && type[1][0] === 'global' && type[1][1] === 'Promise' ? type[2][0] ?? UNKNOWN_TYPE : type;
  }

  private visitFunction(node: SyntaxNode, index: number, thisOf: number | undefined, expected?: Type): void {
    const declaration = this.declarations[index];
    const isArrow = node.type === 'arrow_function';
    const receiver = isArrow ? this.functions.at(-1)?.thisOf : thisOf;
    if (node.children.some(child => child?.type === 'async')) declaration.async = true;
    if (/generator/.test(node.type) || (node.type === 'method_definition' && node.children.some(child => child?.type === '*'))) declaration.generator = true;
    this.inside(declaration.symbol, () => this.inScope(() => {
      this.bindTypeParameters(node);
      const returnType = node.childForFieldName('return_type');
      const types: Type[] = [];
      const comment = this.commentTypes(node);
      const state: FunctionState = { declaration, thisOf: receiver, ...(isArrow && this.functions.at(-1)?.thisType ? { thisType: this.functions.at(-1)!.thisType } : {}) };
      this.functions.push(state);
      const list = node.childForFieldName('parameters');
      const single = node.childForFieldName('parameter');
      const parameters = single ? [single] : (list?.namedChildren ?? []).filter(child => {
        if (!child || child.type === 'comment') return false;
        if (!isThisParameter(child)) return true;
        const type = child.childForFieldName('type');
        if (type) state.thisType = this.visitType(type);
        return false;
      });
      parameters.forEach((parameter, position) => {
        const pattern = parameter!.childForFieldName('pattern') ?? (/^(?:required|optional)_parameter$/.test(parameter!.type) ? parameter!.namedChild(0) : parameter)!;
        const typeNode = parameter!.childForFieldName('type');
        const name = pattern.type === 'assignment_pattern' ? pattern.childForFieldName('left')?.text : pattern.text.replace(/^\.\.\./, '');
        const type = typeNode ? this.visitType(typeNode) : comment.get(`param ${name}`);
        for (const child of parameter!.namedChildren) if (child?.type === 'decorator') this.visit(child);
        const fallbackNode = parameter!.childForFieldName('value');
        const fallback = fallbackNode ? this.visit(fallbackNode, type) : undefined;
        types.push(type ?? UNKNOWN_TYPE);
        const value: Expr = expected ? ['parameter', expected, position] : fallback ?? UNKNOWN;
        this.bindPattern(pattern, value, undefined, type);
      });
      if (types.length && !(declaration.parameters?.length)) declaration.parameters = types;
      const returns = returnType ? this.visitType(returnType) : comment.get('returns');
      // Each overload says what it returns.
      if (returns) declaration.returns = declaration.returns ? ['union', [declaration.returns, returns]] : returns;
      const body = node.childForFieldName('body');
      if (body?.type === 'statement_block') {
        this.scope.isFunction = true;
        this.hoist(body);
        this.children(body);
      } else if (body) {
        const wanted = declaration.returns ? this.awaited(declaration) : undefined;
        (declaration.results ??= []).push(this.visit(body, wanted));
      }
      this.functions.pop();
    }));
  }

  private visitFunctionValue(node: SyntaxNode, expected?: Type, symbol?: string, thisOf?: number): Expr {
    const own = node.childForFieldName('name');
    if (own) symbol ??= this.newSymbol(this.child(own.text), own.text, node, 'function');
    const index = this.declare({ kind: 'function', ...(symbol ? { symbol } : {}), members: noMembers(), statics: noMembers() });
    this.inScope(() => {
      if (own) this.bind(this.scope, own.text, { ...(symbol ? { symbol } : {}), value: ['declaration', index] });
      this.visitFunction(node, index, thisOf ?? (node.type === 'arrow_function' ? undefined : index), expected);
    });
    return ['declaration', index];
  }

  private visitClass(node: SyntaxNode): Expr {
    let index = this.prepared.get(node.id);
    if (index === undefined) {
      const name = node.childForFieldName('name');
      index = this.declare({ kind: 'class', members: noMembers(), statics: noMembers(),
        ...(name && this.symbolAt(name.text, node, ['class']) ? { symbol: this.symbolAt(name.text, node, ['class']) } : {}) });
    }
    const declaration = this.declarations[index];
    this.inside(declaration.symbol, () => this.inScope(() => {
      this.bindTypeParameters(node);
      const heritage = node.namedChildren.find(child => child?.type === 'class_heritage');
      for (const clause of heritage?.namedChildren ?? []) {
        if (!clause) continue;
        if (clause.type === 'extends_clause') {
          const value = clause.childForFieldName('value') ?? clause.namedChild(0);
          if (value) (declaration.bases ??= []).push(this.visit(value));
          for (const child of clause.namedChildren) if (child?.type === 'type_arguments') this.visitType(child);
        } else if (clause.type === 'implements_clause') {
          for (const child of clause.namedChildren) if (child) (declaration.contracts ??= []).push(this.visitType(child));
        } else (declaration.bases ??= []).push(this.visit(clause));
      }
      for (const child of node.namedChildren) if (child?.type === 'decorator') this.visit(child);
      const body = node.childForFieldName('body');
      const members = (body?.namedChildren ?? []).filter(child => child !== null) as SyntaxNode[];
      // Names first, because one member can use another below it.
      const functions = new Map<number, number>();
      for (const member of members) {
        const name = member.childForFieldName('name') ?? member.childForFieldName('property');
        if (!name) continue;
        const isStatic = member.children.some(child => child?.type === 'static');
        const table = isStatic ? declaration.statics! : declaration.members;
        const symbol = this.symbolAt(name.text, member, ['method', 'property']);
        if (member.type === 'method_definition' || member.type === 'method_signature' || member.type === 'abstract_method_signature') {
          const old = table[name.text]?.value;
          const inner = old?.[0] === 'declaration' && !table[name.text].getter ? old[1] : this.declare({ kind: 'function', ...(symbol ? { symbol } : {}), members: noMembers() });
          if (symbol) this.declarations[inner].symbol ??= symbol;
          functions.set(member.id, inner);
          const getter = member.children.some(child => child?.type === 'get');
          const setter = member.children.some(child => child?.type === 'set');
          const target = this.declarations[inner].symbol;
          if (setter && table[name.text]) continue;
          table[name.text] = { ...(target ? { symbol: target } : {}), value: ['declaration', inner], ...(getter || setter ? { getter: true } : {}) };
        } else {
          table[name.text] = { ...(symbol ? { symbol } : {}) };
        }
      }
      for (const [position, member] of members.entries()) {
        if (member.type !== 'decorator') {
          this.visitClassMember(member, index!, declaration, functions);
          continue;
        }
        // A member's decorator stands before the member, not inside it.
        const next = members.slice(position + 1).find(item => item.type !== 'decorator' && item.type !== 'comment');
        const name = next?.childForFieldName('name') ?? next?.childForFieldName('property');
        const symbol = name && this.symbolAt(name.text, next!, ['method', 'property']);
        this.inside(symbol ?? declaration.symbol, () => { this.visit(member); });
      }
    }));
    return ['declaration', index];
  }

  private visitClassMember(member: SyntaxNode, index: number, declaration: Declaration, functions: Map<number, number>): void {
    const name = member.childForFieldName('name') ?? member.childForFieldName('property');
    const isStatic = member.children.some(child => child?.type === 'static');
    const table = isStatic ? declaration.statics! : declaration.members;
    const state: FunctionState = { declaration, thisOf: isStatic ? undefined : index };
    if (functions.has(member.id)) {
      if (name?.type === 'computed_property_name') this.visit(name);
      // `constructor(private x: X)` also declares a field.
      const fields: Array<[string, number]> = [];
      if (name?.text === 'constructor') {
        const parameters = (member.childForFieldName('parameters')?.namedChildren ?? []).filter(child => child?.type !== 'comment');
        for (const [position, parameter] of parameters.entries()) {
          if (!parameter?.children.some(child => child?.type === 'accessibility_modifier' || child?.type === 'readonly' || child?.type === 'override_modifier')) continue;
          const pattern = parameter.childForFieldName('pattern');
          if (pattern) fields.push([pattern.text, position]);
        }
      }
      const inner = functions.get(member.id)!;
      for (const [field] of fields) table[field] ??= {};
      this.visitFunction(member, inner, isStatic ? undefined : index);
      for (const [field, position] of fields) {
        const type = this.declarations[inner].parameters?.[position];
        if (type && type[0] !== 'unknown') table[field].type ??= type;
      }
      return;
    }
    if (!name || !['public_field_definition', 'field_definition', 'property_signature'].includes(member.type)) {
      this.functions.push(state);
      this.visit(member);
      this.functions.pop();
      return;
    }
    const entry = table[name.text];
    this.functions.push(state);
    this.inside(entry.symbol, () => {
      const type = member.childForFieldName('type');
      if (type) entry.type = this.visitType(type);
      for (const child of member.namedChildren) if (child?.type === 'decorator') this.visit(child);
      const value = member.childForFieldName('value');
      if (value) {
        entry.value = FUNCTION_VALUES.has(value.type) ? this.visitFunctionValue(value, entry.type, entry.symbol, isStatic ? undefined : index)
          : this.visit(value, entry.type, entry.symbol);
      }
    });
    this.functions.pop();
  }

  /** The symbol that the parser already made for a function in `module.exports = { ... }`. */
  private claim(name: string, node: SyntaxNode): string | undefined {
    const id = this.symbolAt(name, node, ['function']);
    if (!id || this.claimed.has(id)) return undefined;
    this.claimed.add(id);
    return id;
  }

  private newSymbol(id: string, name: string, node: SyntaxNode, kind: SymbolKind = 'method'): string | undefined {
    if (!PLAIN_NAME.test(name)) return undefined;
    let unique = id;
    for (let count = 2; this.symbolIds.has(unique); count++) unique = `${id}$${count}`;
    this.symbolIds.add(unique);
    const scope = id.slice(this.filePath.length + 2, -name.length - 1);
    this.symbols.push({ id: unique, name, kind, filePath: this.filePath, startLine: this.line(node),
      endLine: node.endPosition.row + 1, exported: false, ...(scope ? { scope } : {}), metadata: { functionValue: true } });
    return unique;
  }

  private visitObject(node: SyntaxNode, expected?: Type, path?: string): Expr {
    if (!path) {
      const count = this.objectCounts.get(this.owner) ?? 0;
      this.objectCounts.set(this.owner, count + 1);
      path = this.child(`$o${count}`);
    }
    const declaration: Declaration = { kind: 'object', members: noMembers(), ...(expected ? { contracts: [expected] } : {}) };
    const index = this.declare(declaration);
    // Names first, because one method can use another below it.
    const methods = new Map<number, number>();
    for (const item of node.namedChildren) {
      const key = item?.type === 'method_definition' ? item.childForFieldName('name') : null;
      if (!item || !key) continue;
      const name = key.text.replace(/^['"]|['"]$/g, '');
      const fixed = key.type !== 'computed_property_name';
      // A getter and a setter of one name are one symbol, as in a class.
      const accessor = item.children.some(child => child?.type === 'get' || child?.type === 'set');
      const pair = accessor && fixed ? declaration.members[name] : undefined;
      const symbol = pair?.symbol ?? (fixed && key.type !== 'string' ? this.claim(name, item) ?? this.newSymbol(`${path}.${name}`, name, item) : undefined);
      const inner = this.declare({ kind: 'function', ...(symbol ? { symbol } : {}), members: noMembers() });
      methods.set(item.id, inner);
      const setter = item.children.some(child => child?.type === 'set');
      // Reading the name gives what the getter returns.
      if (fixed && !(pair && setter)) declaration.members[name] = { ...(symbol ? { symbol } : {}), value: ['declaration', inner], ...(accessor ? { getter: true } : {}) };
    }
    for (const item of node.namedChildren) {
      if (!item || item.type === 'comment') continue;
      if (item.type === 'shorthand_property_identifier') {
        declaration.members[item.text] = { value: this.visitName(item, 'references') };
        continue;
      }
      if (item.type === 'spread_element') {
        (declaration.bases ??= []).push(this.visit(item.namedChild(0)!));
        continue;
      }
      const key = item.childForFieldName('key') ?? item.childForFieldName('name');
      const name = key?.text.replace(/^['"]|['"]$/g, '') ?? '';
      if (key?.type === 'computed_property_name') this.visit(key);
      const fixed = key && key.type !== 'computed_property_name';
      const type: Type | undefined = expected && ['field', expected, name];
      if (item.type === 'method_definition') {
        this.visitFunction(item, methods.get(item.id)!, index, type);
        continue;
      }
      const value = item.childForFieldName('value');
      if (item.type !== 'pair' || !value) { this.visit(item); continue; }
      if (FUNCTION_VALUES.has(value.type)) {
        const symbol = fixed && key.type !== 'string' ? this.claim(name, item) ?? this.newSymbol(`${path}.${name}`, name, item) : undefined;
        const member: Member = symbol ? { symbol } : {};
        if (fixed) declaration.members[name] = member;
        member.value = this.visitFunctionValue(value, type, symbol, value.type === 'arrow_function' ? undefined : index);
      } else {
        const result = this.visit(value, type, fixed ? `${path}.${name}` : undefined);
        if (fixed) declaration.members[name] = { value: result };
      }
    }
    return ['declaration', index];
  }

  /** The declaration that receives members set on a name, as in `app.use = function`. */
  private expando(binding: number): number {
    const existing = this.expandos.get(binding);
    if (existing !== undefined) return existing;
    const value = this.bindings[binding].value;
    if (value?.[0] === 'declaration') return value[1];
    const index = this.declare({ kind: 'object', members: noMembers(), partial: true });
    this.expandos.set(binding, index);
    this.bindings[binding].value = value ? ['any', [value, ['declaration', index]]] : ['declaration', index];
    return index;
  }

  /** The object written for a name inside another object, as in `app.errors.show = function`. */
  private objectOf(node: SyntaxNode): number | undefined {
    if (node.type === 'identifier') {
      const binding = this.find(node.text);
      const value = binding === undefined ? undefined : this.bindings[binding].value;
      return value?.[0] === 'declaration' && this.declarations[value[1]].kind === 'object' ? value[1] : undefined;
    }
    const object = node.type === 'member_expression' ? node.childForFieldName('object') : null;
    if (object && this.isExports(object)) {
      const own = node.childForFieldName('property')?.text ?? '';
      const exported = Object.hasOwn(this.usage.exports, own) ? this.usage.exports[own] : undefined;
      return exported?.[0] === 'declaration' && this.declarations[exported[1]].kind === 'object' ? exported[1] : undefined;
    }
    const parent = object ? this.objectOf(object) : undefined;
    const members = parent === undefined ? {} : this.declarations[parent].members;
    const name = node.childForFieldName('property')?.text ?? '';
    const value = Object.hasOwn(members, name) ? members[name].value : undefined;
    return value?.[0] === 'declaration' && this.declarations[value[1]].kind === 'object' ? value[1] : undefined;
  }

  /** `exports`, `module.exports`, or another name for it: `var Common = module.exports`. */
  private isExports(node: SyntaxNode): boolean {
    if (node.type === 'member_expression') return node.text === 'module.exports' && this.find('module') === undefined;
    if (node.type !== 'identifier') return false;
    const binding = this.find(node.text);
    if (binding === undefined) return node.text === 'exports';
    const { value } = this.bindings[binding];
    return value?.[0] === 'module' && value[1] === this.filePath;
  }

  private visitAssignment(node: SyntaxNode): Expr {
    const left = node.childForFieldName('left');
    const right = node.childForFieldName('right');
    if (!left || !right) return this.children(node);
    const text = left.text;
    const isFunction = FUNCTION_VALUES.has(right.type);
    if (left.type === 'identifier' && text === 'exports' && this.find('exports') === undefined) return this.visit(right);
    if (left.type === 'member_expression') {
      const object = left.childForFieldName('object')!;
      const name = left.childForFieldName('property')!.text;
      if (text === 'module.exports' && this.find('module') === undefined) {
        this.isModule = true;
        const ownName = right.childForFieldName('name')?.text;
        const symbol = !isFunction ? undefined : this.symbolAt(ownName ?? 'default', right)
          ?? (ownName ? undefined : this.newSymbol(`${this.filePath}::exports`, 'exports', node, 'function'));
        const value = isFunction ? this.visitFunctionValue(right, undefined, symbol) : this.visit(right, undefined, `${this.filePath}::exports`);
        this.usage.exported = this.usage.exported ? ['any', [this.usage.exported, value]] : value;
        return value;
      }
      if (this.isExports(object)) {
        this.isModule = true;
        let symbol = isFunction ? this.symbolAt(name, right, ['function']) ?? this.symbolAt(name, node, ['function', 'variable', 'constant']) : undefined;
        if (isFunction) symbol ??= this.newSymbol(`${this.filePath}::${name}`, name, node);
        const value = isFunction ? this.visitFunctionValue(right, undefined, symbol) : this.visit(right);
        this.usage.exports[name] = value;
        return value;
      }
      // Whose member is set, and is it an instance member?
      let owner: number | undefined;
      let instance = false;
      const state = this.functions.at(-1);
      if (object.type === 'this') { owner = state?.thisOf; instance = true; }
      else {
        const isPrototype = object.type === 'member_expression' && object.childForFieldName('property')?.text === 'prototype';
        const root = isPrototype ? object.childForFieldName('object')! : object;
        const binding = root.type === 'identifier' ? this.find(root.text) : undefined;
        const value = binding === undefined ? undefined : this.bindings[binding].value;
        if (binding !== undefined && value?.[0] !== 'import' && value?.[0] !== 'module' && value?.[0] !== 'external') owner = this.expando(binding);
        else if (root.type === 'member_expression') owner = this.objectOf(root);
        instance = isPrototype;
      }
      const target = owner === undefined ? undefined : this.declarations[owner];
      const table = !target ? undefined : !instance && target.kind !== 'object' ? (target.statics ??= noMembers()) : target.members;
      const objectValue = this.visit(object);
      // Setting a function declares it; setting anything else touches what was declared.
      // `this.x = 1` declares x in a JavaScript class, unless the class has a setter for it.
      const isField = this.isJavaScript && object.type === 'this' && target?.kind !== 'object' && !table?.[name]?.getter;
      // A name with a written type has its members from that type.
      const isTyped = object.type === 'identifier' && !!this.bindings[this.find(object.text) ?? -1]?.type;
      if ((!isFunction || isTyped) && !isField) this.use(left, 'references', ['member', objectValue, name]);
      let symbol: string | undefined;
      if (isFunction) {
        // `var Charm = exports.Charm = function () {}` is one function, and the variable has its symbol.
        const declarator = node.parent?.type === 'variable_declarator' ? node.parent : undefined;
        symbol = table?.[name]?.symbol ?? (declarator && this.symbolAt(declarator.childForFieldName('name')?.text ?? '', declarator, ['variable', 'constant', 'function']));
        if (!symbol) {
          const base = object.type === 'this' ? target?.symbol ?? `${this.owner}.this`
            : this.child(object.text.replace(/\.prototype$/, '').replace(/[^\p{L}\p{N}_$.]+/gu, '_'));
          symbol = this.newSymbol(`${base}.${name}`, name, node);
        }
      }
      const value = isFunction
        ? this.visitFunctionValue(right, undefined, symbol, right.type === 'arrow_function' ? undefined : owner)
        : this.visit(right, ['valueOf', ['member', objectValue, name]]);
      if (table) {
        const member = table[name] ??= {};
        if (symbol) member.symbol ??= symbol;
        const type = isFunction ? undefined : this.commentTypes(node).get('type');
        if (type) member.type ??= type;
        member.value = member.value ? ['any', [member.value, value]] : value;
      }
      return value;
    }
    if (left.type === 'identifier') {
      const target = this.visitName(left, 'references');
      const value = this.visit(right);
      if (target[0] === 'local') {
        const binding = this.bindings[target[1]];
        if (!binding.type && binding.value?.[0] !== 'import') binding.value = binding.value ? ['any', [binding.value, value]] : value;
      }
      return value;
    }
    const object = left.type === 'subscript_expression' ? left.childForFieldName('object') : null;
    const binding = object?.type === 'identifier' ? this.find(object.text) : undefined;
    this.visit(left);
    // `app[name] = function` is a member of app, whatever its name is.
    return isFunction && binding !== undefined ? this.visitFunctionValue(right, undefined, undefined, right.type === 'arrow_function' ? undefined : this.expando(binding)) : this.visit(right);
  }

  private visitNamespace(node: SyntaxNode): Expr {
    const index = this.prepared.get(node.id);
    const body = node.childForFieldName('body');
    if (!body) return UNKNOWN;
    this.inside(index === undefined ? undefined : this.declarations[index].symbol, () => this.inScope(() => {
      this.hoist(body);
      if (index !== undefined) {
        for (const [name, binding] of this.scope.names) {
          this.declarations[index].statics![name] = { ...(this.bindings[binding].symbol ? { symbol: this.bindings[binding].symbol } : {}), value: ['local', binding] };
        }
      }
      this.children(body);
    }));
    return UNKNOWN;
  }

  private visitExport(node: SyntaxNode): Expr {
    const source = node.childForFieldName('source');
    const target = source ? this.module(source.text.slice(1, -1)) : undefined;
    const clause = node.namedChildren.find(child => child?.type === 'export_clause');
    if (clause) {
      for (const item of clause.namedChildren) {
        const name = item?.childForFieldName('name')?.text;
        if (!item || !name) continue;
        const alias = item.childForFieldName('alias')?.text ?? name;
        this.usage.exports[alias] = target ? (target[0] === 'module' ? ['import', target[1], name] : target) : this.named(name);
      }
      return UNKNOWN;
    }
    if (target) {
      const namespace = node.namedChildren.find(child => child?.type === 'namespace_export');
      if (namespace) this.usage.exports[namespace.namedChild(0)?.text ?? ''] = target;
      else if (target[0] === 'module') this.usage.wildcards.push(target[1]);
      return UNKNOWN;
    }
    for (const child of node.namedChildren) if (child?.type === 'decorator') this.visit(child);
    const isDefault = node.children.some(child => child?.type === 'default');
    const isAssignment = node.children.some(child => child?.type === '=');
    const value = node.childForFieldName('value') ?? (isAssignment ? node.lastNamedChild : null);
    if (value) {
      const result = this.visit(value);
      if (isAssignment) this.usage.exported = result; else this.usage.exports.default = result;
      return UNKNOWN;
    }
    const declaration = node.childForFieldName('declaration') ?? node.namedChildren.find(child => child && child.type !== 'decorator' && child.type !== 'comment');
    if (!declaration) return UNKNOWN;
    const result = this.visit(declaration);
    const name = declaration.childForFieldName('name')?.text;
    if (isDefault) this.usage.exports.default = name ? this.named(name) : result;
    else if (name) this.usage.exports[name] = this.named(name);
    else for (const pattern of this.declaredNames(declaration)) this.usage.exports[pattern] = this.named(pattern);
    return UNKNOWN;
  }

  private declaredNames(node: SyntaxNode): string[] {
    const names: string[] = [];
    const collect = (pattern: SyntaxNode): void => {
      if (pattern.type === 'identifier' || pattern.type === 'shorthand_property_identifier_pattern') names.push(pattern.text);
      else if (pattern.type === 'pair_pattern') collect(pattern.childForFieldName('value')!);
      else if (pattern.type.endsWith('assignment_pattern')) collect(pattern.childForFieldName('left')!);
      else for (const child of pattern.namedChildren) if (child) collect(child);
    };
    const declarations = node.type === 'variable_declarator' ? [node] : node.descendantsOfType('variable_declarator').filter(child => child?.parent?.id === node.id || child?.parent?.parent?.id === node.id);
    for (const declarator of declarations) {
      const name = declarator?.childForFieldName('name');
      if (name) collect(name);
    }
    for (const child of node.namedChildren) {
      const name = child?.type.endsWith('_declaration') || child?.type === 'function_signature' ? child?.childForFieldName('name') : null;
      if (name) names.push(name.text);
    }
    return names;
  }

  // ── Types ────────────────────────────────────────────────

  private visitInterface(node: SyntaxNode): void {
    const index = this.prepared.get(node.id) ?? this.hoistLate(node);
    if (index === undefined) return;
    const declaration = this.declarations[index];
    this.inside(declaration.symbol, () => this.inScope(() => {
      this.bindTypeParameters(node);
      for (const child of node.namedChildren) {
        if (child?.type === 'extends_type_clause') {
          for (const base of child.namedChildren) if (base) (declaration.contracts ??= []).push(this.visitType(base));
        }
      }
      const body = node.childForFieldName('body');
      if (body) this.shapeMembers(body, declaration);
    }));
  }

  private shapeMembers(body: SyntaxNode, declaration: Declaration): void {
    for (const member of body.namedChildren) {
      if (!member) continue;
      const key = member.childForFieldName('name');
      // `[Symbols.close](): void` uses what stands between the brackets.
      if (key?.type === 'computed_property_name') this.visit(key);
      const name = key?.text.replace(/^['"]|['"]$/g, '');
      const type = member.childForFieldName('type');
      const isOptional = member.children.some(child => child?.type === '?');
      if (member.type === 'property_signature' && name) {
        declaration.members[name] = { ...(type ? { type: this.visitType(type) } : {}), ...(isOptional ? { optional: true } : {}) };
      } else if (member.type === 'method_signature' && name) {
        declaration.members[name] ??= { type: this.visitFunctionType(member), ...(isOptional ? { optional: true } : {}) };
      } else if (member.type === 'index_signature') {
        const value = type ?? member.namedChildren.filter(child => child?.type === 'type_annotation').at(-1);
        if (value) declaration.members['[]'] = { type: this.visitType(value) };
      } else if (member.type === 'call_signature') {
        const call = this.visitFunctionType(member);
        if (call[0] === 'function') { declaration.returns ??= call[1] ?? UNKNOWN_TYPE; declaration.parameters ??= call[2]; }
      } else this.visitType(member);
    }
  }

  private visitFunctionType(node: SyntaxNode): Type {
    return this.inScope(() => {
      this.bindTypeParameters(node);
      const parameters: Type[] = [];
      for (const parameter of node.childForFieldName('parameters')?.namedChildren ?? []) {
        if (!parameter || parameter.type === 'comment') continue;
        const type = parameter.childForFieldName('type');
        const value = type ? this.visitType(type) : UNKNOWN_TYPE;
        // `this: X` says what `this` is. No argument goes there.
        if (!isThisParameter(parameter)) parameters.push(value);
      }
      const result = node.childForFieldName('return_type');
      return ['function', result ? this.visitType(result) : null, parameters];
    });
  }

  private typeName(node: SyntaxNode): Expr {
    if (node.type === 'nested_type_identifier' || node.type === 'nested_identifier') {
      const [module, name] = [node.childForFieldName('module') ?? node.namedChild(0), node.childForFieldName('name') ?? node.lastNamedChild];
      const expr: Expr = module && name ? ['member', this.typeName(module), name.text] : UNKNOWN;
      this.use(node, 'references-type', expr);
      return expr;
    }
    const expr = this.named(node.text);
    if (expr[0] === 'local') this.use(node, 'references-type', expr);
    return expr;
  }

  /** The types in the JSDoc comment above a declaration: `param <name>`, `returns` and `type`. */
  private commentTypes(node: SyntaxNode): Map<string, Type> {
    const types = new Map<string, Type>();
    if (!this.isJavaScript) return types;
    let comment: string | undefined;
    for (let item: SyntaxNode | null = node; item; item = item.parent) {
      const before: SyntaxNode | null = item.previousNamedSibling;
      if (before?.type === 'comment') { comment = before.text; break; }
      if (!item.parent || !COMMENTED.has(item.parent.type)) break;
    }
    if (!comment?.startsWith('/**')) return types;
    const text = comment.replace(/^\s*\*(?!\/)/gm, '');
    for (const match of text.matchAll(/@(param|arg|argument|type|returns?)\s*\{/g)) {
      const start = match.index + match[0].length;
      const end = closingBrace(text, start);
      const tag = match[1] === 'type' ? 'type' : match[1].startsWith('return') ? 'returns' : 'param';
      // `@param {X} options.a` describes a part of a parameter, not a parameter.
      const name = tag === 'param' ? /^\}\s*\[?\s*([\p{L}_$][\p{L}\p{N}_$]*)(?![.\[])/u.exec(text.slice(end))?.[1] : undefined;
      const key = tag === 'param' ? `param ${name}` : tag;
      if ((tag === 'param' && !name) || types.has(key)) continue;
      const type = this.commentType(text.slice(start, end));
      if (type) types.set(key, type);
    }
    return types;
  }

  /** Binds the names that `@typedef {X} Name` comments give to types. */
  private bindCommentTypes(): void {
    for (const comment of this.root.namedChildren) {
      if (comment?.type !== 'comment' || !comment.text.includes('@typedef')) continue;
      const text = comment.text.replace(/^\s*\*(?!\/)/gm, '');
      for (const match of text.matchAll(/@typedef\s*\{/g)) {
        const start = match.index + match[0].length;
        const end = closingBrace(text, start);
        const name = /^\}\s*([\p{L}_$][\p{L}\p{N}_$]*)/u.exec(text.slice(end))?.[1];
        const alias = name && this.commentType(text.slice(start, end));
        if (alias) this.bind(this.scope, name, { typeOf: this.declare({ kind: 'alias', members: noMembers(), alias }) });
      }
    }
  }

  private commentType(text: string): Type | undefined {
    const plain = text.trim().replace(/=$/, '').replace(/^[?!]|[?!]$/g, '').replace(/\.</g, '<');
    // Most comments name one type, which needs no parser.
    if (PLAIN_TYPES.has(plain)) return BASIC_TYPE;
    if (/^[A-Z][\w$]*$/.test(plain)) return ['name', this.named(plain), []];
    const isRest = plain.startsWith('...');
    const root = getParser('typescript').parse(`type T = ${isRest ? plain.slice(3) : plain};`)?.rootNode;
    const value = root && !root.hasError ? root.namedChild(0)?.childForFieldName('value') : null;
    if (!value) return undefined;
    // A comment is not a use, so only the type is kept.
    const uses = this.usage.uses.length;
    this.inComment = true;
    try {
      const type = this.visitType(value);
      return type[0] === 'unknown' ? undefined : isRest ? ['array', type] : type;
    } finally {
      this.inComment = false;
      this.usage.uses.length = uses;
    }
  }

  private visitType(node: SyntaxNode): Type {
    switch (node.type) {
      case 'type_annotation':
      case 'parenthesized_type':
      case 'readonly_type':
      case 'optional_type':
      case 'rest_type':
        return node.namedChild(0) ? this.visitType(node.namedChild(0)!) : UNKNOWN_TYPE;
      case 'predefined_type': return ['any', 'unknown', 'object'].includes(node.text) ? UNKNOWN_TYPE : BASIC_TYPE;
      case 'literal_type': case 'template_literal_type': return BASIC_TYPE;
      case 'type_identifier': case 'nested_type_identifier': case 'identifier': return ['name', this.typeName(node), []];
      case 'generic_type': {
        const name = node.childForFieldName('name') ?? node.namedChild(0);
        return name ? ['name', this.typeName(name), this.typeArguments(node)] : UNKNOWN_TYPE;
      }
      case 'member_expression': {
        // `import('./x').Y`
        const [call, property] = [node.childForFieldName('object'), node.childForFieldName('property')];
        const module = call?.type === 'call_expression' ? this.visit(call) : UNKNOWN;
        if (module[0] !== 'module' || !property) return UNKNOWN_TYPE;
        const expr: Expr = ['import', module[1], property.text];
        this.use(node, 'references-type', expr);
        return ['name', expr, []];
      }
      case 'call_expression': {
        // `import('./x')` in a comment means what the file sets `module.exports` to.
        const module = this.visit(node);
        if (module[0] !== 'module') return UNKNOWN_TYPE;
        const expr: Expr = ['import', module[1], 'default'];
        this.use(node, 'references-type', expr);
        return ['name', expr, []];
      }
      // `[kind: number, redirect?: string]`: the labels are not names of anything.
      case 'required_parameter':
      case 'optional_parameter': {
        const type = node.childForFieldName('type');
        return type ? this.visitType(type) : UNKNOWN_TYPE;
      }
      case 'array_type': return ['array', node.namedChild(0) ? this.visitType(node.namedChild(0)!) : UNKNOWN_TYPE];
      case 'tuple_type': return ['array', ['union', node.namedChildren.map(child => child ? this.visitType(child) : UNKNOWN_TYPE)]];
      case 'union_type':
      case 'intersection_type': {
        // `A | B | C` is nested on the left too.
        const parts: SyntaxNode[] = [];
        for (let item: SyntaxNode | undefined = node; item;) {
          const [left, ...rest]: Array<SyntaxNode | null> = item.namedChildren;
          for (const child of rest.reverse()) if (child) parts.push(child);
          item = left?.type === 'union_type' || left?.type === 'intersection_type' ? left : undefined;
          if (!item && left) parts.push(left);
        }
        return ['union', parts.reverse().map(part => this.visitType(part))];
      }
      case 'object_type': {
        const declaration: Declaration = { kind: 'interface', members: noMembers() };
        const index = this.declare(declaration);
        this.shapeMembers(node, declaration);
        return ['shape', index];
      }
      case 'function_type':
      case 'constructor_type': return this.visitFunctionType(node);
      case 'type_query': {
        const value = node.namedChild(0);
        if (!value) return UNKNOWN_TYPE;
        const before = this.usage.uses.length;
        const expr = this.visit(value);
        for (const use of this.usage.uses.slice(before)) use[2] = 'references-type';
        return ['valueOf', expr];
      }
      case 'lookup_type': {
        const [object, key] = node.namedChildren;
        const base = object ? this.visitType(object) : UNKNOWN_TYPE;
        if (key) this.visitType(key);
        return ['field', base, key?.type === 'literal_type' && /^['"]/.test(key.text) ? key.text.slice(1, -1) : '[]'];
      }
      case 'type_parameters': return UNKNOWN_TYPE;
      case 'conditional_type': {
        for (const child of node.namedChildren) if (child) this.visitType(child);
        return UNKNOWN_TYPE;
      }
      case 'this_type': {
        const thisOf = this.functions.at(-1)?.thisOf;
        return thisOf === undefined ? UNKNOWN_TYPE : ['shape', thisOf];
      }
      case 'type_predicate': case 'type_predicate_annotation': case 'asserts_annotation':
        for (const child of node.namedChildren) if (child && child.type !== 'identifier') this.visitType(child);
        return BASIC_TYPE;
      default: {
        for (const child of node.namedChildren) if (child) this.visitType(child);
        return UNKNOWN_TYPE;
      }
    }
  }
}
