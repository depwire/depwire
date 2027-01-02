import { canonicalPath, canonicalSymbolId } from '../graph/paths.js';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getParser } from './wasm-init.js';
import type { SymbolNode } from './types.js';
import type { Binding, Declaration, Expr, FileUsage, Member, Type, UseKind } from './usage-model.js';

interface Scope {
  names: Map<string, number>;
  /** Where a name is looked up next. The names of a class are not seen from inside its methods. */
  parent?: Scope;
  isClass?: boolean;
}
interface FunctionState { declaration: Declaration; yields: Expr[]; /** What `yield` gives back, from `Generator[X, Y, Z]`. */ sent?: Type; classIndex?: number }

const UNKNOWN: Expr = ['unknown'];
const BASIC: Expr = ['basic'];
const EXTERNAL: Expr = ['external'];
const UNKNOWN_TYPE: Type = ['unknown'];
const BASIC_TYPE: Type = ['basic'];

const words = (text: string): Set<string> => new Set(text.trim().split(/\s+/));
/** Types that Python and `typing` provide, by what they hold. */
const LISTS = words('list set frozenset deque List Set FrozenSet Deque Sequence MutableSequence Collection Iterable Iterator Container AbstractSet MutableSet AsyncIterable AsyncIterator Generator AsyncGenerator KeysView ValuesView Reversible');
const MAPS = words('dict Dict Mapping MutableMapping DefaultDict defaultdict OrderedDict ChainMap WeakValueDictionary WeakKeyDictionary MappingProxyType');
const INNER = words('ClassVar Final Annotated Required NotRequired ReadOnly TypeGuard TypeIs');
const PROMISES = words('Awaitable Coroutine Future Task');
const ENTERED = words('ContextManager AsyncContextManager AbstractContextManager AbstractAsyncContextManager');
const PLAIN = words('str int float bool bytes bytearray complex None object');
/** Base classes from outside that call no method of their own accord that the class does not know of. */
const QUIET_BASES = words(`object Generic Protocol ABC NamedTuple TypedDict Exception BaseException ValueError TypeError KeyError
  IndexError LookupError RuntimeError AttributeError OSError IOError NotImplementedError ImportError ArithmeticError AssertionError
  StopIteration Warning UserWarning DeprecationWarning RuntimeWarning SyntaxError UnicodeError ConnectionError TimeoutError
  PermissionError FileNotFoundError Enum IntEnum StrEnum Flag IntFlag type`);
const ENUMS = words('Enum IntEnum StrEnum Flag IntFlag');
/** Decorators that give back the function, and never call it or hand it on. */
const QUIET_DECORATORS = words('property staticmethod classmethod abstractmethod abstractproperty cached_property overload override final wraps lru_cache cache contextmanager asynccontextmanager dataclass total_ordering runtime_checkable no_type_check setter getter deleter singledispatchmethod unique');
const GETTERS = words('property cached_property abstractproperty');
/** Names that hold a list made from the first argument. */
const COPIES = words('list tuple set frozenset sorted reversed iter deque');
const SAME_VALUE = words('copy deepcopy partial partialmethod');
const PLAIN_CALLS = words('str int float bool bytes len repr isinstance issubclass hasattr callable id hash abs round sum any all ord chr format input print range');
/** The nodes in which a name can be set, in code without `:=`. */
const SETS_NAMES = /^(?:block|ERROR|assignment|augmented_assignment|with_item|as_pattern|as_pattern_target|case_pattern|.*(?:_statement|_clause|_definition))$/;
/** Expressions that start with another expression, which can be one of these again. */
const CHAINED = words('attribute call subscript binary_operator boolean_operator');
const MAX_CHAIN = 500;
const DYNAMIC = words('getattr setattr delattr hasattr');

/** What can stand between any two parts of the code. */
const EXTRA = words('comment line_continuation');
/** The parts of an expression in the order they are written. Reading them together is faster than asking for each. */
function partsOf(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter(child => child && !EXTRA.has(child.type)) as SyntaxNode[];
}

/** Reads the names, values and uses of one parsed Python file. */
export function collectPythonUsage(
  root: SyntaxNode,
  filePath: string,
  symbols: SymbolNode[],
  resolveModule: (name: string) => string | null,
): FileUsage {
  return new PythonCollector(root, canonicalPath(filePath), symbols, resolveModule).run();
}

class PythonCollector {
  private readonly bindings: Binding[] = [];
  private readonly declarations: Declaration[] = [];
  private readonly usage: FileUsage;
  private readonly openNames = new Set<string>();
  private readonly symbolsAt = new Map<string, SymbolNode>();
  private readonly module: Scope = { names: new Map() };
  private scope = this.module;
  private owner: string;
  private functionState?: FunctionState;
  /** The class whose body or methods are being read. */
  private classIndex?: number;
  /** What a name or `self.x` is known to hold at this point of the code. */
  private narrowed = new Map<string, Expr>();
  /** Names that come from outside the project, with where they come from. */
  private readonly outside = new Map<number, string>();
  private isQuiet = false;
  /** Blocks that were gone through for their names, kept because reading their parts from the tree again is slow. */
  private readonly blocks = new Map<number, SyntaxNode>();
  private isAllOpen = false;
  private lineInText?: number;
  /** Whether the text read now may be no type at all, as in `row['name']`. */
  private isGuessedText = false;
  private readonly hasNamedExpression: boolean;

  constructor(
    private readonly root: SyntaxNode,
    private readonly filePath: string,
    symbols: SymbolNode[],
    private readonly resolveModule: (name: string) => string | null,
  ) {
    this.owner = `${filePath}::__file__`;
    this.hasNamedExpression = root.text.includes(':=');
    for (const symbol of symbols) {
      const key = `${symbol.name}@${symbol.startLine}`;
      if (!this.symbolsAt.has(key)) this.symbolsAt.set(key, symbol);
    }
    this.usage = { language: 'python', bindings: this.bindings, declarations: this.declarations, exports: {}, wildcards: [], uses: [] };
  }

  run(): FileUsage {
    this.hoist(this.root);
    this.visitBlock(this.root);
    if (this.isAllOpen || /\b__all__\s*\.\w/.test(this.root.text)) delete this.usage.all;
    this.usage.exports = Object.fromEntries([...this.module.names].map(([name, index]) => [name, ['local', index] as Expr]));
    this.usage.uses = this.usage.uses.filter(([, , , expr]) => this.isWorthFollowing(expr));
    if (this.openNames.size) this.usage.open = [...this.openNames];
    return this.usage;
  }

  // ── Names ────────────────────────────────────────────────

  private line(node: SyntaxNode): number { return this.lineInText ?? node.startPosition.row + 1; }

  private symbolAt(name: string, node: SyntaxNode): string | undefined {
    const found = this.symbolsAt.get(`${name}@${node.startPosition.row + 1}`);
    return found && canonicalSymbolId(found.id);
  }

  private bind(name: string, scope = this.scope): number {
    const known = scope.names.get(name);
    if (known !== undefined) return known;
    this.bindings.push({});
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
    if (!this.isGuessedText) this.openNames.add(name);
    // `from x import *` may have brought it.
    return this.usage.wildcards.length ? ['import', this.filePath, name] : ['global', name];
  }

  /** The name that something from outside has there: `List` for `typing.List` or `from typing import List as L`. */
  private outsideName(node: SyntaxNode | null | undefined): string | undefined {
    if (!node) return undefined;
    if (node.type === 'attribute') {
      const [object, name] = partsOf(node);
      return object.type === 'identifier' && this.outsideName(object) !== undefined ? name.text : undefined;
    }
    if (node.type !== 'identifier') return undefined;
    const found = this.find(node.text);
    if (found === undefined) return this.usage.wildcards.length ? undefined : node.text;
    return this.outside.get(found);
  }

