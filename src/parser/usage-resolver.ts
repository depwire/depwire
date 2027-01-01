import type { ParsedFile, SymbolEdge, SymbolNode } from './types.js';
import { outsideType } from './python-usage.js';
import type { Declaration, Expr, FileUsage, Member, Type } from './usage-model.js';

/** A declaration in a file. */
interface Place { file: string; declaration: Declaration }
type Value =
  /** Exact: made or named right here in Python, so it is this class and none that extends it. */
  | { kind: 'instance'; of: Place; exact?: boolean }
  | { kind: 'static'; of: Place; exact?: boolean }        // the class, function, object or module itself
  | { kind: 'module'; file: string }
  | { kind: 'list'; items: () => Value[]; at?: (index: number) => Value[] }
  | { kind: 'map'; items: () => Value[]; keys?: () => Value[] }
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
/** The same for Python, where a class and a function are values with names of their own too. */
const PYTHON_BUILT_IN = {
  list: names(`
    add append clear close copy count difference difference_update discard extend extendleft index insert intersection
    intersection_update isdisjoint issubset issuperset maxlen pop popleft remove reverse rotate send sort
    symmetric_difference symmetric_difference_update throw union update gi_frame gi_running aclose asend athrow`),
  map: names(`
    clear copy fromkeys get items keys move_to_end pop popitem setdefault update default_factory maps new_child parents`),
  promise: names(`
    add_done_callback cancel cancelled close done exception get_name result send set_exception set_result throw`),
  signature: names(`
    cache_clear cache_info cache_parameters`),
  basic: names(`
    as_integer_ratio bit_count bit_length capitalize casefold center conjugate count decode denominator encode endswith
    expandtabs find format format_map from_bytes fromhex hex imag index is_integer isalnum isalpha isascii isdecimal isdigit
    isidentifier islower isnumeric isprintable isspace istitle isupper join ljust lower lstrip maketrans numerator partition
    real removeprefix removesuffix replace rfind rindex rjust rpartition rsplit rstrip split splitlines startswith strip
    swapcase title to_bytes translate upper zfill append extend insert pop remove reverse clear copy`),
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
      const hasCalls = file.edges.some(edge => edge.kind === 'calls');
      const exact = new Map<string, Set<string>>();
      const found: SymbolEdge[] = [];
      for (const [source, line, kind, expr] of usage.uses) {
        if (expr[0] === 'symbol') {
          this.addPossible(expr[1], source, line);
          continue;
        }
        if (expr[0] === 'global') {
          for (const symbol of scriptNames.get(expr[1]) ?? []) this.addPossible(symbol, source, line);
          continue;
        }
        if (expr[0] === 'element') {
          // `this[name]()` can be any member of this object, or of a class above or below it.
          const members = new Set<string>();
          for (const value of this.value(file.filePath, expr[1])) {
            if (value.kind === 'instance' || value.kind === 'static') for (const member of this.membersAround(value.of)) members.add(member);
          }
          for (const member of members) this.addPossible(member, source, line);
          continue;
        }
        this.fittingMembers.clear();
        const targets = this.targets(file.filePath, expr);
        for (const member of this.fittingMembers) if (!targets?.has(member)) this.addPossible(member, source, line);
        if (!targets) {
          if (expr[0] === 'member' || expr[0] === 'import') this.addPossible(this.inLanguage(usage, expr[2]), source, line);
          continue;
        }
        for (const target of targets) {
          const symbol = this.symbols.get(target);
          if (!symbol || symbol.kind === 'export') continue;
          if (hasCalls) {
            const key = `${target}\n${line}`;
            const sources = exact.get(key);
            if (sources) sources.add(source); else exact.set(key, new Set([source]));
          }
          if (source === target || kind === 'possible' || !(this.symbols.has(source) || source.endsWith('::__file__'))) continue;
          found.push(kind === 'decorates' ? { source: target, target: source, kind, filePath: file.filePath, line }
            : { source, target, kind, filePath: file.filePath, line });
        }
      }
      // A function on an object is now a symbol of its own, so a call inside it no longer
      // belongs to the function around the object.
      if (hasCalls) file.edges = file.edges.filter(edge => {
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

  /** Possible uses are kept by name, and a name in Python says nothing about the same name in JavaScript. */
  private inLanguage(usage: FileUsage, name: string): string {
    return usage.language ? `${usage.language} ${name}` : name;
  }

  private markPossible(): number {
    let count = 0;
    for (const file of this.files) {
      if (!file.usage) continue;
      for (const symbol of file.symbols) {
        // In Python a function of a module is reached as `x.name` too, and x can be anything.
        const isMember = symbol.kind === 'method' || symbol.kind === 'property' || (file.usage.language === 'python' && ['function', 'class'].includes(symbol.kind));
        const byName = isMember ? this.possible.get(this.inLanguage(file.usage, symbol.name)) ?? [] : [];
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
        if (declaration.shared) {
          if (this.hasOutsideBase(place)) this.addOutsideCalls(declaration);
          continue;
        }
        if (declaration.kind === 'class' && declaration.bases?.length && !this.bases(place).some(base => base.declaration.kind === 'class')
          && !(declaration.bases[0][0] === 'global' && GLOBAL_CLASSES.has(declaration.bases[0][1]))) {
          // The base class comes from outside the project and may call any method it knows of.
          this.addOutsideCalls(declaration);
        }
      }
    }
  }

  private addOutsideCalls(declaration: Declaration): void {
    for (const member of Object.values(declaration.members)) {
      if (member.symbol && declaration.symbol) this.addPossible(member.symbol, declaration.symbol, this.symbols.get(declaration.symbol)?.startLine ?? 1);
    }
  }

  /** Whether a Python class has a base that is not known, however far up. */
  private hasOutsideBase({ file, declaration }: Place, seen = new Set<Declaration>()): boolean {
    if (seen.has(declaration)) return false;
    seen.add(declaration);
    return (declaration.bases ?? []).some(expr => {
      if (expr[0] === 'basic') return false;
      const bases = this.value(file, expr).flatMap(value => value.kind === 'static' ? [value.of] : []);
      return !bases.length || bases.some(base => this.hasOutsideBase(base, seen));
    });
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
      if (usage.language) {
        // `try: from a import f` and `except ImportError: from b import f` give two.
        const values = (value?.[0] === 'any' ? value[1] : value ? [value] : []).filter(item => item[0] === 'import' || item[0] === 'module');
        const found = values.map(item => this.targets(file, item));
        const result = new Set(found.flatMap(item => [...item ?? []]));
        if (binding.symbol) result.add(binding.symbol);
        return result;
      }
      const follows = value && (value[0] === 'import' || value[0] === 'module' || (value[0] === 'member' && (!binding.symbol || this.isModule(usage, value[1]))));
      const result = new Set(follows ? this.targets(file, value) : []);
      if (binding.symbol) result.add(binding.symbol);
      return result;
    }
    if (expr[0] === 'module') return new Set(this.moduleSymbols(expr[1]));
    if (expr[0] === 'import') {
      const found = this.exportTargets(expr[1], expr[2]);
      // A Python module can be given names while it runs.
      return usage.language && !found.size && !this.exportOf(expr[1], expr[2]).length ? undefined : found;
    }
    if (expr[0] !== 'member') return new Set();
    const objects = this.value(file, expr[1]);
    // A comment can call something a text that is not, so in JavaScript only a text itself proves it.
    const isUnproven = /\.[cm]?jsx?$/.test(file) && objects.every(object => object.kind === 'basic');
    if (!objects.length || isUnproven) return this.isOutside(file, expr[1]) ? new Set() : undefined;
    const result = new Set<string>();
    let unsure = false;
    for (const object of objects) {
      if (object.kind === 'module') {
        const exported = this.exportTargets(object.file, expr[2]);
        for (const id of exported) result.add(id);
        if (usage.language && !exported.size && !this.exportOf(object.file, expr[2]).length) unsure = true;
        continue;
      }
      const builtIn = usage.language === 'python' ? PYTHON_BUILT_IN : BUILT_IN;
      if (object.kind !== 'instance' && object.kind !== 'static') {
        if (!builtIn[object.kind].has(expr[2]) && !(usage.language && /^__\w+__$/.test(expr[2]))) unsure = true;
        continue;
      }
      const isStatic = object.kind === 'static';
      const members = this.members(object.of, expr[2], isStatic);
      // Code elsewhere may add a member that is not written on the object itself.
      if (!members.length && !(object.of.declaration.kind === 'function' && builtIn.signature.has(expr[2]))) unsure = true;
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
      if (expr[1][0] !== 'super' && !object.exact && (!isStatic || object.of.declaration.kind === 'object')) this.addDerived(object.of, expr[2], result);
      if ((object.of.declaration.isProtocol || (!usage.language && object.of.declaration.kind === 'interface')) && expr[1][0] !== 'super') this.addFitting(object.of, expr[2]);
    }
    return !result.size && unsure ? undefined : result;
  }

  /** Adds the members that implement or override this one. */
  private addDerived(place: Place, name: string, result: Set<string>): void {
    if (!this.derived.has(place.declaration)) return;
    let byName = this.derivedMembers.get(place.declaration);
    if (!byName) this.derivedMembers.set(place.declaration, byName = new Map());
    let found = byName.get(name);
    if (!found) byName.set(name, found = this.findDerived(place, name));
    for (const symbol of found) result.add(symbol);
  }
  private readonly derivedMembers = new Map<Declaration, Map<string, Set<string>>>();

  private findDerived(place: Place, name: string, result = new Set<string>(), seen = new Set<Declaration>()): Set<string> {
    if (seen.has(place.declaration)) return result;
    seen.add(place.declaration);
    for (const child of this.derived.get(place.declaration) ?? []) {
      const symbol = child.declaration.members[name]?.symbol;
      if (symbol && Object.hasOwn(child.declaration.members, name)) result.add(symbol);
      this.findDerived(child, name, result, seen);
    }
    return result;
  }

  /**
   * A class fits a Python `Protocol` or a TypeScript interface when it has all of its members,
   * without naming it. Whether such a class ever gets there is not known, so its member is a
   * possible use and not a link.
   */
  private addFitting(place: Place, name: string): void {
    for (const fitting of this.fitting(place)) {
      const member = this.members(fitting, name, false).at(-1)?.member;
      if (member?.symbol) this.fittingMembers.add(member.symbol);
    }
  }
  /** The members of fitting classes that the use being followed may lead to. */
  private readonly fittingMembers = new Set<string>();

  private fitting(wantedBy: Place): Place[] {
    const known = this.fittingClasses.get(wantedBy.declaration);
    if (known) return known;
    const isPython = wantedBy.declaration.isProtocol;
    const members = this.order(wantedBy).filter(({ declaration }) => isPython ? declaration.isProtocol : declaration.kind === 'interface').flatMap(({ declaration }) => Object.entries(declaration.members));
    const wanted = new Set(members.filter(([name, member]) => isPython ? !/^__\w+__$/.test(name) || name === '__call__' : !member.optional && !/^\[/.test(name)).map(([name]) => name));
    const byName = this.namesOfClasses(isPython ? 'python' : undefined);
    const lists = [...wanted].map(name => byName.get(name) ?? new Set<Place>()).sort((a, b) => a.size - b.size);
    const found = [...lists[0] ?? []].filter(place => lists.every(list => list.has(place)) && !this.order(place).some(item => item.declaration === wantedBy.declaration));
    this.fittingClasses.set(wantedBy.declaration, found);
    return found;
  }

  /** The classes and objects that have a member with each name, also from a class above them. */
  private namesOfClasses(language: FileUsage['language']): Map<string, Set<Place>> {
    const known = this.classesByName.get(language);
    if (known) return known;
    const result = new Map<string, Set<Place>>();
    this.classesByName.set(language, result);
    for (const [file, usage] of this.usage) {
      if (usage.language !== language) continue;
      for (const declaration of usage.declarations) {
        if (language ? !declaration.shared || declaration.isProtocol : declaration.kind !== 'class' && declaration.kind !== 'object') continue;
        const place = { file, declaration };
        for (const item of this.order(place)) for (const name of Object.keys(item.declaration.members)) {
          const list = result.get(name);
          if (list) list.add(place); else result.set(name, new Set([place]));
        }
      }
    }
    return result;
  }
  private readonly classesByName = new Map<FileUsage['language'], Map<string, Set<Place>>>();
  private readonly fittingClasses = new Map<Declaration, Place[]>();

  /** The members of a declaration, and of those above and below it. */
  private membersAround(place: Place): Set<string> {
    let found = this.aroundFound.get(place.declaration);
    if (!found) {
      this.aroundFound.set(place.declaration, found = new Set());
      this.addMembers(place, found);
    }
    return found;
  }
  private readonly aroundFound = new Map<Declaration, Set<string>>();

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

  private exportOf(file: string, name: string): Array<{ file: string; expr: Expr }> {
    let known = this.exportsFound.get(file);
    if (!known) this.exportsFound.set(file, known = new Map());
    let found = known.get(name);
    if (!found) known.set(name, found = this.findExport(file, name, new Set()));
    return found;
  }
  private readonly exportsFound = new Map<string, Map<string, Array<{ file: string; expr: Expr }>>>();

  private findExport(file: string, name: string, seen: Set<string>): Array<{ file: string; expr: Expr }> {
    const key = `${file}\n${name}`;
    // `from pkg import part` inside `pkg/__init__.py` means the file `part.py`.
    if (seen.has(key)) return this.submodule(file, name);
    seen.add(key);
    const usage = this.usage.get(file);
    if (!usage) return this.submodule(file, name);
    if (Object.hasOwn(usage.exports, name)) {
      const expr = usage.exports[name];
      const final = expr[0] === 'local' && usage.bindings[expr[1]]?.value?.[0] === 'import' && !usage.bindings[expr[1]].symbol
        ? usage.bindings[expr[1]].value as Expr : expr;
      return final[0] === 'import' ? this.findExport(final[1], final[2], seen) : [{ file, expr: final }];
    }
    if (name === 'default' && usage.exported) return [{ file, expr: usage.exported }];
    if (name === 'default') return [];
    if (usage.language === 'python') {
      // The last `import *` that has the name sets it.
      for (const target of [...usage.wildcards].reverse()) {
        const all = this.usage.get(target)?.all;
        if (all ? !all.includes(name) : name.startsWith('_')) continue;
        const given = this.findExport(target, name, seen);
        if (given.length) return given;
      }
      return this.submodule(file, name);
    }
    const found = usage.wildcards.map(target => this.findExport(target, name, seen)).filter(list => list.length);
    // Two wildcards with the same name are ambiguous, unless both lead to one declaration.
    const unique = new Map(found.flat().map(item => [`${item.file}\n${JSON.stringify(item.expr)}`, item]));
    return unique.size === 1 ? [...unique.values()] : [];
  }

  /** `name.py` or `name/` in a Python package, which is a folder with or without an `__init__.py`. */
  private submodule(file: string, name: string): Array<{ file: string; expr: Expr }> {
    if (!file.endsWith('__init__.py')) return [];
    const path = file.slice(0, -'__init__.py'.length) + name;
    if (!this.folders) {
      this.folders = new Set();
      for (const known of this.usage.keys()) {
        if (known.endsWith('.py')) for (let end = known.lastIndexOf('/'); end > 0; end = known.lastIndexOf('/', end - 1)) this.folders.add(known.slice(0, end));
      }
    }
    const target = this.folders.has(path) ? `${path}/__init__.py` : `${path}.py`;
    if (!this.folders.has(path) && !this.usage.has(target)) return [];
    const expr = this.submodules.get(target) ?? ['module', target] as Expr;
    this.submodules.set(target, expr);
    return [{ file, expr }];
  }
  private folders?: Set<string>;
  private readonly submodules = new Map<string, Expr>();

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
      case 'tuple': {
        const at = (index: number): Value[] => expr[1][index] ? this.value(file, expr[1][index]) : [];
        return [this.same(expr, { kind: 'list', items: () => expr[1].flatMap(item => this.value(file, item)), at })];
      }
      case 'dict': return [this.same(expr, { kind: 'map', items: () => expr[2].flatMap(item => this.value(file, item)), keys: () => expr[1].flatMap(item => this.value(file, item)) })];
      case 'each': return this.value(file, expr[1]).flatMap(value => this.each(value));
      case 'at': return this.value(file, expr[1]).flatMap((value): Value[] => {
        if (value.kind === 'list' && expr[2] !== null && value.at) return value.at(expr[2]);
        if (value.kind === 'instance') {
          const fields = this.fields(value.of);
          return fields ? fields.flatMap((name, index) => expr[2] === null || expr[2] === index ? this.memberValue([value], name) : [])
            : this.callMember(value, '__getitem__');
        }
        return value.kind === 'list' || value.kind === 'map' ? value.items() : [];
      });
      case 'assigned': {
        const values = this.value(file, expr[1]);
        return values.some(value => value.kind !== 'basic') ? values : this.value(file, expr[2]);
      }
      case 'except': {
        const classes = expr[2].flatMap(item => this.value(file, item)).flatMap(value => value.kind === 'static' ? [value.of.declaration] : []);
        return this.value(file, expr[1]).filter(value => value.kind !== 'instance' || !classes.some(item => this.isKindOf(value.of, item)));
      }
      case 'entered': return this.value(file, expr[1]).flatMap((value): Value[] => {
        // A function with @contextmanager gives what it yields.
        if (value.kind === 'list') return value.items();
        const entered = this.callMember(value, '__enter__');
        return entered.length ? entered : this.callMember(value, '__aenter__').flatMap(result => result.kind === 'promise' ? result.items() : [result]);
      });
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
      case 'declaration': {
        const of = this.place(file, expr[1]);
        return [{ kind: 'static', of, ...(of.declaration.shared ? { exact: true } : {}) }];
      }
      case 'default': return this.inexact(this.value(file, expr[1]));
      case 'typed': return this.type(file, expr[1]);
      case 'parameter': return this.parameterValue(file, expr[1], expr[2]);
      case 'any': return expr[1].flatMap(item => this.value(file, item));
      case 'basic': return [{ kind: 'basic' }];
      default: return [];
    }
  }

  /** What calling a method such as `__iter__` on a value gives. */
  private callMember(value: Value, name: string): Value[] {
    if (value.kind !== 'instance') return [];
    return this.members(value.of, name, false).flatMap(({ place, member }) => this.valueOfMember(place, member))
      .flatMap(method => method.kind === 'static' && method.of.declaration.kind === 'function' ? this.results(method.of) : []);
  }

  private fields(place: Place): string[] | undefined {
    return place.declaration.fields ?? this.bases(place).map(base => base.declaration.fields).find(Boolean);
  }

  private isKindOf(place: Place, other: Declaration, seen = new Set<Declaration>()): boolean {
    if (place.declaration === other) return true;
    if (seen.has(place.declaration)) return false;
    seen.add(place.declaration);
    return this.bases(place).some(base => this.isKindOf(base, other, seen));
  }

  /** What going through a value with Python's `for` gives. */
  private each(value: Value): Value[] {
    if (value.kind === 'list') return value.items();
    if (value.kind === 'map') return value.keys?.() ?? [];
    if (value.kind !== 'instance') return value.kind === 'static' && value.of.declaration.isEnum ? [{ kind: 'instance', of: value.of }] : [];
    for (const [name, next] of [['__iter__', '__next__'], ['__aiter__', '__anext__']]) {
      const items = this.callMember(value, name).flatMap(result => result.kind === 'instance'
        ? this.callMember(result, next) : this.each(result));
      if (items.length) return items.flatMap(item => item.kind === 'promise' ? item.items() : [item]);
    }
    return this.fields(value.of)?.flatMap(name => this.memberValue([value], name)) ?? this.callMember(value, '__getitem__');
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
    if (declaration.shared) {
      // Python looks in one class after the other, and the first that has the name gives it.
      const found: Array<{ place: Place; member: Member }> = [];
      for (const next of this.order(place)) {
        if (!Object.hasOwn(next.declaration.members, name)) continue;
        const member = next.declaration.members[name];
        found.unshift({ place: next, member });
        if (member.symbol || member.hides) break;
      }
      return found;
    }
    if (seen.has(declaration)) return [];
    seen.add(declaration);
    const table = isStatic && !declaration.shared && declaration.kind !== 'object' && declaration.kind !== 'enum' ? declaration.statics ?? {} : declaration.members;
    if (Object.hasOwn(table, name)) {
      const own = { place, member: table[name] };
      // `this.x = 1` in a class that inherits x sets the inherited one.
      return own.member.symbol || own.member.hides || declaration.kind !== 'class' ? [own]
        : [...this.bases(place).flatMap(base => this.members(base, name, isStatic, seen)), own];
    }
    if (declaration.kind === 'alias' && declaration.alias) {
      return this.type(place.file, declaration.alias).flatMap(value => value.kind === 'instance' ? this.members(value.of, name, false, seen) : []);
    }
    const inherited = (declaration.kind === 'object' ? (declaration.bases ?? []).flatMap(expr => this.value(place.file, expr))
      .flatMap(value => value.kind === 'static' || value.kind === 'instance' ? [value.of] : []) : this.bases(place));
    return inherited.flatMap(base => this.members(base, name, isStatic && base.declaration.kind !== 'interface', seen));
  }

  /** The order in which Python looks through a class and its bases ("C3"). */
  private order(place: Place, seen = new Set<Declaration>()): Place[] {
    const known = this.orders.get(place.declaration);
    if (known) return known;
    if (seen.has(place.declaration)) return [place];
    const inner = new Set([...seen, place.declaration]);
    const bases = this.bases(place);
    const lists = [...bases.map(base => [...this.order(base, inner)]), [...bases]].filter(list => list.length);
    const result = [place];
    while (lists.some(list => list.length)) {
      const open = lists.filter(list => list.length);
      const next = (open.find(([first]) => open.every(list => !list.slice(1).some(item => item.declaration === first.declaration))) ?? open[0])[0];
      result.push(next);
      for (const list of lists) {
        const index = list.findIndex(item => item.declaration === next.declaration);
        if (index >= 0) list.splice(index, 1);
      }
    }
    if (!seen.size) this.orders.set(place.declaration, result);
    return result;
  }
  private readonly orders = new WeakMap<Declaration, Place[]>();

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
        if (name === '__class__' && object.kind === 'instance') return [{ kind: 'static', of: object.of }];
        if (object.of.declaration.shared) {
          // The class nearest to this one says what the name holds.
          let found: Value[] = [];
          for (const { place, member } of this.members(object.of, name, false).reverse()) {
            const values = this.inexact(this.valueOfMember(place, member));
            if (values.some(value => value.kind !== 'basic')) return values;
            if (!found.length) found = values;
          }
          return found;
        }
        const own = this.members(object.of, name, object.kind === 'static').flatMap(({ place, member }) => this.valueOfMember(place, member));
        if (own.length || !Object.hasOwn(object.of.declaration.members, '[]')) return own;
        return this.items(object);
      }
      if (name === 'length' || name === 'size') return [{ kind: 'basic' }];
      return [];
    });
  }

  /** A class that a field or parameter holds can be replaced by one that extends it. */
  private inexact(values: Value[]): Value[] {
    return values.map(value => value.kind === 'static' && value.exact ? { kind: 'static', of: value.of } : value);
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
    let given: Value[] = [];
    if (callee[0] === 'member') {
      const method = callee[2];
      const objects = this.value(file, callee[1]);
      const builtin = objects.flatMap((object): Value[] => {
        if (this.usage.get(file)!.language === 'python') return this.pythonMethod(call, object, method);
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
      if (builtin.length && !isOnlyBasic && this.usage.get(file)!.language !== 'python') return builtin;
      given = builtin;
      if (callee[1][0] === 'global' && callee[1][1] === 'Object' && method === 'values') return [];
    }
    return [...this.usage.get(file)!.language === 'python' ? given : [], ...this.value(file, callee).flatMap((value): Value[] => {
      if (value.kind === 'static' && value.of.declaration.shared) return [{ kind: 'instance', of: value.of, ...(value.exact ? { exact: true } : {}) }];
      if (value.kind === 'static') return value.of.declaration.kind === 'function' ? this.results(value.of) : [];
      if (value.kind === 'instance' && value.of.declaration.shared) return this.callMember(value, '__call__');
      if (value.kind === 'signature') return value.returns ? this.type(value.file, value.returns) : [];
      if (value.kind === 'instance' && value.of.declaration.returns) return this.type(value.of.file, value.of.declaration.returns);
      return [];
    })];
  }

  /** What a method of a Python list, dict or text gives. */
  private pythonMethod(call: Expr, object: Value, method: string): Value[] {
    if (object.kind === 'basic') return [object];
    if (object.kind === 'list') {
      if (['copy', 'union', 'difference', 'intersection', '__add__', '__mul__', '__or__', '__and__', '__sub__'].includes(method)) return [object];
      return method === 'pop' || method === 'popleft' ? object.items() : [];
    }
    if (object.kind === 'map') {
      if (['get', 'pop', 'setdefault'].includes(method)) return object.items();
      if (method === 'values') return [this.later(call, 'list', object.items)];
      if (method === 'keys') return [this.later(call, 'list', () => object.keys?.() ?? [])];
      if (method === 'items') return [this.later(call, 'list', () => [this.same(object, { kind: 'list',
        items: () => [...object.keys?.() ?? [], ...object.items()], at: index => index === 0 ? object.keys?.() ?? [] : object.items() })])];
      return method === 'copy' || method === '__or__' ? [object] : [];
    }
    return object.kind === 'promise' && method === 'result' ? object.items() : [];
  }

  // ── Types ────────────────────────────────────────────────

  private type(file: string, type: Type): Value[] {
    return this.guarded(this.types, type, () => this.computeType(file, type));
  }

  private computeType(file: string, type: Type): Value[] {
    switch (type[0]) {
      case 'basic': return [{ kind: 'basic' }];
      case 'array': return [this.later(type, 'list', () => this.type(file, type[1]))];
      case 'tuple': return [this.same(type, { kind: 'list', items: () => type[1].flatMap(item => this.type(file, item)),
        at: index => type[1][index] ? this.type(file, type[1][index]) : [] })];
      case 'dict': return [this.same(type, { kind: 'map', items: () => this.type(file, type[2]), keys: () => this.type(file, type[1]) })];
      case 'classOf': return this.type(file, type[1]).flatMap(value => value.kind === 'instance' ? [{ kind: 'static' as const, of: value.of }] : []);
      case 'union': {
        const values = type[1].flatMap(item => this.type(file, item));
        const members = values.filter(value => value.kind !== 'basic');
        return members.length ? members : values;
      }
      case 'shape': return [{ kind: 'instance', of: this.place(file, type[1]) }];
      case 'function': return [this.same(type, { kind: 'signature', file, returns: type[1], parameters: type[2] })];
      case 'valueOf': return this.inexact(this.value(file, type[1]));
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
    const places = this.typeDeclarations(file, name);
    if (!places.length && this.usage.get(file)!.language === 'python') {
      // `Future = asyncio.Future` in one file, `Future[X]` in another.
      const outside = this.outsideName(file, name);
      const known = this.outsideTypes.get(type) ?? (outside ? outsideType(outside, parameters) : ['unknown'] as Type);
      this.outsideTypes.set(type, known);
      return known[0] === 'name' && known[1][0] !== 'global' ? [] : this.type(file, known);
    }
    return places.flatMap((place): Value[] => {
      const { declaration } = place;
      if (declaration.kind === 'alias') return declaration.alias ? this.type(place.file, declaration.alias) : [];
      if (declaration.kind === 'enum') return [{ kind: 'basic' }];
      return [{ kind: 'instance', of: place }];
    });
  }

  private readonly outsideTypes = new WeakMap<Type, Type>();

  /** The name that something has in the package it comes from, through other names for it in this project. */
  private outsideName(file: string, expr: Expr, depth = 0): string | undefined {
    if (depth > 10) return undefined;
    if (expr[0] === 'external') return expr[1];
    if (expr[0] === 'global') return expr[1];
    if (expr[0] === 'local') {
      const { value, symbol } = this.usage.get(file)!.bindings[expr[1]];
      return value && !(symbol && value[0] === 'declaration') ? this.outsideName(file, value, depth + 1) : undefined;
    }
    const found = expr[0] === 'import' ? this.exportOf(expr[1], expr[2])
      : expr[0] === 'member' ? this.value(file, expr[1]).flatMap(value => value.kind === 'module' ? this.exportOf(value.file, expr[2]) : []) : [];
    return found.length ? this.outsideName(found[0].file, found[0].expr, depth + 1) : undefined;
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
      if (this.usage.get(file)!.language === 'python') {
        return this.value(file, name[1]).flatMap(value => value.kind === 'module' ? this.exportOf(value.file, name[2])
          .flatMap(item => item.expr[0] === 'module' ? [] : this.typeDeclarations(item.file, item.expr))
          : value.kind === 'static' ? this.memberValue([value], name[2]).flatMap(item => item.kind === 'static' ? [item.of] : []) : []);
      }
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
    const own = new Map(Object.entries(place.declaration.members)).get(place.declaration.shared ? '__init__' : 'constructor');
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
    case 'instance': return value.exact ? `exact${id(value.of.declaration)}` : value.of.declaration;
    case 'static': return `static${id(value.of.declaration)}${value.exact ? 'exact' : ''}`;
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
