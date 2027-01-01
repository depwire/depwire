import type { ParsedFile, SymbolEdge, SymbolNode } from './types.js';
import type { Declaration, Expr, FileUsage, Member, Type } from './usage-model.js';

/** A declaration in a file. */
interface Place { file: string; declaration: Declaration }
type Value =
  | { kind: 'instance'; of: Place }
  | { kind: 'static'; of: Place }        // the class, function, object or module itself
  | { kind: 'module'; file: string }
  | { kind: 'list'; items: () => Value[] }
  | { kind: 'map'; items: () => Value[] }
  | { kind: 'promise'; items: () => Value[] }
  | { kind: 'signature'; file: string; returns: Type | null; parameters: Type[] }
  | { kind: 'basic' };                   // has no members from this project

/** How many steps one value is followed for. Each step takes several calls on the stack. */
const MAX_DEPTH = 200;
/** How often a circle is followed again until nothing new is found. */
const MAX_ROUNDS = 8;
const MAX_POSSIBLE_USES = 20;
const LIST_TYPES = new Set(['Array', 'ReadonlyArray', 'Set', 'ReadonlySet', 'Iterable', 'IterableIterator', 'AsyncIterable',
  'Generator', 'AsyncGenerator', 'Iterator', 'AsyncIterableIterator', 'ArrayIterator', 'ArrayLike']);
const MAP_TYPES = new Set(['Map', 'ReadonlyMap', 'WeakMap', 'Record']);
const SAME_TYPES = new Set(['Partial', 'Required', 'Readonly', 'NonNullable', 'Pick', 'Omit', 'Extract', 'Exclude', 'Awaited', 'NoInfer']);
/** What an array method hands to its callback, by parameter position. */
const EACH = new Set(['map', 'forEach', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'flatMap']);
const SAME_LIST = new Set(['filter', 'slice', 'concat', 'reverse', 'sort', 'toSorted', 'toReversed', 'splice', 'values', 'flat', 'with']);
const ONE_ITEM = new Set(['find', 'findLast', 'pop', 'shift', 'at']);

/** What the values that JavaScript itself provides have of their own. Written out, so that the Node version changes no answer. */
const BUILT_IN = {
  list: names(`
    BYTES_PER_ELEMENT add at buffer byteLength byteOffset clear concat copyWithin delete difference drop entries every fill
    filter find findIndex findLast findLastIndex flat flatMap forEach groups has includes index indexOf indices input
    intersection isDisjointFrom isSubsetOf isSupersetOf join keys lastIndexOf length map next pop push raw reduce reduceRight
    return reverse set shift size slice some sort splice subarray symmetricDifference take throw toArray toReversed toSorted
    toSpliced union unshift values with`),
  map: names(`
    clear delete entries forEach get getOrInsert getOrInsertComputed has keys set size values`),
  promise: names(`
    catch finally then`),
  signature: names(`
    apply arguments bind call caller length name prototype`),
  basic: names(`
    anchor at big blink bold charAt charCodeAt codePointAt compile concat description dotAll endsWith exec fixed flags
    fontcolor fontsize global hasIndices ignoreCase includes indexOf isWellFormed italics lastIndexOf length link localeCompare
    match matchAll multiline normalize padEnd padStart repeat replace replaceAll search slice small source split startsWith
    sticky strike sub substr substring sup test toExponential toFixed toLocaleLowerCase toLocaleUpperCase toLowerCase
    toPrecision toUpperCase toWellFormed trim trimEnd trimLeft trimRight trimStart unicode unicodeSets`),
};
function names(text: string): Set<string> {
  return new Set([...text.trim().split(/\s+/), 'constructor', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'toString', 'valueOf']);
}

const GLOBAL_CLASSES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'Object']);

/**
 * Follows every use to a declaration and adds the links that were missing. A name used on
 * something that cannot be followed becomes a possible use of the members with that name,
 * recorded on those symbols and never as a link.
 */
export function resolveUsage(files: ParsedFile[]): { added: number; possible: number } {
  return new Resolver(files).run();
}

class Resolver {
  private readonly usage = new Map<string, FileUsage>();
  private readonly symbols = new Map<string, SymbolNode>();
  private readonly values = new WeakMap<object, Value[]>();
  private readonly types = new WeakMap<object, Value[]>();
  private readonly settled = new WeakMap<object, Value[]>();
  private readonly lazy = new WeakMap<object, Value>();
  /** What is being followed now, with its depth. */
  private readonly active = new Map<object, number>();
  /** What the last round found for everything in an open circle. */
  private readonly rounds = new Map<object, Value[]>();
  /** Answers that wait for an open circle: kept for this round only, until the circle is closed. */
  private readonly waiting = new Map<object, { result: Value[]; circle: number; cache: WeakMap<object, Value[]> }>();
  private readonly activeTargets = new Set<unknown>();
  private readonly derived = new Map<Declaration, Place[]>();
  private readonly possible = new Map<string, Array<{ source: string; line: number }>>();
  /** The depth where the outermost circle begins that the current answer is part of. */
  private circle = Infinity;
  private changed = false;