  private addValue(holder: { value?: Expr }, value: Expr): void {
    if (value === UNKNOWN) return;
    if (!holder.value) holder.value = value;
    // A new list, because the old one can be part of an expression, also of this value.
    else if (holder.value[0] === 'any') holder.value = ['any', [...holder.value[1] as Expr[], value]];
    else holder.value = ['any', [holder.value, value]];
  }

  private isWorthFollowing(expr: Expr): boolean {
    if (expr[0] === 'global') return false;
    if (expr[0] === 'member') return expr[1][0] !== 'basic' && expr[1][0] !== 'external';
    if (expr[0] !== 'local') return true;
    const binding = this.bindings[expr[1]];
    const values = binding.value?.[0] === 'any' ? binding.value[1] : binding.value ? [binding.value] : [];
    return !!binding.symbol || values.some(value => value[0] === 'import' || value[0] === 'module');
  }

  private use(node: SyntaxNode, kind: UseKind, expr: Expr, owner = this.owner): void {
    if (this.isQuiet || expr === UNKNOWN || expr[0] === 'global') return;
    this.usage.uses.push([owner, this.line(node), kind, expr]);
  }

  private declare(declaration: Declaration): number {
    this.declarations.push(declaration);
    return this.declarations.length - 1;
  }

  private inScope<T>(scope: Scope, run: () => T): T {
    const before = this.scope;
    this.scope = scope;
    try { return run(); } finally { this.scope = before; }
  }

  /** The scope that names inside a new function are looked up in. */
  private around(): Scope {
    let scope = this.scope;
    while (scope.isClass && scope.parent) scope = scope.parent;
    return scope;
  }

  /** Every name that a function, class or module sets, because Python decides that before running it. */
  private hoist(node: SyntaxNode): void {
    if (node.type === 'block') this.blocks.set(node.id, node);
    for (const child of node.namedChildren) {
      if (!child || !(this.hasNamedExpression || SETS_NAMES.test(child.type))) continue;
      switch (child.type) {
        case 'function_definition': case 'class_definition': {
          const name = child.childForFieldName('name')?.text;
          if (name) this.bind(name);
          continue;
        }
        case 'lambda': continue;
        case 'assignment': case 'augmented_assignment': case 'for_statement': this.hoistTarget(partsOf(child)[0]); break;
        case 'named_expression': this.hoistTarget(child.childForFieldName('name')); break;
        case 'as_pattern_target': this.hoistTarget(child.namedChild(0)); break;
        case 'global_statement':
          for (const name of child.namedChildren) if (name) this.scope.names.set(name.text, this.bind(name.text, this.module));
          continue;
        case 'nonlocal_statement': continue;
        case 'import_statement': case 'import_from_statement': case 'future_import_statement': this.hoistImport(child); continue;
        case 'case_pattern': this.hoistCase(child); break;
        case 'type_alias_statement': {
          const name = child.childForFieldName('left')?.descendantsOfType('identifier')[0];
          if (name) this.bind(name.text);
          continue;
        }
        default: break;
      }
      this.hoist(child);
    }
  }

  private hoistTarget(target: SyntaxNode | null): void {
    if (!target) return;
    if (target.type === 'identifier') this.bind(target.text);
    else if (['pattern_list', 'tuple_pattern', 'list_pattern', 'list_splat_pattern', 'tuple', 'list', 'expression_list', 'parenthesized_expression'].includes(target.type)) {
      for (const child of target.namedChildren) this.hoistTarget(child);
    }
  }

  private hoistImport(node: SyntaxNode): void {
    const module = node.childForFieldName('module_name');
    for (const child of node.namedChildren) {
      if (!child || child.id === module?.id || child.type === 'wildcard_import') continue;
      const name = child.type === 'aliased_import' ? child.childForFieldName('alias') : child;
      if (name) this.bind(node.type === 'import_statement' && child.type !== 'aliased_import' ? name.text.split('.')[0] : name.text);
    }
  }

  private hoistCase(pattern: SyntaxNode): void {
    const only = pattern.namedChild(0);
    if (only?.type === 'dotted_name' && only.namedChildCount === 1) this.bind(only.text);
    for (const child of pattern.descendantsOfType('as_pattern')) {
      const name = child?.namedChildren.at(-1);
      if (name?.type === 'identifier') this.bind(name.text);
    }
  }

  // ── Statements ───────────────────────────────────────────

  private visitBlock(block: SyntaxNode): void {
    for (const child of (this.blocks.get(block.id) ?? block).namedChildren) {
      if (child) this.visitStatement(child);
    }
  }

  /** Reads code that may not run, so that what it finds out about a name is not known after it. */
  private visitBranch(node: SyntaxNode | null, facts: Array<[string, Expr]> = []): void {
    if (!node) return;
    const before = this.narrowed;
    const own = this.narrowed = new Map([...before, ...facts]);
    this.visitBlock(node);
    this.narrowed = before;
    const given = new Map(facts);
    for (const [name, value] of own) if (before.get(name) !== value && given.get(name) !== value) before.delete(name);
    for (const name of [...before.keys()]) if (!own.has(name)) before.delete(name);
  }

  private visitLoop(node: SyntaxNode, run: () => void): void {
    // The second time round, a name may hold what the end of the loop gave it.
    const set = new Set<string>();
    for (const child of node.descendantsOfType(['assignment', 'augmented_assignment', 'for_statement', 'named_expression'])) {
      const target = child?.childForFieldName(child.type === 'named_expression' ? 'name' : 'left');
      if (!target) continue;
      set.add(target.text);
      for (const name of target.descendantsOfType('identifier')) if (name) set.add(name.text);
    }
    for (const name of set) this.narrowed.delete(name);
    run();
    for (const name of set) this.narrowed.delete(name);
  }

  private visitStatement(node: SyntaxNode): void {
    switch (node.type) {
      case 'function_definition': this.visitFunction(node, []); return;
      case 'class_definition': this.visitClass(node); return;
      case 'decorated_definition': this.visitDecorated(node); return;
      case 'import_statement': this.visitImport(node); return;
      case 'import_from_statement': this.visitFromImport(node); return;
      case 'type_alias_statement': this.visitTypeAlias(node); return;
      case 'if_statement': this.visitIf(node); return;
      case 'while_statement': this.visitLoop(node, () => {
        const condition = node.childForFieldName('condition');
        if (condition) this.visit(condition);
        this.visitBranch(node.childForFieldName('body'), this.facts(condition, true));
        this.visitBranch(node.childForFieldName('alternative')?.childForFieldName('body') ?? null);
      }); return;
      case 'for_statement': this.visitLoop(node, () => {
        const right = node.childForFieldName('right');
        const items = right ? this.visit(right) : UNKNOWN;
        const left = node.childForFieldName('left');
        if (left) this.assign(left, this.each(items));
        this.visitBranch(node.childForFieldName('body'));
        this.visitBranch(node.childForFieldName('alternative')?.childForFieldName('body') ?? null);
      }); return;
      case 'try_statement':
        for (const child of node.namedChildren) {
          if (!child) continue;
          if (child.type === 'block') this.visitBranch(child);
          else this.visitBranchOf(child);
        }
        return;
      case 'with_statement': {
        for (const item of node.descendantsOfType('with_item')) {
          if (item?.parent?.parent?.id === node.id) this.visitWithItem(item);
        }
        const body = node.childForFieldName('body');
        if (body) this.visitBlock(body);
        return;
      }
      case 'match_statement': this.visitMatch(node); return;
      case 'return_statement': {
        const value = node.namedChild(0);
        const result = value ? this.visit(value) : BASIC;
        if (this.functionState) (this.functionState.declaration.results ??= []).push(result);
        return;
      }
      case 'assert_statement': {
        for (const child of node.namedChildren) if (child) this.visit(child);
        for (const [name, value] of this.facts(node.namedChild(0), true)) this.narrowed.set(name, value);
        return;
      }
      case 'global_statement': case 'nonlocal_statement': case 'comment': case 'future_import_statement': return;
      case 'block': this.visitBlock(node); return;
      case 'delete_statement': for (const child of node.namedChildren) if (child) this.visit(child); return;
      default: this.visit(node);
    }
  }

  /** `except`, `finally` and `else`, which hold their code in a block of their own. */
  private visitBranchOf(clause: SyntaxNode): void {
    for (const child of clause.namedChildren) {
      if (!child) continue;
      if (child.type === 'block') this.visitBranch(child);
      else if (child.type === 'as_pattern') {
        const caught = this.visit(child.namedChild(0)!);
        const target = child.childForFieldName('alias')?.namedChild(0);
        const types = caught[0] === 'tuple' ? caught[1] : [caught];
        if (target) this.assign(target, ['any', types.map((type): Expr => ['new', type])]);
      } else this.visit(child);
    }
  }

  private visitWithItem(item: SyntaxNode): void {
    const value = item.childForFieldName('value');
    if (value?.type !== 'as_pattern') { if (value) this.visit(value); return; }
    const entered = this.visit(value.namedChild(0)!);
    const target = value.childForFieldName('alias')?.namedChild(0);
    if (target) this.assign(target, entered === UNKNOWN || entered[0] === 'external' ? entered : ['entered', entered]);
  }

  private visitIf(node: SyntaxNode): void {
    const condition = node.childForFieldName('condition');
    if (condition) this.visit(condition);
    const body = node.childForFieldName('consequence');
    this.visitBranch(body, this.facts(condition, true));
    const before = new Map(this.narrowed);
    let others = this.facts(condition, false);
    for (const clause of node.childrenForFieldName('alternative')) {
      if (!clause) continue;
      if (clause.type === 'elif_clause') {
        const next = clause.childForFieldName('condition');
        if (next) this.visit(next);
        this.visitBranch(clause.childForFieldName('consequence'), [...others, ...this.facts(next, true)]);
        others = [...others, ...this.facts(next, false)];
      } else this.visitBranch(clause.childForFieldName('body'), others);
    }
    // After `if not isinstance(x, Foo): return`, x is a Foo.
    if (body && this.leaves(body) && !node.childForFieldName('alternative')) {
      for (const [name, value] of before) this.narrowed.set(name, value);
      for (const [name, value] of this.facts(condition, false)) this.narrowed.set(name, value);
    }
  }

  private leaves(block: SyntaxNode): boolean {
    const last = block.namedChildren.filter(child => !EXTRA.has(child?.type ?? '')).at(-1);
    return !!last && ['return_statement', 'raise_statement', 'continue_statement', 'break_statement'].includes(last.type);
  }

  /** What `isinstance(x, Foo)` proves about x when the condition holds, or when it does not. */
  private facts(condition: SyntaxNode | null, holds: boolean): Array<[string, Expr]> {
    if (!condition) return [];
    if (condition.type === 'parenthesized_expression') return this.facts(condition.namedChild(0), holds);
    if (condition.type === 'not_operator') return this.facts(condition.childForFieldName('argument'), !holds);
    if (condition.type === 'boolean_operator') {
      const rights: SyntaxNode[] = [];
      let first = condition;
      while (first.type === 'boolean_operator' && (first.childForFieldName('operator')?.type === 'and') === holds) {
        const [left, right] = partsOf(first);
        rights.push(right);
        first = left;
      }
      // `a and b` proves nothing when it does not hold, because either can be the reason.
      if (first.type !== 'boolean_operator') rights.push(first);
      return rights.reverse().flatMap(part => this.facts(part, holds));
    }
    if (condition.type !== 'call' || condition.childForFieldName('function')?.text !== 'isinstance') return [];
    const [object, type] = condition.childForFieldName('arguments')?.namedChildren.filter(child => !EXTRA.has(child?.type ?? '')) ?? [];
    if (!object || !type || !['identifier', 'attribute'].includes(object.type)) return [];
    const names = type.type === 'tuple' ? type.namedChildren : [type];
    const classes = names.filter(name => name && ['identifier', 'attribute'].includes(name.type)).map(name => this.quietly(() => this.visit(name!)));
    // A class from outside says nothing about our own members, so what was known before still counts.
    if (!holds) return [[object.text, ['except', this.quietly(() => this.visit(object)), classes]]];
    if (!classes.length || classes.some(value => value[0] === 'global' || value[0] === 'external')) return [];
    return [[object.text, ['any', classes.map((value): Expr => ['new', value])]]];
  }

  private quietly<T>(run: () => T): T {
    const before = this.isQuiet;
    this.isQuiet = true;
    try { return run(); } finally { this.isQuiet = before; }
  }

  private visitMatch(node: SyntaxNode): void {
    const subjects = node.childrenForFieldName('subject').map(subject => subject ? this.visit(subject) : UNKNOWN);
    const subject = subjects.length === 1 ? subjects[0] : UNKNOWN;
    const text = node.childForFieldName('subject')?.text;
    for (const clause of node.childForFieldName('body')?.namedChildren ?? []) {
      if (clause?.type !== 'case_clause') continue;
      const patterns = clause.namedChildren.filter(child => child?.type === 'case_pattern');
      const facts: Array<[string, Expr]> = [];
      for (const pattern of patterns) {
        const value = this.visitPattern(pattern!, subject);
        if (text && patterns.length === 1 && value !== subject && value !== UNKNOWN) facts.push([text, value]);
      }
      const guard = clause.childForFieldName('guard');
      if (guard) for (const child of guard.namedChildren) if (child) this.visit(child);
      this.visitBranch(clause.childForFieldName('consequence'), facts);
    }
  }

  /** Reads one `case` pattern and gives what matched it. */
  private visitPattern(pattern: SyntaxNode, subject: Expr): Expr {
    const node = pattern.type === 'case_pattern' ? pattern.namedChild(0) : pattern;
    if (!node) return subject;
    switch (node.type) {
      case 'dotted_name': {
        const names = node.namedChildren.map(child => child!.text);
        if (names.length === 1) { this.addValue(this.bindings[this.bind(names[0])], subject); return subject; }
        this.visitDotted(node, 'references');
        return subject;
      }
      case 'as_pattern': {
        const value = this.visitPattern(node.namedChild(0)!, subject);
        const name = node.namedChildren.at(-1);
        if (name?.type === 'identifier') this.addValue(this.bindings[this.bind(name.text)], value);
        return value;
      }
      case 'class_pattern': {
        const name = node.namedChildren.find(child => child?.type === 'dotted_name');
        const type = name ? this.visitDotted(name, 'references') : UNKNOWN;
        for (const child of node.namedChildren) if (child?.type === 'case_pattern') this.visitPattern(child, UNKNOWN);
        return type[0] === 'global' || type[0] === 'external' ? UNKNOWN : ['new', type];
      }
      case 'union_pattern':
        return ['any', node.namedChildren.flatMap(child => child ? [this.visitPattern(child, subject)] : [])];
      default:
        for (const child of node.namedChildren) if (child) this.visitPattern(child, UNKNOWN);
        return subject;
    }
  }