  constructor(private readonly files: ParsedFile[]) {
    for (const file of files) {
      if (file.usage) this.usage.set(file.filePath, file.usage);
      for (const symbol of file.symbols) this.symbols.set(symbol.id, symbol);
    }
  }

  run(): { added: number; possible: number } {
    if (!this.usage.size) return { added: 0, possible: 0 };
    this.indexDerived();
    const scriptNames = this.scriptNames();
    let added = 0;
    for (const file of this.files) {
      const usage = file.usage;
      if (!usage) continue;
      const exact = new Map<string, Set<string>>();
      const found: SymbolEdge[] = [];
      for (const [source, line, kind, expr] of usage.uses) {
        if (expr[0] === 'global') {
          for (const symbol of scriptNames.get(expr[1]) ?? []) this.addPossible(symbol, source, line);
          continue;
        }
        if (expr[0] === 'element') {
          // `this[name]()` can be any member of this object, or of a class above or below it.
          const members = new Set<string>();
          for (const value of this.value(file.filePath, expr[1])) {
            if (value.kind === 'instance' || value.kind === 'static') this.addMembers(value.of, members);
          }
          for (const member of members) this.addPossible(member, source, line);
          continue;
        }
        const targets = this.targets(file.filePath, expr);
        if (!targets) {
          if (expr[0] === 'member') this.addPossible(expr[2], source, line);
          continue;
        }
        for (const target of targets) {
          const symbol = this.symbols.get(target);
          if (!symbol || symbol.kind === 'export') continue;
          const key = `${target}\n${line}`;
          const sources = exact.get(key) ?? new Set<string>();
          sources.add(source);
          exact.set(key, sources);
          if (source === target || !(this.symbols.has(source) || source.endsWith('::__file__'))) continue;
          found.push({ source, target, kind, filePath: file.filePath, line });
        }
      }
      // A function on an object is now a symbol of its own, so a call inside it no longer
      // belongs to the function around the object.
      file.edges = file.edges.filter(edge => {
        if (edge.kind !== 'calls') return true;
        const sources = exact.get(`${edge.target}\n${edge.line}`);
        return !sources || sources.has(edge.source)
          || ![...sources].some(source => this.symbols.get(source)?.metadata?.functionValue === true);
      });
      const pairs = new Set(file.edges.map(edge => `${edge.source}\n${edge.target}`));
      for (const edge of found) {
        const pair = `${edge.source}\n${edge.target}`;
        if (pairs.has(pair)) continue;
        pairs.add(pair);
        file.edges.push(edge);
        added++;
      }
    }
    const possible = this.markPossible();
    // Only needed here. The parse cache keeps its own copy.
    for (const file of this.files) delete file.usage;
    return { added, possible };
  }

  /** Names at the top level of page scripts, which other scripts can use without an import. */
  private scriptNames(): Map<string, string[]> {
    const names = new Map<string, string[]>();
    for (const file of this.files) {
      if (!file.usage?.script) continue;
      for (const symbol of file.symbols) {
        if (!symbol.scope && !symbol.id.slice(file.filePath.length + 2).includes('.')) names.set(symbol.name, [...names.get(symbol.name) ?? [], symbol.id]);
      }
    }
    return names;
  }

  private addPossible(key: string, source: string, line: number): void {
    const list = this.possible.get(key);
    if (list) list.push({ source, line }); else this.possible.set(key, [{ source, line }]);
  }

  private markPossible(): number {
    let count = 0;
    for (const file of this.files) {
      if (!file.usage) continue;
      for (const symbol of file.symbols) {
        const byName = symbol.kind === 'method' || symbol.kind === 'property' ? this.possible.get(symbol.name) ?? [] : [];
        const uses = [...byName, ...this.possible.get(symbol.id) ?? []].filter(use => use.source !== symbol.id);
        if (!uses.length) continue;
        symbol.metadata = { ...symbol.metadata, possibleUses: uses.length, possibleUseSites: uses.slice(0, MAX_POSSIBLE_USES) };
        count++;
      }
    }
    return count;
  }