  private visitDotted(node: SyntaxNode, kind: UseKind): Expr {
    const names = node.namedChildren.map(child => child!.text);
    let value = this.named(names[0]);
    this.use(node, kind, value);
    for (const name of names.slice(1)) {
      value = this.member(value, name);
      this.use(node, kind, value);
    }
    return value;
  }

  // ── Imports ──────────────────────────────────────────────

  private bindOutside(name: string, origin: string): void {
    const index = this.bind(name);
    this.addValue(this.bindings[index], ['external', origin]);
    this.outside.set(index, origin);
  }

  private visitImport(node: SyntaxNode): void {
    for (const child of node.namedChildren) {
      if (!child || !['dotted_name', 'aliased_import'].includes(child.type)) continue;
      const module = child.type === 'aliased_import' ? child.childForFieldName('name')!.text : child.text;
      const alias = child.type === 'aliased_import' ? child.childForFieldName('alias')?.text : undefined;
      const bound = alias ? module : module.split('.')[0];
      const path = this.resolveModule(bound);
      const name = alias ?? bound;
      if (path) this.addValue(this.bindings[this.bind(name)], ['module', path]);
      else this.bindOutside(name, module);
    }
  }

  private visitFromImport(node: SyntaxNode): void {
    const moduleNode = node.childForFieldName('module_name');
    if (!moduleNode) return;
    const path = this.resolveModule(moduleNode.text);
    for (const child of node.namedChildren) {
      if (!child || child.id === moduleNode.id) continue;
      if (child.type === 'wildcard_import') {
        if (path) this.usage.wildcards.push(path);
        continue;
      }
      const nameNode = child.type === 'aliased_import' ? child.childForFieldName('name') : child;
      if (!nameNode || !['dotted_name', 'identifier'].includes(nameNode.type)) continue;
      const alias = child.type === 'aliased_import' ? child.childForFieldName('alias')!.text : nameNode.text;
      if (!path) { this.bindOutside(alias, nameNode.text); continue; }
      const value: Expr = ['import', path, nameNode.text];
      this.addValue(this.bindings[this.bind(alias)], value);
      this.use(node, 'imports', value, `${this.filePath}::__file__`);
    }
  }

  // ── Functions and classes ────────────────────────────────

  private visitDecorated(node: SyntaxNode): void {
    const definition = node.childForFieldName('definition');
    if (!definition) return;
    const decorators = node.namedChildren.filter(child => child?.type === 'decorator') as SyntaxNode[];
    const symbol = this.symbolAt(definition.childForFieldName('name')?.text ?? '', definition);
    const names: string[] = [];
    for (const decorator of decorators) {
      const expression = decorator.namedChildren.find(child => !EXTRA.has(child?.type ?? ''));
      if (!expression) continue;
      const callee = expression.type === 'call' ? expression.childForFieldName('function')! : expression;
      const name = callee.type === 'attribute' ? callee.childForFieldName('attribute')!.text : callee.text;
      names.push(name);
      const value = this.visit(expression);
      const source = expression.type === 'call' ? this.quietly(() => this.visit(callee)) : value;
      if (symbol) this.use(decorator, 'decorates', source, symbol);
      // `@app.route("/")` hands the function to code that may call it.
      if (symbol && !(QUIET_DECORATORS.has(name) && (this.outsideName(callee) ?? name) === name)) this.use(decorator, 'possible', ['symbol', symbol]);
    }
    if (definition.type === 'class_definition') this.visitClass(definition);
    else this.visitFunction(definition, names);
  }

  private visitFunction(node: SyntaxNode, decorators: string[]): void {
    const nameNode = node.childForFieldName('name');
    if (!nameNode) return;
    const name = nameNode.text;
    const symbol = this.symbolAt(name, node);
    const declaration: Declaration = { kind: 'function', ...(symbol ? { symbol } : {}), members: {} };
    const index = this.declare(declaration);
    const value: Expr = ['declaration', index];
    const ownClass = this.scope.isClass ? this.classIndex : undefined;
    if (node.child(0)?.type === 'async') declaration.async = true;

    const binding = this.bindings[this.bind(name)];
    if (symbol) binding.symbol ??= symbol;
    const isGetter = decorators.some(item => GETTERS.has(item));
    if (!decorators.some(item => item === 'setter' || item === 'deleter')) {
      this.addValue(binding, value);
      if (ownClass !== undefined) this.addMember(ownClass, name, { ...(symbol ? { symbol } : {}), value, ...(isGetter ? { getter: true } : {}) });
    }
    if (ownClass !== undefined && symbol && /^__\w+__$/.test(name)) {
      // Python calls `__init__`, `__enter__` and the like itself.
      const classSymbol = this.declarations[ownClass].symbol;
      if (classSymbol) this.use(node, 'possible', ['symbol', symbol], classSymbol);
    }

    const scope: Scope = { names: new Map(), parent: this.around() };
    const outside = this.scope;
    const state: FunctionState = { declaration, yields: [], classIndex: ownClass };
    const before = { state: this.functionState, owner: this.owner, narrowed: this.narrowed };
    this.functionState = state;
    this.owner = symbol ?? this.owner;
    this.narrowed = new Map();
    this.inScope(scope, () => {
      const parameters = node.childForFieldName('parameters');
      this.visitParameters(parameters, declaration, outside, ownClass !== undefined && !decorators.includes('staticmethod')
        ? decorators.includes('classmethod') || ['__new__', '__init_subclass__', '__class_getitem__'].includes(name) ? ['declaration', ownClass] : ['this', ownClass] : undefined);
      const returns = node.childForFieldName('return_type');
      if (returns) this.inScope(outside, () => {
        declaration.returns = this.visitType(returns);
        const generic = returns.namedChild(0);
        const sent = generic?.type === 'generic_type' && ['Generator', 'AsyncGenerator'].includes(this.outsideName(generic.namedChild(0)) ?? '')
          ? generic.namedChild(1)?.namedChildren.filter(child => !EXTRA.has(child?.type ?? ''))[1] : undefined;
        if (sent) state.sent = this.quietly(() => this.visitType(sent));
      });
      const body = node.childForFieldName('body');
      if (body) { this.hoist(body); this.visitBlock(body); }
    });
    if (state.yields.length) {
      // Calling it gives something to go through, not what `return` says.
      declaration.results = [['array', state.yields]];
      declaration.async = undefined;
    }
    if (declaration.async === undefined) delete declaration.async;
    this.functionState = before.state;
    this.owner = before.owner;
    this.narrowed = before.narrowed;
    this.narrowed.delete(name);
  }

  private visitParameters(parameters: SyntaxNode | null, declaration: Declaration, outside: Scope, self?: Expr): void {
    let isFirst = true;
    for (const parameter of parameters?.namedChildren ?? []) {
      if (!parameter || EXTRA.has(parameter.type)) continue;
      // `a`, `a: T`, `a=1` and `a: T = 1`.
      const parts = ['typed_parameter', 'default_parameter', 'typed_default_parameter'].includes(parameter.type) ? partsOf(parameter) : [parameter];
      const inner = parts[0];
      const nameNode = inner.type === 'identifier' ? inner : inner.namedChild(0);
      const typeNode = parameter.type.startsWith('typed_') ? parts[1] : undefined;
      const defaultNode = parameter.type.endsWith('default_parameter') ? parts.at(-1) : undefined;
      const isList = inner.type === 'list_splat_pattern';
      const isMap = inner.type === 'dictionary_splat_pattern';
      let type = typeNode ? this.inScope(outside, () => this.visitType(typeNode)) : undefined;
      if (type && isList) type = ['array', type];
      if (type && isMap) type = ['dict', BASIC_TYPE, type];
      const value = defaultNode ? this.inScope(outside, () => this.visit(defaultNode)) : undefined;
      if (isFirst && self && nameNode && inner.type === 'identifier') {
        this.bindings[this.bind(nameNode.text)].value = self;
        isFirst = false;
        continue;
      }
      isFirst = false;
      if (nameNode?.type === 'identifier') {
        const binding = this.bindings[this.bind(nameNode.text)];
        if (type) binding.type = type;
        if (value && value !== BASIC) this.addValue(binding, ['default', value]);
      }
      (declaration.parameters ??= []).push(type ?? UNKNOWN_TYPE);
    }
  }