  /** Which declarations extend, implement or are written for another. */
  private indexDerived(): void {
    for (const [file, usage] of this.usage) {
      for (const declaration of usage.declarations) {
        const place = { file, declaration };
        // `{ ...other }` copies from another object. It is not written for that object's type.
        for (const base of this.bases(place, declaration.kind !== 'object')) {
          const list = this.derived.get(base.declaration);
          if (list) list.push(place); else this.derived.set(base.declaration, [place]);
        }
        if (declaration.kind === 'class' && declaration.bases?.length && !this.bases(place).some(base => base.declaration.kind === 'class')
          && !(declaration.bases[0][0] === 'global' && GLOBAL_CLASSES.has(declaration.bases[0][1]))) {
          // The base class comes from outside the project and may call any method it knows of.
          for (const member of Object.values(declaration.members)) {
            if (member.symbol && declaration.symbol) this.addPossible(member.symbol, declaration.symbol, this.symbols.get(declaration.symbol)?.startLine ?? 1);
          }
        }
      }
    }
  }

  private bases(place: Place, withCopied = true): Place[] {
    const { declaration, file } = place;
    const bases = (withCopied ? declaration.bases ?? [] : []).flatMap(expr => this.value(file, expr)).flatMap(value => value.kind === 'static' || value.kind === 'instance' ? [value.of] : []);
    const contracts = (declaration.contracts ?? []).flatMap(type => this.type(file, type)).flatMap(value => value.kind === 'instance' ? [value.of] : []);
    return [...bases, ...contracts].filter(base => base.declaration !== declaration);
  }

  // ── Which symbols a use refers to ────────────────────────

  /** The symbols a use refers to, or undefined when it cannot be followed. */
  private targets(file: string, expr: Expr): Set<string> | undefined {
    // `const { get } = api; api.get = get;` leads back to itself.
    return this.once(expr, () => this.findTargets(file, expr), () => new Set());
  }

  private once<T>(key: unknown, follow: () => T, again: () => T): T {
    if (this.activeTargets.has(key)) return again();
    this.activeTargets.add(key);
    try {
      return follow();
    } finally {
      this.activeTargets.delete(key);
    }
  }

  private findTargets(file: string, expr: Expr): Set<string> | undefined {
    const usage = this.usage.get(file)!;
    if (expr[0] === 'local') {
      const binding = usage.bindings[expr[1]];
      // `var f = require('./x').f` and `const { f } = require('./x')` are other names for what the file exports.
      // Taking a member out of anything else is a use where that happens, so nothing is unknown here.
      const value = binding.value;
      const follows = value && (value[0] === 'import' || value[0] === 'module' || (value[0] === 'member' && (!binding.symbol || this.isModule(usage, value[1]))));
      const result = new Set(follows ? this.targets(file, value) : []);
      if (binding.symbol) result.add(binding.symbol);
      return result;
    }
    if (expr[0] === 'module') return new Set(this.moduleSymbols(expr[1]));
    if (expr[0] === 'import') return this.exportTargets(expr[1], expr[2]);
    if (expr[0] !== 'member') return new Set();
    const objects = this.value(file, expr[1]);
    // A comment can call something a text that is not, so in JavaScript only a text itself proves it.
    const isUnproven = /\.[cm]?jsx?$/.test(file) && objects.every(object => object.kind === 'basic');
    if (!objects.length || isUnproven) return this.isOutside(file, expr[1]) ? new Set() : undefined;
    const result = new Set<string>();
    let unsure = false;
    for (const object of objects) {
      if (object.kind === 'module') {
        for (const id of this.exportTargets(object.file, expr[2])) result.add(id);
        continue;
      }
      if (object.kind !== 'instance' && object.kind !== 'static') {
        if (!BUILT_IN[object.kind].has(expr[2])) unsure = true;
        continue;
      }
      const isStatic = object.kind === 'static';
      const members = this.members(object.of, expr[2], isStatic);
      // Code elsewhere may add a member that is not written on the object itself.
      if (!members.length && !(object.of.declaration.kind === 'function' && BUILT_IN.signature.has(expr[2]))) unsure = true;
      // `item.ready = true` on an unknown item says nothing about what declares `ready`.
      if (object.of.declaration.partial && members.every(({ member }) => !member.symbol)) unsure = true;
      for (const { place, member } of members) {
        const { symbol } = member;
        if (symbol) result.add(symbol);
        // A field without a value gets it from elsewhere, so what it was declared for may be used.
        if (symbol && !member.value && place.declaration.kind === 'class') {
          for (const base of this.bases(place)) for (const item of this.members(base, expr[2], isStatic)) if (item.member.symbol) result.add(item.member.symbol);
        } else if (symbol) continue;
        else if (member.value?.[0] === 'local' || member.value?.[0] === 'import') {
          for (const id of this.targets(place.file, member.value) ?? []) result.add(id);
        }
      }
      if (!isStatic || object.of.declaration.kind === 'object') this.addDerived(object.of, expr[2], result);
    }
    return !result.size && unsure ? undefined : result;
  }

  /** Adds the members that implement or override this one. */
  private addDerived(place: Place, name: string, result: Set<string>, seen = new Set<Declaration>()): void {
    if (seen.has(place.declaration)) return;
    seen.add(place.declaration);
    for (const child of this.derived.get(place.declaration) ?? []) {
      const symbol = child.declaration.members[name]?.symbol;
      if (symbol && Object.hasOwn(child.declaration.members, name)) result.add(symbol);
      this.addDerived(child, name, result, seen);
    }
  }

  private addMembers(place: Place, result: Set<string>, seen = new Set<Declaration>()): void {
    if (seen.has(place.declaration)) return;
    seen.add(place.declaration);
    for (const table of [place.declaration.members, place.declaration.statics ?? {}]) {
      for (const [name, member] of Object.entries(table)) if (member.symbol && name !== 'constructor') result.add(member.symbol);
    }
    for (const next of [...this.bases(place), ...this.derived.get(place.declaration) ?? []]) this.addMembers(next, result, seen);
  }

  /** Whether a value is known to come from outside the project, so its members are not ours. */
  private isOutside(file: string, expr: Expr, seen = new Set<Expr>()): boolean {
    if (seen.has(expr)) return false;
    seen.add(expr);
    switch (expr[0]) {
      case 'external': case 'basic': return true;
      case 'global': return !this.usage.get(file)?.script || !this.scriptHas(expr[1]);
      case 'local': {
        const binding = this.usage.get(file)!.bindings[expr[1]];
        return !!binding.value && !binding.type && this.isOutside(file, binding.value, seen);
      }
      case 'array': return true;
      default: return false;
    }
  }

  private isModule(usage: FileUsage, expr: Expr): boolean {
    return expr[0] === 'module' || (expr[0] === 'local' && usage.bindings[expr[1]].value?.[0] === 'module');
  }

  private scriptHas(name: string): boolean {
    this.scriptIndex ??= this.scriptNames();
    return this.scriptIndex.has(name);
  }
  private scriptIndex?: Map<string, string[]>;

  // ── Exports ──────────────────────────────────────────────