  private visitClass(node: SyntaxNode): void {
    const nameNode = node.childForFieldName('name');
    if (!nameNode) return;
    const name = nameNode.text;
    const symbol = this.symbolAt(name, node);
    const declaration: Declaration = { kind: 'class', shared: true, ...(symbol ? { symbol } : {}), members: {}, bases: [] };
    const index = this.declare(declaration);
    const binding = this.bindings[this.bind(name)];
    if (symbol) binding.symbol ??= symbol;
    this.addValue(binding, ['declaration', index]);
    const outer = this.classIndex;
    if (this.scope.isClass && outer !== undefined) this.addMember(outer, name, { ...(symbol ? { symbol } : {}), value: ['declaration', index] });

    const owner = this.owner;
    this.owner = symbol ?? owner;
    for (const base of node.childForFieldName('superclasses')?.namedChildren ?? []) {
      if (!base || EXTRA.has(base.type)) continue;
      if (base.type === 'keyword_argument') { this.visit(base); continue; }
      const target = base.type === 'subscript' ? base.childForFieldName('value')! : base;
      const value = this.visit(base.type === 'subscript' ? target : base, 'inherits');
      if (base.type === 'subscript') for (const argument of base.childrenForFieldName('subscript')) if (argument) this.visitType(argument);
      const outside = this.outsideName(target);
      declaration.bases!.push(outside !== undefined && QUIET_BASES.has(outside) ? BASIC : value);
      if (outside !== undefined && ENUMS.has(outside)) declaration.isEnum = true;
      if (outside === 'Protocol') declaration.isProtocol = true;
      if (outside === 'NamedTuple') declaration.fields = [];
    }
    this.classIndex = index;
    const narrowed = this.narrowed;
    this.narrowed = new Map();
    this.inScope({ names: new Map(), parent: this.around(), isClass: true }, () => {
      const body = node.childForFieldName('body');
      // A name that the class sets further down is not known yet, so nothing is hoisted here.
      if (body) this.visitBlock(body);
    });
    this.narrowed = narrowed;
    this.narrowed.delete(name);
    this.classIndex = outer;
    this.owner = owner;
  }

  private addMember(classIndex: number, name: string, member: Member): void {
    const { members } = this.declarations[classIndex];
    if (!Object.hasOwn(members, name)) {
      Object.defineProperty(members, name, { value: member, enumerable: true, configurable: true, writable: true });
      return;
    }
    const known = members[name];
    known.symbol ??= member.symbol;
    known.type ??= member.type;
    if (member.hides) known.hides = true;
    if (member.getter) known.getter = true;
    if (member.value) this.addValue(known, member.value);
  }

  // ── Setting names ────────────────────────────────────────

  private assign(target: SyntaxNode, value: Expr, type?: Type): void {
    switch (target.type) {
      case 'identifier': {
        const index = this.find(target.text) ?? this.bind(target.text);
        const binding = this.bindings[index];
        if (this.scope === this.module) binding.symbol ??= this.symbolAt(target.text, target);
        if (type) binding.type ??= type;
        this.addValue(binding, value);
        if (this.scope.isClass && this.classIndex !== undefined) {
          const isMember = this.declarations[this.classIndex].isEnum && !type;
          this.addMember(this.classIndex, target.text, { hides: true, ...(type ? { type } : {}), value: isMember ? ['this', this.classIndex] : value });
          this.declarations[this.classIndex].fields?.push(target.text);
        }
        this.narrow(target.text, value === UNKNOWN || !binding.type ? value : ['assigned', value, ['local', index]]);
        return;
      }
      case 'attribute': {
        const object = target.childForFieldName('object')!;
        const name = target.childForFieldName('attribute')!.text;
        const holder = this.visit(object);
        // Setting a property calls it.
        this.use(target, 'references', this.member(holder, name));
        const self = holder[0] === 'local' ? this.bindings[holder[1]].value : undefined;
        if (self && (self[0] === 'this' || self[0] === 'declaration') && this.declarations[self[1]].kind === 'class') {
          this.addMember(self[1], name, { ...(type ? { type } : {}), value });
          const known = this.declarations[self[1]].members[name].type;
          this.narrow(target.text, value === UNKNOWN || !known ? value : ['assigned', value, ['member', holder, name]]);
        } else this.narrow(target.text, UNKNOWN);
        return;
      }
      case 'pattern_list': case 'tuple_pattern': case 'list_pattern': case 'tuple': case 'list': case 'expression_list': {
        const parts = partsOf(target);
        const splat = parts.findIndex(part => part.type === 'list_splat_pattern');
        parts.forEach((part, index) => {
          const isAfterSplat = splat >= 0 && index > splat;
          const item: Expr = value === UNKNOWN || value[0] === 'external' ? value
            : (value[0] === 'tuple' || value[0] === 'array') && splat < 0 && value[1].length === parts.length ? value[1][index]
            : ['at', value, isAfterSplat ? null : index];
          if (part.type === 'list_splat_pattern') this.assign(part.namedChild(0)!, ['array', [item]]);
          else this.assign(part, item);
        });
        return;
      }
      case 'parenthesized_expression': this.assign(target.namedChild(0)!, value, type); return;
      default: this.visit(target);
    }
  }

  private narrow(text: string, value: Expr): void {
    for (const key of [...this.narrowed.keys()]) if (key.startsWith(`${text}.`)) this.narrowed.delete(key);
    if (value === UNKNOWN) this.narrowed.delete(text); else this.narrowed.set(text, value);
  }

  private visitAssignment(node: SyntaxNode): Expr {
    // `a`, `a: T`, `a = b` and `a: T = b`.
    const [left, ...rest] = partsOf(node);
    const typeNode = rest[0]?.type === 'type' ? rest.shift() : undefined;
    const right = rest.at(-1);
    const annotation = typeNode ? this.visitType(typeNode) : undefined;
    const isAlias = typeNode && this.outsideName(typeNode.namedChild(0)) === 'TypeAlias';
    const value = right ? this.visit(right) : UNKNOWN;
    if (left.type === 'identifier' && right && (!annotation || isAlias)) {
      this.addAlias(left.text, right, !!isAlias);
      if (left.text === '__all__') { this.usage.all = []; this.visitAll(right); }
    }
    this.assign(left, value, isAlias ? undefined : annotation);
    return value;
  }

  /** `Pair = Union[A, B]`, `T = TypeVar("T", bound=A)` and `Name = A | None` name a type. */
  private addAlias(name: string, right: SyntaxNode, isSure: boolean): void {
    const callee = right.type === 'call' ? this.outsideName(right.childForFieldName('function')) : undefined;
    let type: Type | undefined;
    if (callee === 'TypeVar' || callee === 'NewType') {
      const parts = (right.childForFieldName('arguments')?.namedChildren ?? []).slice(1);
      const bound = parts.flatMap(part => part?.type === 'keyword_argument' ? part.childForFieldName('name')?.text === 'bound' ? [part.childForFieldName('value')!] : [] : part ? [part] : []);
      if (bound.length) type = ['union', bound.map(part => this.visitType(part))];
    } else if (isSure || right.type === 'subscript' || (right.type === 'binary_operator' && right.childForFieldName('operator')?.text === '|')) {
      type = this.quietly(() => this.visitType(right));
    }
    if (!type || type === UNKNOWN_TYPE) return;
    const index = this.declare({ kind: 'alias', members: {}, alias: type });
    this.bindings[this.bind(name)].typeOf = index;
  }

  private visitTypeAlias(node: SyntaxNode): void {
    const name = node.childForFieldName('left')?.descendantsOfType('identifier')[0];
    const right = node.childForFieldName('right');
    if (!name || !right) return;
    const binding = this.bindings[this.bind(name.text)];
    binding.typeOf = this.declare({ kind: 'alias', members: {}, alias: this.visitType(right) });
  }

  private visitAll(list: SyntaxNode): void {
    // Only a list that is written out says which names are not in it.
    if (!['list', 'tuple'].includes(list.type) || !list.namedChildren.every(item => item?.type === 'string' || item?.type === 'comment')) this.isAllOpen = true;
    for (const text of list.descendantsOfType('string_content')) {
      if (!text) continue;
      this.use(text, 'references', this.named(text.text));
      this.usage.all?.push(text.text);
    }
  }

  // ── Values ───────────────────────────────────────────────

  private member(object: Expr, name: string): Expr {
    if (object[0] === 'external' || object[0] === 'global' || (object[0] === 'local' && this.bindings[object[1]].value?.[0] === 'external')) return ['external', name];
    return ['member', object, name];
  }

  private each(value: Expr): Expr {
    if (value === UNKNOWN || value[0] === 'external' || value === BASIC) return value;
    return ['each', value];
  }

  private visitAllChildren(node: SyntaxNode): Expr {
    for (const child of node.namedChildren) if (child && !EXTRA.has(child.type)) this.visit(child);
    return UNKNOWN;
  }

  /** Reads an expression: notes what it uses and gives what it is. */
  private visit(node: SyntaxNode, kind: UseKind = 'references'): Expr {
    const type = node.type;
    if (CHAINED.has(type)) return this.visitChain(node, type, kind);
    switch (type) {
      case 'identifier': {
        const name = node.text;
        const value = this.named(name);
        this.use(node, kind, value);
        return this.narrowed.get(name) ?? value;
      }
      case 'parenthesized_expression': case 'expression_statement': case 'type': {
        const parts = partsOf(node);
        if (parts.length === 1) return this.visit(parts[0], kind);
        for (const part of parts) this.visit(part);
        return UNKNOWN;
      }
      case 'assignment': return this.visitAssignment(node);
      case 'augmented_assignment': {
        const right = this.visit(node.childForFieldName('right')!);
        const left = node.childForFieldName('left')!;
        if (left.text === '__all__') this.visitAll(node.childForFieldName('right')!);
        const value = this.visit(left);
        if (left.type === 'identifier') this.addValue(this.bindings[this.find(left.text) ?? this.bind(left.text)], right);
        return value;
      }
      case 'named_expression': {
        const value = this.visit(node.childForFieldName('value')!);
        this.assign(node.childForFieldName('name')!, value);
        return value;
      }
      case 'conditional_expression': {
        const [then, condition, other] = partsOf(node);
        this.visit(condition);
        const first = this.withFacts(this.facts(condition, true), () => this.visit(then));
        return ['any', [first, other ? this.withFacts(this.facts(condition, false), () => this.visit(other)) : UNKNOWN]];
      }
      case 'unary_operator': case 'not_operator': case 'comparison_operator': this.visitAllChildren(node); return BASIC;
      case 'await': { const value = this.visit(node.namedChild(0)!); return value === UNKNOWN || value[0] === 'external' ? value : ['await', value]; }
      case 'yield': {
        const from = node.children.some(child => child?.type === 'from');
        const value = node.namedChild(0) ? this.visit(node.namedChild(0)!) : BASIC;
        this.functionState?.yields.push(from ? this.each(value) : value);
        return this.functionState?.sent ? ['typed', this.functionState.sent] : value[0] === 'call' ? ['await', value] : UNKNOWN;
      }
      case 'lambda': return this.visitLambda(node);
      case 'list': case 'set': return ['array', this.visitItems(node)];
      case 'tuple': case 'expression_list': return ['tuple', this.visitItems(node)];
      case 'dictionary': {
        const keys: Expr[] = [];
        const values: Expr[] = [];
        for (const pair of node.namedChildren) {
          if (pair?.type === 'pair') {
            keys.push(this.visit(pair.childForFieldName('key')!));
            values.push(this.visit(pair.childForFieldName('value')!));
          } else if (pair?.type === 'dictionary_splat') {
            const other = this.visit(pair.namedChild(0)!);
            keys.push(this.each(other));
            values.push(['at', other, null]);
          } else if (pair) this.visit(pair);
        }
        return ['dict', keys, values];
      }
      case 'list_comprehension': case 'set_comprehension': case 'generator_expression': case 'dictionary_comprehension':
        return this.visitComprehension(node);
      case 'string': case 'concatenated_string':
        for (const part of node.text.includes('{') ? node.descendantsOfType('interpolation') : []) {
          // A text inside a text was read with the outer one.
          let parent = part?.parent;
          while (parent && parent.id !== node.id && parent.type !== 'interpolation') parent = parent.parent;
          if (part && parent?.id === node.id) this.visitAllChildren(part);
        }
        return BASIC;
      case 'integer': case 'float': case 'true': case 'false': case 'none': case 'ellipsis': return BASIC;
      case 'keyword_argument': return this.visit(node.childForFieldName('value')!);
      case 'list_splat': case 'dictionary_splat': return this.visit(node.namedChild(0)!);
      case 'function_definition': case 'class_definition': case 'decorated_definition': this.visitStatement(node); return UNKNOWN;
      case 'type_conversion': case 'comment': return UNKNOWN;
      default: return this.visitAllChildren(node);
    }
  }