  private exportOf(file: string, name: string, seen = new Set<string>()): Array<{ file: string; expr: Expr }> {
    const key = `${file}\n${name}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const usage = this.usage.get(file);
    if (!usage) return [];
    if (Object.hasOwn(usage.exports, name)) {
      const expr = usage.exports[name];
      const final = expr[0] === 'local' && usage.bindings[expr[1]]?.value?.[0] === 'import' && !usage.bindings[expr[1]].symbol
        ? usage.bindings[expr[1]].value as Expr : expr;
      return final[0] === 'import' ? this.exportOf(final[1], final[2], seen) : [{ file, expr: final }];
    }
    if (name === 'default' && usage.exported) return [{ file, expr: usage.exported }];
    if (name === 'default') return [];
    const found = usage.wildcards.map(target => this.exportOf(target, name, seen)).filter(list => list.length);
    // Two wildcards with the same name are ambiguous, unless both lead to one declaration.
    const unique = new Map(found.flat().map(item => [`${item.file}\n${JSON.stringify(item.expr)}`, item]));
    return unique.size === 1 ? [...unique.values()] : [];
  }

  private exportTargets(file: string, name: string): Set<string> {
    return this.once(`${file}\n${name}`, () => this.findExportTargets(file, name), () => new Set());
  }

  private findExportTargets(file: string, name: string): Set<string> {
    const result = new Set<string>();
    const found = this.exportOf(file, name);
    for (const item of found) for (const id of this.ownSymbols(item.file, item.expr)) result.add(id);
    const exported = this.usage.get(file)?.exported;
    if (!found.length && exported) for (const id of this.targets(file, ['member', exported, name]) ?? []) result.add(id);
    return result;
  }

  /** What `require` gives when a file sets `module.exports` to one thing. */
  private moduleSymbols(file: string, seen = new Set<string>()): string[] {
    const exported = this.usage.get(file)?.exported;
    if (!exported || seen.has(file)) return [];
    seen.add(file);
    return exported[0] === 'module' ? this.moduleSymbols(exported[1], seen) : this.ownSymbols(file, exported);
  }

  /** The symbols an exported expression names or declares. */
  private ownSymbols(file: string, expr: Expr): string[] {
    if (expr[0] === 'declaration') {
      const symbol = this.usage.get(file)!.declarations[expr[1]].symbol;
      return symbol ? [symbol] : [];
    }
    if (expr[0] === 'any') return expr[1].flatMap(item => this.ownSymbols(file, item));
    if (expr[0] === 'local' || expr[0] === 'import' || expr[0] === 'member') return [...this.targets(file, expr) ?? []];
    return [];
  }

  // ── Values ───────────────────────────────────────────────

  /**
   * Follows something once. Code can lead back to itself: functions that call each other, or a
   * name set from its own member. Then the whole circle is followed again with what the last
   * round found, until a round finds nothing new, and only then are its answers kept.
   */
  private guarded(cache: WeakMap<object, Value[]>, key: object, compute: () => Value[]): Value[] {
    const known = cache.get(key);
    if (known) return known;
    const open = this.active.get(key);
    if (open !== undefined) {
      this.circle = Math.min(this.circle, open);
      return this.rounds.get(key) ?? [];
    }
    const waiting = this.waiting.get(key);
    if (waiting) {
      this.circle = Math.min(this.circle, waiting.circle);
      return waiting.result;
    }
    const depth = this.active.size;
    if (depth >= MAX_DEPTH) return [];
    const outer = this.circle;
    const outerChanged = this.changed;
    const firstWaiting = this.waiting.size;
    this.active.set(key, depth);
    try {
      for (let round = 1; ; round++) {
        this.circle = Infinity;
        this.changed = false;
        const result = unique(compute());
        const isMember = this.circle < Infinity;
        if (isMember) {
          if (!sameValues(this.rounds.get(key) ?? [], result)) this.changed = true;
          this.rounds.set(key, result);
        }
        if (this.circle < depth) {
          this.waiting.set(key, { result, circle: this.circle, cache });
          this.changed ||= outerChanged;
          this.circle = Math.min(outer, this.circle);
          return result;
        }
        const isDone = !this.changed || round === MAX_ROUNDS;
        for (const [member, answer] of isMember ? [...this.waiting].slice(firstWaiting) : []) {
          this.waiting.delete(member);
          if (!isDone) continue;
          answer.cache.set(member, answer.result);
          this.rounds.delete(member);
        }
        if (!isDone) continue;
        cache.set(key, result);
        this.rounds.delete(key);
        this.changed = outerChanged;
        this.circle = outer;
        return result;
      }
    } finally {
      this.active.delete(key);
    }
  }

  /** A value whose items are followed only when asked for. One source gives one value. */
  private later(key: object, kind: 'list' | 'map' | 'promise', items: () => Value[]): Value {
    return this.same(key, { kind, items });
  }

  private same(key: object, value: Value): Value {
    const known = this.lazy.get(key);
    if (known) return known;
    this.lazy.set(key, value);
    return value;
  }

  private value(file: string, expr: Expr): Value[] {
    return this.guarded(this.values, expr, () => this.computeValue(file, expr));
  }

  private place(file: string, index: number): Place {
    return { file, declaration: this.usage.get(file)!.declarations[index] };
  }

  private computeValue(file: string, expr: Expr): Value[] {
    const usage = this.usage.get(file)!;
    switch (expr[0]) {
      case 'local': {
        const binding = usage.bindings[expr[1]];
        const typed = binding.type ? this.type(file, binding.type) : [];
        if (typed.length) return typed;
        return binding.value ? this.value(file, binding.value) : [];
      }
      case 'import': {
        const found = this.exportOf(expr[1], expr[2]);
        if (found.length) return found.flatMap(item => this.value(item.file, item.expr));
        const exported = this.usage.get(expr[1])?.exported;
        if (exported) return this.memberValue(this.value(expr[1], exported), expr[2]);
        // `import x from './x.cjs'` gives everything a CommonJS file sets on `exports`.
        return expr[2] === 'default' ? [{ kind: 'module', file: expr[1] }] : [];
      }
      case 'module': {
        const exported = this.usage.get(expr[1])?.exported;
        return [{ kind: 'module', file: expr[1] }, ...(exported ? this.value(expr[1], exported) : [])];
      }
      case 'member': return this.memberValue(this.value(file, expr[1]), expr[2]);
      case 'call': return this.callValue(file, expr, expr[1], expr[2]);
      case 'new': return this.value(file, expr[1]).flatMap(value => value.kind === 'static' && value.of.declaration.kind !== 'object'
        ? [{ kind: 'instance' as const, of: value.of }] : []);
      case 'await': return this.value(file, expr[1]).flatMap(value => value.kind === 'promise' ? value.items() : [value]);
      case 'element': return this.value(file, expr[1]).flatMap(value => this.items(value));
      case 'array': return [this.later(expr, 'list', () => expr[1].flatMap(item => this.value(file, item)))];
      case 'this': {
        const place = this.place(file, expr[1]);
        return [{ kind: place.declaration.kind === 'object' ? 'static' : 'instance', of: place }];
      }
      case 'super': return this.bases(this.place(file, expr[1])).filter(base => base.declaration.kind === 'class').flatMap(of =>
        [{ kind: 'instance' as const, of }, { kind: 'static' as const, of }]);
      case 'declaration': return [{ kind: 'static', of: this.place(file, expr[1]) }];
      case 'typed': return this.type(file, expr[1]);
      case 'parameter': return this.parameterValue(file, expr[1], expr[2]);
      case 'any': return expr[1].flatMap(item => this.value(file, item));
      case 'basic': return [{ kind: 'basic' }];
      default: return [];
    }
  }

  private items(value: Value): Value[] {
    if (value.kind === 'list' || value.kind === 'map') return value.items();
    if (value.kind !== 'instance' && value.kind !== 'static') return [];
    const members = value.of.declaration.members;
    if (Object.hasOwn(members, '[]')) return this.valueOfMember(value.of, members['[]']);
    // `handlers[name]` can be any of the values of a fixed object.
    return value.of.declaration.kind === 'object'
      ? Object.values(members).flatMap(member => this.valueOfMember(value.of, member)) : [];
  }

  private members(place: Place, name: string, isStatic: boolean, seen = new Set<Declaration>()): Array<{ place: Place; member: Member }> {
    const { declaration } = place;
    if (seen.has(declaration)) return [];
    seen.add(declaration);
    const table = isStatic && declaration.kind !== 'object' && declaration.kind !== 'enum' ? declaration.statics ?? {} : declaration.members;
    if (Object.hasOwn(table, name)) {
      const own = { place, member: table[name] };
      // `this.x = 1` in a class that inherits x sets the inherited one.
      return own.member.symbol || declaration.kind !== 'class' ? [own]
        : [...this.bases(place).flatMap(base => this.members(base, name, isStatic, seen)), own];
    }
    if (declaration.kind === 'alias' && declaration.alias) {
      return this.type(place.file, declaration.alias).flatMap(value => value.kind === 'instance' ? this.members(value.of, name, false, seen) : []);
    }
    const inherited = (declaration.kind === 'object' ? (declaration.bases ?? []).flatMap(expr => this.value(place.file, expr))
      .flatMap(value => value.kind === 'static' || value.kind === 'instance' ? [value.of] : []) : this.bases(place));
    return inherited.flatMap(base => this.members(base, name, isStatic && base.declaration.kind !== 'interface', seen));
  }

  private valueOfMember(place: Place, member: Member): Value[] {
    const typed = member.type ? this.type(place.file, member.type) : [];
    const values = typed.length ? typed : member.value ? this.value(place.file, member.value) : [];
    return member.getter ? values.flatMap(value => value.kind === 'static' ? this.results(value.of) : []) : values;
  }

  private memberValue(objects: Value[], name: string): Value[] {
    return objects.flatMap((object): Value[] => {
      if (object.kind === 'module') return this.exportOf(object.file, name).flatMap(item => this.value(item.file, item.expr));
      if (object.kind === 'instance' || object.kind === 'static') {
        if (name === 'prototype' && object.kind === 'static') return [{ kind: 'instance', of: object.of }];
        const own = this.members(object.of, name, object.kind === 'static').flatMap(({ place, member }) => this.valueOfMember(place, member));
        if (own.length || !Object.hasOwn(object.of.declaration.members, '[]')) return own;
        return this.items(object);
      }
      if (name === 'length' || name === 'size') return [{ kind: 'basic' }];
      return [];
    });
  }

  private results(place: Place): Value[] {
    const { declaration, file } = place;
    const declared = declaration.returns ? this.type(file, declaration.returns) : [];
    if (declared.length) return declared;
    const values = () => (declaration.results ?? []).flatMap(expr => this.value(file, expr));
    if (declaration.async) return [this.later(declaration, 'promise', () => this.guarded(this.settled, declaration,
      () => values().flatMap(value => value.kind === 'promise' ? value.items() : [value])))];
    return declaration.generator ? [] : values();
  }

  private callbackResults(file: string, callback: Expr): Value[] {
    return this.value(file, callback).flatMap(value => value.kind === 'static' && value.of.declaration.kind === 'function' ? this.results(value.of) : []);
  }

  private callValue(file: string, call: Expr, callee: Expr, callback?: Expr): Value[] {
    if (callee[0] === 'member') {
      const method = callee[2];
      const objects = this.value(file, callee[1]);
      const builtin = objects.flatMap((object): Value[] => {
        if (object.kind === 'list') {
          if (SAME_LIST.has(method)) return [object];
          if (ONE_ITEM.has(method)) return object.items();
          if (callback && (method === 'map' || method === 'flatMap')) {
            return [this.later(call, 'list', () => this.callbackResults(file, callback)
              .flatMap(value => method === 'flatMap' && value.kind === 'list' ? value.items() : [value]))];
          }
        } else if (object.kind === 'map') {
          if (method === 'get') return object.items();
          if (method === 'values') return [this.later(object, 'list', object.items)];
        } else if (object.kind === 'promise') {
          if (method === 'catch' || method === 'finally') return [object];
          if (callback && method === 'then') {
            return [this.later(call, 'promise', () => this.guarded(this.settled, call, () => this.callbackResults(file, callback)
              .flatMap(value => value.kind === 'promise' ? value.items() : [value])))];
          }
        } else if (object.kind === 'basic') return [object];
        return [];
      });
      // `let item = this; item = item.parent` can be null too, which says nothing about the rest.
      const isOnlyBasic = builtin.every(value => value.kind === 'basic') && objects.some(object => object.kind !== 'basic');
      if (builtin.length && !isOnlyBasic) return builtin;
      if (callee[1][0] === 'global' && callee[1][1] === 'Object' && method === 'values') return [];
    }
    return this.value(file, callee).flatMap((value): Value[] => {
      if (value.kind === 'static') return value.of.declaration.kind === 'function' ? this.results(value.of) : [];
      if (value.kind === 'signature') return value.returns ? this.type(value.file, value.returns) : [];
      if (value.kind === 'instance' && value.of.declaration.returns) return this.type(value.of.file, value.of.declaration.returns);
      return [];
    });
  }

  // ── Types ────────────────────────────────────────────────

  private type(file: string, type: Type): Value[] {
    return this.guarded(this.types, type, () => this.computeType(file, type));
  }

  private computeType(file: string, type: Type): Value[] {
    switch (type[0]) {
      case 'basic': return [{ kind: 'basic' }];
      case 'array': return [this.later(type, 'list', () => this.type(file, type[1]))];
      case 'union': {
        const values = type[1].flatMap(item => this.type(file, item));
        const members = values.filter(value => value.kind !== 'basic');
        return members.length ? members : values;
      }
      case 'shape': return [{ kind: 'instance', of: this.place(file, type[1]) }];
      case 'function': return [this.same(type, { kind: 'signature', file, returns: type[1], parameters: type[2] })];
      case 'valueOf': return this.value(file, type[1]);
      case 'field': {
        const objects = this.type(file, type[1]);
        return type[2] === '[]' ? objects.flatMap(value => this.items(value)) : this.memberValue(objects, type[2]);
      }
      case 'argument': return this.argumentTypes(file, type[1], type[2]);
      case 'name': return this.namedType(file, type, type[1], type[2]);
      default: return [];
    }
  }

  private namedType(file: string, type: Type, name: Expr, parameters: Type[]): Value[] {
    if (name[0] === 'global') {
      const text = name[1];
      if (LIST_TYPES.has(text)) return [this.later(type, 'list', () => parameters[0] ? this.type(file, parameters[0]) : [])];
      if (MAP_TYPES.has(text)) return [this.later(type, 'map', () => parameters[1] ? this.type(file, parameters[1]) : [])];
      if (text === 'Promise' || text === 'PromiseLike') return [this.later(type, 'promise', () => parameters[0] ? this.type(file, parameters[0]) : [])];
      if (SAME_TYPES.has(text) && parameters[0]) {
        const values = this.type(file, parameters[0]);
        return text === 'Awaited' ? values.flatMap(value => value.kind === 'promise' ? value.items() : [value]) : values;
      }
      if (text === 'ReturnType' && parameters[0]) {
        return this.type(file, parameters[0]).flatMap((value): Value[] => value.kind === 'static' ? this.results(value.of)
          : value.kind === 'signature' && value.returns ? this.type(value.file, value.returns) : []);
      }
      if (text === 'InstanceType' && parameters[0]) {
        return this.type(file, parameters[0]).flatMap((value): Value[] => value.kind === 'static' ? [{ kind: 'instance', of: value.of }] : []);
      }
      return [];
    }
    return this.typeDeclarations(file, name).flatMap((place): Value[] => {
      const { declaration } = place;
      if (declaration.kind === 'alias') return declaration.alias ? this.type(place.file, declaration.alias) : [];
      if (declaration.kind === 'enum') return [{ kind: 'basic' }];
      return [{ kind: 'instance', of: place }];
    });
  }

  private typeDeclarations(file: string, name: Expr): Place[] {
    if (name[0] === 'local') {
      const { typeOf } = this.usage.get(file)!.bindings[name[1]];
      if (typeof typeOf === 'number') return [this.place(file, typeOf)];
      if (typeOf) return this.typeDeclarations(file, typeOf);
      // `const { Option } = require('./option')` names a class too.
      return this.value(file, name).flatMap(value => value.kind === 'static' && value.of.declaration.kind !== 'object' ? [value.of] : []);
    }
    if (name[0] === 'import') return this.exportOf(name[1], name[2]).flatMap(item => this.typeDeclarations(item.file, item.expr));
    if (name[0] === 'declaration') return [this.place(file, name[1])];
    if (name[0] === 'member') {
      const root = name[1][0] === 'local' ? this.usage.get(file)!.bindings[name[1][1]].value ?? name[1] : name[1];
      if (root[0] === 'module') return this.exportOf(root[1], name[2]).flatMap(item => this.typeDeclarations(item.file, item.expr));
      return this.value(file, name[1]).flatMap(value => value.kind === 'static' && Object.hasOwn(value.of.declaration.statics ?? {}, name[2])
        ? this.typeDeclarations(value.of.file, value.of.declaration.statics![name[2]].value ?? ['unknown']) : []);
    }
    return [];
  }

  /** The types a function or class expects as its nth argument. */
  private argumentTypes(file: string, callee: Expr, index: number): Value[] {
    return this.value(file, callee).flatMap((value): Value[] => {
      const parameters = value.kind === 'signature' ? { file: value.file, list: value.parameters }
        : value.kind === 'static' ? { file: value.of.file, list: this.parameters(value.of) }
        : value.kind === 'instance' ? { file: value.of.file, list: value.of.declaration.parameters ?? [] } : undefined;
      return parameters?.list[index] ? this.type(parameters.file, parameters.list[index]) : [];
    });
  }

  private parameters(place: Place): Type[] {
    if (place.declaration.kind !== 'class') return place.declaration.parameters ?? [];
    const own = new Map(Object.entries(place.declaration.members)).get('constructor');
    if (own?.value?.[0] !== 'declaration') return [];
    return this.usage.get(place.file)!.declarations[own.value[1]].parameters ?? [];
  }

  private parameterValue(file: string, expected: Type, position: number): Value[] {
    if (expected[0] === 'argument' && expected[1][0] === 'member') {
      const [, callee, argument] = expected;
      const method = callee[2];
      const items = this.value(file, callee[1]).flatMap((object): Value[] => {
        if (object.kind === 'promise') return method === 'then' && argument === 0 && position === 0 ? object.items() : [];
        if (object.kind !== 'list' && object.kind !== 'map') return [];
        if (argument !== 0) return [];
        if (EACH.has(method)) return position === 0 ? object.items() : [];
        if (method === 'sort' || method === 'toSorted') return object.items();
        return method === 'reduce' && position === 1 ? object.items() : [];
      });
      if (items.length) return items;
    }
    return this.type(file, expected).flatMap((value): Value[] => {
      const list = value.kind === 'signature' ? { file: value.file, types: value.parameters }
        : value.kind === 'static' ? { file: value.of.file, types: value.of.declaration.parameters ?? [] }
        : value.kind === 'instance' ? { file: value.of.file, types: value.of.declaration.parameters ?? [] } : undefined;
      return list?.types[position] ? this.type(list.file, list.types[position]) : [];
    });
  }
}

function unique(values: Value[]): Value[] {
  if (values.length < 2) return values;
  const seen = new Set<unknown>();
  return values.filter(value => {
    const own = identity(value);
    if (seen.has(own)) return false;
    seen.add(own);
    return true;
  });
}

function identity(value: Value): unknown {
  switch (value.kind) {
    case 'instance': return value.of.declaration;
    case 'static': return `static${id(value.of.declaration)}`;
    case 'module': return value.file;
    case 'basic': return 'basic';
    default: return value;
  }
}

function sameValues(a: Value[], b: Value[]): boolean {
  if (a.length !== b.length) return false;
  const known = new Set(a.map(identity));
  return b.every(value => known.has(identity(value)));
}

const ids = new WeakMap<object, number>();
let nextId = 0;
function id(value: unknown): number {
  const known = ids.get(value as object);
  if (known !== undefined) return known;
  ids.set(value as object, ++nextId);
  return nextId;
}