  /**
   * `a + b + c`, `a.b().c()` and `a[0][1]` are nested on the left, as deep as they are long.
   * So they are walked from the inside out in a loop, and not by recursion.
   */
  private visitChain(node: SyntaxNode, type: string, kind: UseKind): Expr {
    const steps: Array<{ node: SyntaxNode; type: string; parts: SyntaxNode[] }> = [];
    let first = node;
    for (;;) {
      const parts = partsOf(first);
      // `super()` and `cast(X, y)` are not calls of a value.
      if (type === 'call' && this.isSpecialCall(parts[0], parts[1])) break;
      steps.push({ node: first, type, parts });
      first = parts[0];
      type = first.type;
      if (!CHAINED.has(type)) break;
    }
    const kindOf = (index: number): UseKind => index < 0 ? kind : steps[index].type === 'call' ? 'calls' : 'references';
    let value = type === 'call' ? this.visitSpecialCall(first) : this.visit(first, kindOf(steps.length - 1));
    // What the left side proves when it holds, and when it does not.
    let facts: { isAnd: boolean; list: Array<[string, Expr]> } | undefined;
    let choices: Expr[] | undefined;
    for (let index = steps.length - 1; index >= 0; index--) {
      // Nobody writes a chain this long by hand, and nothing follows one from end to end.
      if (steps[index].type !== 'boolean_operator' && (steps.length - index) % MAX_CHAIN === 0) value = UNKNOWN;
      const { node, type, parts } = steps[index];
      const isBoolean = type === 'boolean_operator';
      const isAnd = isBoolean && node.childForFieldName('operator')?.type === 'and';
      if (!isBoolean || isAnd) choices = undefined;
      if (type === 'attribute') {
        const expr = this.member(value, parts[1].text);
        this.use(parts[1], kindOf(index - 1), expr);
        value = this.narrowed.size ? this.narrowed.get(node.text) ?? expr : expr;
      } else if (type === 'call') value = this.visitCall(value, parts[0], parts[1]);
      else if (type === 'subscript') value = this.visitSubscript(node, value, parts.slice(1));
      else if (isBoolean) {
        const left = parts[0];
        const known = facts ? facts.isAnd === isAnd ? facts.list : [] : this.facts(left, isAnd);
        const second = this.withFacts(known, () => this.visit(parts[1]));
        facts = { isAnd, list: index > 0 && steps[index - 1].type === 'boolean_operator' ? [...known, ...this.facts(parts[1], isAnd)] : [] };
        if (isAnd) value = second;
        else if (choices) choices.push(second);
        else value = ['any', choices = [value, second]];
      } else {
        const right = this.visit(parts[1]);
        if (value === BASIC || value === UNKNOWN || value[0] === 'external') value = value === BASIC && right !== BASIC ? UNKNOWN : value;
        else value = ['call', ['member', value, OPERATORS[node.childForFieldName('operator')?.text ?? ''] ?? '']];
      }
    }
    return value;
  }

  private visitSubscript(node: SyntaxNode, object: Expr, indexes: SyntaxNode[]): Expr {
    for (const index of indexes) this.visit(index);
    const narrowed = this.narrowed.size ? this.narrowed.get(node.text) : undefined;
    if (narrowed) return narrowed;
    if (indexes.length === 1 && indexes[0].type === 'slice') return object;
    if (object === UNKNOWN || object[0] === 'external' || object === BASIC || object[0] === 'global') return object === BASIC ? BASIC : UNKNOWN;
    const position = indexes.length === 1 && indexes[0].type === 'integer' ? Number(indexes[0].text) : NaN;
    return ['at', object, Number.isSafeInteger(position) ? position : null];
  }

  private withFacts<T>(facts: Array<[string, Expr]>, run: () => T): T {
    if (!facts.length) return run();
    const before = this.narrowed;
    this.narrowed = new Map([...before, ...facts]);
    try { return run(); } finally { this.narrowed = before; }
  }

  private visitItems(node: SyntaxNode): Expr[] {
    return node.namedChildren.flatMap(child => {
      if (!child || EXTRA.has(child.type)) return [];
      return [child.type === 'list_splat' ? this.each(this.visit(child.namedChild(0)!)) : this.visit(child)];
    });
  }

  private visitComprehension(node: SyntaxNode): Expr {
    return this.inScope({ names: new Map(), parent: this.scope }, () => {
      const before = this.narrowed;
      this.narrowed = new Map(before);
      for (const clause of node.namedChildren) {
        if (clause?.type === 'for_in_clause') {
          const items = clause.childrenForFieldName('right').flatMap(right => right ? [this.visit(right)] : []);
          const left = clause.childForFieldName('left')!;
          this.hoistTarget(left);
          this.assign(left, this.each(items.length === 1 ? items[0] : ['tuple', items]));
        } else if (clause?.type === 'if_clause') {
          const condition = clause.namedChild(0);
          if (condition) this.visit(condition);
          for (const [name, value] of this.facts(condition, true)) this.narrowed.set(name, value);
        }
      }
      const body = node.childForFieldName('body');
      let result: Expr = UNKNOWN;
      if (body?.type === 'pair') result = ['dict', [this.visit(body.childForFieldName('key')!)], [this.visit(body.childForFieldName('value')!)]];
      else if (body) result = ['array', [this.visit(body)]];
      this.narrowed = before;
      return result;
    });
  }

  private visitLambda(node: SyntaxNode, expected?: Type, given?: Expr[]): Expr {
    const declaration: Declaration = { kind: 'function', members: {} };
    const index = this.declare(declaration);
    const before = { state: this.functionState, narrowed: this.narrowed };
    this.functionState = undefined;
    this.narrowed = new Map(this.narrowed);
    const outside = this.scope;
    this.inScope({ names: new Map(), parent: this.around() }, () => {
      const parameters = node.childForFieldName('parameters');
      this.visitParameters(parameters, declaration, outside);
      parameters?.namedChildren.forEach((parameter, position) => {
        if (parameter?.type === 'identifier' && given?.[position]) this.bindings[this.bind(parameter.text)].value = given[position];
      });
      if (expected) parameters?.namedChildren.forEach((parameter, position) => {
        if (parameter?.type === 'identifier') this.bindings[this.bind(parameter.text)].value = ['parameter', expected, position];
      });
      for (const parameter of parameters?.descendantsOfType('identifier') ?? []) if (parameter) this.narrowed.delete(parameter.text);
      declaration.results = [this.visit(node.childForFieldName('body')!)];
    });
    this.functionState = before.state;
    this.narrowed = before.narrowed;
    return ['declaration', index];
  }

  private isSpecialCall(callee: SyntaxNode, list: SyntaxNode): boolean {
    const name = this.outsideName(callee);
    return (name === 'super' && callee.type === 'identifier') || (name === 'cast' && list.namedChildCount === 2);
  }

  private visitSpecialCall(node: SyntaxNode): Expr {
    const [callee, list] = partsOf(node);
    if (this.outsideName(callee) === 'super') {
      this.visitAllChildren(list);
      return this.classIndex === undefined ? UNKNOWN : ['super', this.classIndex];
    }
    const type = this.visitType(list.namedChild(0)!);
    this.visit(list.namedChild(1)!);
    return ['typed', type];
  }

  private visitCall(callee: Expr, calleeNode: SyntaxNode, list: SyntaxNode): Expr {
    const name = this.outsideName(calleeNode);
    if (list.type === 'generator_expression') {
      const items = this.visit(list);
      return name && COPIES.has(name) ? items : name === 'next' || name === 'max' || name === 'min' ? this.each(items) : name ? UNKNOWN : ['call', callee];
    }
    const values: Expr[] = [];
    const nodes = partsOf(list);
    let position = 0;
    const isOverItems = name === 'map' || name === 'filter' || name === 'reduce';
    if (isOverItems && nodes[0]?.type === 'lambda') {
      const items = nodes.slice(1).map(argument => this.visit(argument));
      const each = items.map(item => this.each(item));
      return this.builtinCall(name, nodes, [this.visitLambda(nodes[0], undefined, name === 'reduce' ? [items[1] ?? UNKNOWN, each[0] ?? UNKNOWN] : each), ...items]);
    }
    for (const argument of nodes) {
      const value = argument.type === 'keyword_argument' && argument.childForFieldName('name')?.text === 'key' ? argument.childForFieldName('value') : undefined;
      if (value?.type === 'lambda') {
        // `items.sort(key=lambda item: item.name)` and `sorted(items, key=...)`.
        const list = name ? values[0] : callee[0] === 'member' ? callee[1] : undefined;
        values.push(this.visitLambda(value, undefined, list ? [this.each(list)] : undefined));
      } else if (argument.type === 'lambda' && callee !== UNKNOWN && !name) values.push(this.visitLambda(argument, ['argument', callee, position]));
      else values.push(this.visit(argument));
      position++;
    }
    if (name) return this.builtinCall(name, nodes, values);
    if (callee === UNKNOWN || callee[0] === 'external') return UNKNOWN;
    return ['call', callee];
  }

  /** What a function that comes with Python gives, for those that hand on their arguments. */
  private builtinCall(name: string, nodes: SyntaxNode[], values: Expr[]): Expr {
    const first = values[0] ?? UNKNOWN;
    if (DYNAMIC.has(name) && nodes.length > 1) {
      const key = nodes[1];
      const text = key.type === 'string' && !key.descendantsOfType('interpolation').length ? key.descendantsOfType('string_content')[0]?.text : undefined;
      const member = text ? this.member(first, text) : UNKNOWN;
      if (text) this.use(key, 'references', member);
      // `getattr(self, "visit_" + name)` can be any member.
      else if (first !== UNKNOWN && first !== EXTERNAL) this.use(key, 'references', ['element', first]);
      return name === 'getattr' ? values[2] ? ['any', [member, values[2]]] : member : BASIC;
    }
    if (PLAIN_CALLS.has(name)) return BASIC;
    if (!values.length) return UNKNOWN;
    if (name === 'type' && values.length === 1) return this.member(first, '__class__');
    if (COPIES.has(name)) return ['array', [this.each(first)]];
    if (SAME_VALUE.has(name)) return first;
    switch (name) {
      case 'dict': case 'OrderedDict': return first;
      case 'next': case 'anext': case 'min': case 'max': return values.length === 1 ? this.each(first) : ['any', values];
      case 'enumerate': return ['array', [['tuple', [BASIC, this.each(first)]]]];
      case 'zip': return ['array', [['tuple', values.map(value => this.each(value))]]];
      case 'filter': return ['array', [this.each(values[1] ?? UNKNOWN)]];
      case 'map': return ['array', [first === UNKNOWN || first[0] === 'external' ? UNKNOWN : ['call', first]]];
      case 'chain': return ['array', values.map(value => this.each(value))];
      default: return UNKNOWN;
    }
  }

  // ── Types ────────────────────────────────────────────────

  private visitType(node: SyntaxNode): Type {
    switch (node.type) {
      case 'type': case 'parenthesized_expression': return node.namedChild(0) ? this.visitType(node.namedChild(0)!) : UNKNOWN_TYPE;
      case 'none': case 'integer': case 'ellipsis': return BASIC_TYPE;
      case 'string': case 'concatenated_string': return this.visitTextType(node);
      case 'identifier': case 'attribute': case 'member_type': {
        const outside = this.outsideName(node);
        const expr = this.visit(node, 'references-type');
        if (outside !== undefined) return outsideType(outside, [], this.classIndex);
        return expr[0] === 'external' || expr === UNKNOWN ? UNKNOWN_TYPE : ['name', this.withoutNarrowing(node) ?? expr, []];
      }
      case 'subscript': case 'generic_type': {
        const base = node.type === 'subscript' ? node.childForFieldName('value')! : node.namedChild(0)!;
        const parts = (node.type === 'subscript' ? node.childrenForFieldName('subscript') : node.namedChild(1)?.namedChildren ?? [])
          .filter(child => child && !EXTRA.has(child.type)) as SyntaxNode[];
        const outside = this.outsideName(base);
        if (outside === 'Literal') return BASIC_TYPE;
        const expr = this.visit(base, 'references-type');
        const list = outside === 'Annotated' ? parts.slice(0, 1) : parts;
        for (const extra of parts.slice(list.length)) this.visit(extra.type === 'type' ? extra.namedChild(0)! : extra);
        const types = list.map(part => this.visitType(part));
        // `tuple[X, ...]` is a list of any length.
        if ((outside === 'tuple' || outside === 'Tuple') && parts.at(-1)?.text === '...') return ['array', types[0]];
        if (outside !== undefined) return outsideType(outside, types, this.classIndex);
        return expr[0] === 'external' || expr === UNKNOWN ? UNKNOWN_TYPE : ['name', expr, types];
      }
      case 'binary_operator': {
        // `A | B | C` is nested on the left.
        const parts: SyntaxNode[] = [];
        let first = node;
        for (; first.type === 'binary_operator'; first = partsOf(first)[0]) parts.push(partsOf(first)[1]);
        return ['union', [first, ...parts.reverse()].map(part => this.visitType(part))];
      }
      case 'union_type':
        return ['union', node.namedChildren.flatMap(child => child && !EXTRA.has(child.type) ? [this.visitType(child)] : [])];
      case 'list': return ['tuple', node.namedChildren.flatMap(child => child ? [this.visitType(child)] : [])];
      default: this.visit(node); return UNKNOWN_TYPE;
    }
  }

  private withoutNarrowing(node: SyntaxNode): Expr | undefined {
    return node.type === 'identifier' && this.narrowed.has(node.text) ? this.named(node.text) : undefined;
  }

  /** `"Foo"` in a type names the class, which may come later in the file. */
  private visitTextType(node: SyntaxNode): Type {
    const text = node.descendantsOfType('string_content').map(part => part?.text ?? '').join('').trim();
    if (!text || this.lineInText !== undefined) return UNKNOWN_TYPE;
    const tree = getParser('python').parse(text);
    const statement = tree?.rootNode.namedChild(0);
    const expression = statement?.type === 'expression_statement' ? statement.namedChild(0) : undefined;
    if (!expression || tree!.rootNode.hasError) return UNKNOWN_TYPE;
    this.lineInText = this.line(node);
    // When a text is read as a value it names nothing, so this is the only time that its names are seen.
    const isQuiet = this.isQuiet;
    this.isQuiet = false;
    this.isGuessedText = isQuiet;
    try { return this.visitType(expression); } finally { this.lineInText = undefined; this.isQuiet = isQuiet; this.isGuessedText = false; }
  }
}

const OPERATORS: Record<string, string> = {
  '+': '__add__', '-': '__sub__', '*': '__mul__', '/': '__truediv__', '//': '__floordiv__', '%': '__mod__', '**': '__pow__',
  '@': '__matmul__', '&': '__and__', '|': '__or__', '^': '__xor__', '<<': '__lshift__', '>>': '__rshift__',
};

/** What a type from Python or `typing` stands for. */
export function outsideType(name: string, parts: Type[], classIndex?: number): Type {
  const last = parts.at(-1) ?? UNKNOWN_TYPE;
  if (name === 'ContextVar') return ['dict', BASIC_TYPE, parts[0] ?? UNKNOWN_TYPE];
  if (LISTS.has(name)) return ['array', parts[0] ?? UNKNOWN_TYPE];
  if (name === 'tuple' || name === 'Tuple') return ['tuple', parts];
  if (MAPS.has(name)) return ['dict', parts[0] ?? UNKNOWN_TYPE, parts[1] ?? UNKNOWN_TYPE];
  if (name === 'Optional' || name === 'Union') return ['union', parts];
  if (INNER.has(name)) return parts[0] ?? UNKNOWN_TYPE;
  if (PROMISES.has(name)) return ['name', ['global', 'Promise'], [last]];
  if (ENTERED.has(name)) return ['array', parts[0] ?? UNKNOWN_TYPE];
  if (name === 'type' || name === 'Type') return parts[0] ? ['classOf', parts[0]] : UNKNOWN_TYPE;
  if (name === 'Callable') return ['function', parts[1] ?? null, parts[0]?.[0] === 'tuple' ? parts[0][1] : []];
  if (name === 'Self' && classIndex !== undefined) return ['valueOf', ['this', classIndex]];
  return PLAIN.has(name) ? BASIC_TYPE : UNKNOWN_TYPE;
}
