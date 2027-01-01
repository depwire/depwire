import type { ParsedFile, SymbolEdge, SymbolNode } from './types.js';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Chain, ImportedName, NamedType, Overload, TokenFacts } from './token-model.js';
import { TOKEN_LANGUAGES, type TokenLanguage } from './token-languages.js';

/** A class with everything the project says about it, which can be in several files. */
interface Class {
  name: string;
  symbols: SymbolNode[];
  files: Set<string>;
  members: Map<string, SymbolNode[]>;
  fields: Map<string, Array<{ file: string; chain: Chain }>>;
  bases: Array<{ file: string; type: NamedType }>;
  extended: Array<{ file: string; type: NamedType }>;
}
type Value =
  | { kind: 'object'; of: Class }
  | { kind: 'class'; of: Class }
  | { kind: 'functions'; symbols: SymbolNode[] }
  | { kind: 'holder'; file: string; name: string; parts: NamedType[] }     // a list, a map, or an outside type around others
  | { kind: 'path'; path: string[]; files?: Set<string> }                   // a package, module or namespace
  | { kind: 'result'; file: string; type: NamedType }                       // a function that is only known by its type
  | { kind: 'outside' };                                                    // has no members from this project

const DOTNET_NAMES = new Set(`Add AddRange Append Clear Clone Close Compare CompareTo Contains ContainsKey Copy CopyTo Count Dequeue Dispose EndsWith Enqueue Equals Find FindAll FindIndex Flush
  ForEach Format GetHashCode GetType GetValue IndexOf Insert Invoke Join LastIndexOf Peek Pop Push Read ReadLine Remove RemoveAll RemoveAt Replace Reverse SetValue Sort Split StartsWith Substring
  ToArray ToList ToLower ToString ToUpper Trim TrimEnd TrimStart TryAdd TryGetValue Write WriteLine Where Select SelectMany Any All First FirstOrDefault Last LastOrDefault Single OrderBy GroupBy
  Distinct Skip Take Sum Min Max Average Concat Union Except Intersect Zip Aggregate ToDictionary ToHashSet Cast OfType`.split(/\s+/));
const KOTLIN_NAMES = new Set('get set add addAll remove contains size close read write flush toString equals hashCode isEmpty isNotEmpty put clear plus minus map filter forEach joinToString let run apply also use'.split(' '));
/** Functions of Kotlin's library that give each item of a list to a block. */
const EACH = new Set('forEach map mapNotNull flatMap filter filterNot any all none count first firstOrNull last lastOrNull find findLast single singleOrNull sortedBy sortedByDescending sortBy minBy maxBy minByOrNull maxByOrNull sumBy sumOf associate associateBy associateWith groupBy partition joinToString onEach takeWhile dropWhile removeAll removeIf retainAll indexOfFirst indexOfLast distinctBy compactMap contains allSatisfy drop prefix firstIndex lastIndex sorted sort min max'.split(' '));
const CLASSES = new Set(['class', 'interface', 'enum', 'type_alias']);
const MAX_DEPTH = 40;
const MAX_POSSIBLE_USES = 20;
/** Interfaces of Go's library that others are often built on, with the number of parameters. */
const GO_INTERFACES: Record<string, Record<string, number>> = {
  'http.Handler': { ServeHTTP: 2 }, 'http.ResponseWriter': { Header: 0, Write: 1, WriteHeader: 1 }, 'http.Flusher': { Flush: 0 }, 'http.Hijacker': { Hijack: 0 },
  'http.CloseNotifier': { CloseNotify: 0 }, 'http.Pusher': { Push: 2 }, 'io.Reader': { Read: 1 }, 'io.Writer': { Write: 1 }, 'io.Closer': { Close: 0 },
  'io.ReadCloser': { Read: 1, Close: 0 }, 'io.WriteCloser': { Write: 1, Close: 0 }, 'io.ReadWriter': { Read: 1, Write: 1 }, 'io.ReadWriteCloser': { Read: 1, Write: 1, Close: 0 },
  'io.Seeker': { Seek: 2 }, 'io.StringWriter': { WriteString: 1 }, 'fmt.Stringer': { String: 0 }, 'sort.Interface': { Len: 0, Less: 2, Swap: 2 }, error: { Error: 0 },
  'context.Context': { Deadline: 0, Done: 0, Err: 0, Value: 1 }, 'flag.Value': { String: 0, Set: 1 }, 'json.Marshaler': { MarshalJSON: 0 }, 'json.Unmarshaler': { UnmarshalJSON: 1 },
};
/** What lists and numbers of the library are a kind of, for members that a project adds to those. */
const LISTS = { List: ['Iterable', 'Collection'], Set: ['Iterable', 'Collection'], Collection: ['Iterable'] };
const OUTSIDE_BASES: Record<string, Record<string, string[]>> = {
  dart: { '[]': ['List'], '{}': ['Set', 'Map'], ...LISTS, Queue: ['Iterable'], UnmodifiableListView: ['List'], int: ['num'], double: ['num'], num: ['Comparable'], String: ['Comparable'] },
  kotlin: { '[]': ['List', 'Array'], ...LISTS, MutableList: ['List'], MutableSet: ['Set'], MutableCollection: ['Collection'], ArrayList: ['MutableList'], MutableMap: ['Map'], HashMap: ['MutableMap'], String: ['CharSequence'], Int: ['Number'], Long: ['Number'], Double: ['Number'] },
  swift: { '[]': ['Array'], '{}': ['Dictionary'], Array: ['Collection', 'MutableCollection', 'RangeReplaceableCollection', 'BidirectionalCollection', 'RandomAccessCollection'], Set: ['Collection'], Dictionary: ['Collection'], Collection: ['Sequence'], MutableCollection: ['Collection'], String: ['StringProtocol', 'Collection'], Substring: ['StringProtocol'], Int: ['FixedWidthInteger', 'SignedInteger'], Int8: ['FixedWidthInteger', 'SignedInteger'], Int16: ['FixedWidthInteger', 'SignedInteger'], Int32: ['FixedWidthInteger', 'SignedInteger'], Int64: ['FixedWidthInteger', 'SignedInteger'], UInt: ['FixedWidthInteger', 'UnsignedInteger'], UInt8: ['FixedWidthInteger', 'UnsignedInteger'], UInt16: ['FixedWidthInteger', 'UnsignedInteger'], UInt32: ['FixedWidthInteger', 'UnsignedInteger'], UInt64: ['FixedWidthInteger', 'UnsignedInteger'], Double: ['BinaryFloatingPoint'], Float: ['BinaryFloatingPoint'], CGFloat: ['BinaryFloatingPoint'], FixedWidthInteger: ['BinaryInteger'], SignedInteger: ['BinaryInteger', 'SignedNumeric'], UnsignedInteger: ['BinaryInteger'], BinaryFloatingPoint: ['FloatingPoint'], FloatingPoint: ['SignedNumeric', 'Strideable', 'Hashable'], BinaryInteger: ['Numeric', 'Strideable', 'Hashable'], SignedNumeric: ['Numeric'], Numeric: ['AdditiveArithmetic'], AdditiveArithmetic: ['Equatable'], Strideable: ['Comparable'], Comparable: ['Equatable'], Hashable: ['Equatable'] },
  csharp: { '[]': ['Array', 'IList'], List: ['IList', 'IReadOnlyList'], IList: ['ICollection'], IReadOnlyList: ['IReadOnlyCollection'], ICollection: ['IEnumerable'], IReadOnlyCollection: ['IEnumerable'], HashSet: ['ISet', 'ICollection'], ISet: ['ICollection'], Dictionary: ['IDictionary', 'IReadOnlyDictionary'], IDictionary: ['ICollection'], IQueryable: ['IEnumerable'], IEnumerable: ['object'] },
};
/** Methods of a list, an optional or a smart pointer that give what it holds, in any of the languages. */
const GIVES_ITEM = new Set(`get first last at pop popLast popFirst front back next take unwrap expect unwrap_or unwrap_or_default unwrap_or_else unwrap_or_throw
  orElse orElseThrow orElseGet orNull getOrNull getOrElse getValue firstOrNull lastOrNull single singleOrNull find findFirst findLast peek poll element elementAt
  value Value Result First FirstOrDefault Last LastOrDefault Single SingleOrDefault Dequeue Pop Peek Find ElementAt remove removeFirst removeLast removeAt
  lock read write borrow borrow_mut try_borrow try_borrow_mut load get_mut as_ref as_mut as_deref as_deref_mut ok ok_or ok_or_else err clone cloned copied
  iter into_iter iter_mut min max getOrDefault randomElement join await upgrade deref as_ptr push_back entry or_insert or_insert_with or_default get_or_init`.trim().split(/\s+/));
/** What gives the same list again. */
const GIVES_SAME = new Set(`filter Where OrderBy OrderByDescending sorted sort reversed reverse rev iter into_iter iter_mut cloned copied stream toList ToList ToArray
  toSet asSequence values Values collect skip take Skip Take chain clone dropFirst dropLast prefix suffix distinct Distinct drop limit peekable as_ref as_mut
  as_deref as_slice enumerate_values lock unwrap expect iterator listIterator begin end cbegin cend toMutableList where followedBy toArray to_vec lazy`.trim().split(/\s+/));

export function resolveTokens(files: ParsedFile[], projectRoot: string): { added: number; possible: number; failed: number } {
  let added = 0;
  let possible = 0;
  let failed = 0;
  const families = new Map<string, ParsedFile[]>();
  for (const file of files) if (file.tokens) families.set(file.tokens.language, [...families.get(file.tokens.language) ?? [], file]);
  for (const [family, members] of families) {
    const result = new Resolver(members, TOKEN_LANGUAGES.find(item => (item.family ?? item.name) === family && (family !== 'c' || item.name === 'cpp'))!, projectRoot).run();
    added += result.added;
    possible += result.possible;
    failed += result.failed;
  }
  // Only needed here. The parse cache keeps its own copy.
  for (const file of files) delete file.tokens;
  return { added, possible, failed };
}

class Resolver {
  private readonly facts = new Map<string, TokenFacts>();
  private readonly byPath = new Map<string, ParsedFile>();
  private readonly symbols = new Map<string, SymbolNode>();
  /** Symbols that are in no class, by name. */
  private readonly top = new Map<string, SymbolNode[]>();
  /** Classes by name. Those of other projects are kept apart, with the members that this project adds to them. */
  private readonly classes = new Map<string, Class[]>();
  private readonly outsideClasses = new Map<string, Class>();
  private readonly classOfSymbol = new Map<string, Class>();
  private readonly known = new Set<string>();
  private readonly folders = new Set<string>();
  private readonly packages = new Set<string>();
  private readonly pending: Array<{ members: SymbolNode[] }> = [];
  private readonly derived = new Map<Class, Set<Class>>();
  private readonly visible = new Map<string, Set<string>>();
  private readonly imported = new Map<string, Map<string, ImportedName>>();
  private readonly importTargets = new Map<string, Map<number, Set<string>>>();
  private readonly found = new Map<string, SymbolNode[] | 'outside'>();
  private readonly baseCache = new Map<Class, { classes: Class[]; isOutside: boolean }>();
  private readonly active = new Set<unknown>();
  private readonly values = new WeakMap<Chain, Value[]>();
  private possible = new Map<string, Array<{ source: string; line: number }>>();

  constructor(private readonly files: ParsedFile[], private readonly language: TokenLanguage, private readonly projectRoot: string) {
    for (const file of files) this.byPath.set(file.filePath, file);
    for (const file of files) this.facts.set(file.filePath, this.withInlineModules(file));
    for (const file of files) this.indexSymbols(file);
    if (this.is('swift')) for (const file of files) this.indexExtensions(file);
    for (const file of files) this.indexClassFacts(file);
  }

  /** In `mod os { use super::unix::Data; }` of Rust, `super` is the file itself. */
  private withInlineModules(file: ParsedFile): TokenFacts {
    const facts = file.tokens!;
    const inside = this.is('rust') ? file.symbols.filter(symbol => symbol.kind === 'module' && symbol.endLine > symbol.startLine) : [];
    if (!inside.length) return facts;
    const isInside = (item: ImportedName) => inside.some(symbol => symbol.startLine <= item.line && item.line <= symbol.endLine);
    const outer = facts.imports.filter(item => item.alias && !isInside(item));
    return { ...facts, imports: facts.imports.map(item => {
      if (item.path[0] !== 'super' || !isInside(item)) return item;
      if (item.path[1] === 'super') return { ...item, path: item.path.slice(1) };
      // `use super::utils` passes on what the file itself has taken with `use`.
      const given = outer.find(other => other.alias === item.path[1]);
      return { ...item, path: given ? [...given.path, ...item.path.slice(2)] : ['self', ...item.path.slice(1)] };
    }) };
  }

  private is(a: string, b?: string, c?: string, d?: string, e?: string, f?: string, g?: string, h?: string): boolean {
    const { name } = this.language;
    return name === a || name === b || name === c || name === d || name === e || name === f || name === g || name === h;
  }

  // ── What the project declares ────────────────────────────

  /** What stands in Swift's `extension Type { ... }` belongs to that type. */
  private indexExtensions(file: ParsedFile): void {
    for (const symbol of file.symbols) {
      if (!symbol.name.endsWith('+ext')) continue;
      const path = symbol.name.slice(0, -4).split('.');
      this.classOfSymbol.set(symbol.id, this.classesNamed(file.filePath, path)[0] ?? this.outsideClass(path.at(-1)!));
    }
  }

  private indexSymbols(file: ParsedFile): void {
    for (let end = file.filePath.lastIndexOf('/'); end > 0; end = file.filePath.lastIndexOf('/', end - 1)) this.folders.add(file.filePath.slice(0, end));
    for (const path of file.tokens!.packages) {
      const parts = path.split('.');
      parts.forEach((_part, index) => this.packages.add(parts.slice(0, index + 1).join('.')));
    }
    // `pub use a::make as build` gives a symbol another name.
    if (this.is('rust', 'mojo')) for (const item of file.tokens!.imports) if (item.alias) this.known.add(item.alias);
    for (const id of file.tokens!.macros ?? []) this.macros.add(id);
    for (const id of file.tokens!.partial ?? []) this.partial.add(id);
    for (const [id, names] of Object.entries(file.tokens!.fixtures ?? {})) this.fixtures.set(id, names);
    const members: SymbolNode[] = [];
    // What is in a C++ namespace is used without an object.
    const spaces = new Set(this.is('cpp') ? file.symbols.filter(symbol => symbol.kind === 'module').map(symbol => symbol.id) : []);
    for (const symbol of file.symbols) {
      if (symbol.kind === 'import' || symbol.kind === 'export') continue;
      // Functions that share a name are one symbol, and it can be used from outside when one of them can.
      const same = this.symbols.get(symbol.id);
      if (same && same.exported !== symbol.exported) same.exported = symbol.exported = true;
      this.symbols.set(symbol.id, symbol);
      const path = pathOf(symbol);
      if (this.is('rust', 'cpp')) { const list = this.byName.get(symbol.name); if (list) list.push(symbol); else this.byName.set(symbol.name, [symbol]); }
      this.known.add(path.at(-1)!.replace(/^self\./, ''));
      if (path.length > 1) members.push(symbol);
      if (symbol.name.endsWith('+ext')) continue;
      if (CLASSES.has(symbol.kind) || (symbol.kind === 'module' && this.is('ruby'))) this.addClass(symbol);
      if (path.length === 1 || CLASSES.has(symbol.kind) || (symbol.kind === 'module' && this.is('ruby')) || (this.is('cpp') && spaces.has(symbol.id.slice(0, symbol.id.lastIndexOf('.'))))) {
        const list = this.top.get(symbol.name);
        if (list) list.push(symbol); else this.top.set(symbol.name, [symbol]);
      }
    }
    this.pending.push({ members });
  }
  

  private addClass(symbol: SymbolNode): void {
    const list = this.classes.get(symbol.name) ?? [];
    this.classes.set(symbol.name, list);
    // A partial class, a Ruby class that is opened again, and a C++ class with its declaration are one.
    const same = this.is('ruby', 'csharp', 'cpp', 'kotlin') ? list.find(item => pathOf(item.symbols[0]).join('.') === pathOf(symbol).join('.') && (!this.is('csharp', 'kotlin') || this.spaceOf(item.symbols[0].filePath, item.symbols[0].startLine) === this.spaceOf(symbol.filePath, symbol.startLine))) : undefined;
    const known = same ?? { name: symbol.name, symbols: [], files: new Set<string>(), members: new Map<string, SymbolNode[]>(), fields: new Map<string, Array<{ file: string; chain: Chain }>>(), bases: [], extended: [] };
    known.symbols.push(symbol);
    known.files.add(symbol.filePath);
    if (!same) list.push(known);
    this.classOfSymbol.set(symbol.id, known);
  }

  private indexClassFacts(file: ParsedFile): void {
    const path = file.filePath;
    const facts = file.tokens!;
    for (const [id, { bases, fields, extended }] of Object.entries(facts.classes)) {
      const known = this.classOfSymbol.get(id);
      if (!known) continue;
      for (const type of bases) known.bases.push({ file: path, type });
      for (const type of extended ?? []) known.extended.push({ file: path, type });
      for (const [name, chain] of Object.entries(fields)) known.fields.set(name, [...known.fields.get(name) ?? [], { file: path, chain }]);
    }
  }

  /** Puts each member in its class. Go and Rust write members outside of it, and Kotlin and Swift can add some to any type. */
  private placeMembers(): void {
    for (const { members } of this.pending) {
      for (const symbol of members) {
        const path = pathOf(symbol);
        const owner = this.ownerOf(symbol, path);
        if (!owner) continue;
        const name = path.at(-1)!;
        const list = owner.members.get(name);
        if (list) list.push(symbol); else owner.members.set(name, [symbol]);
        if (!this.classOfSymbol.has(symbol.id)) this.memberOf.set(symbol.id, owner);
      }
    }
  }
  private readonly memberOf = new Map<string, Class>();

  private ownerOf(symbol: SymbolNode, path: string[]): Class | undefined {
    const inFile = this.classOfSymbol.get(symbol.id.slice(0, symbol.id.length - symbol.name.length - 1)) ?? this.classOfSymbol.get(symbol.id.slice(0, symbol.id.lastIndexOf('.')));
    if (inFile) return inFile;
    if (this.symbols.has(symbol.id.slice(0, symbol.id.lastIndexOf('.')))) return undefined;
    const name = path.at(-2)!;
    if (this.is('cpp')) {
      const around = path.slice(0, -1).join('.');
      const exact = this.classes.get(name)?.find(item => pathOf(item.symbols[0]).join('.') === around);
      if (exact) return exact;
    }
    const found = this.find(symbol.filePath, name);
    if (found !== 'outside') {
      const known = found.map(item => this.classOfSymbol.get(item.id)).find(Boolean);
      if (known) return known;
    }
    return this.outsideClass(name);
  }

  /** A type from outside the project that the project adds members to. */
  private outsideClass(name: string): Class {
    const outside = this.outsideClasses.get(name) ?? { name, symbols: [], files: new Set<string>(), members: new Map<string, SymbolNode[]>(), fields: new Map<string, Array<{ file: string; chain: Chain }>>(), bases: [], extended: [] };
    this.outsideClasses.set(name, outside);
    return outside;
  }

  /** `label.hide()` can be the `hide` that the project adds to UIView, when label is another type from outside. */
  private addToOutside(name: string): void {
    if (!this.is('swift', 'dart')) return;
    for (const known of this.outsideClasses.values()) for (const symbol of this.is('dart') ? this.membersOf(known, name) : known.members.get(name) ?? []) this.addPossible(symbol.id, this.place.source, this.place.line);
  }

  /** What the project adds to this outside type, or to one that it is a kind of. */
  private addedTo(name: string, seen = new Set<string>()): Class[] {
    const last = name.slice(name.lastIndexOf('.') + 1);
    if (!this.outsideClasses.size || seen.has(last)) return [];
    seen.add(last);
    const own = this.outsideClasses.get(last);
    return [...own ? [own] : [], ...(OUTSIDE_BASES[this.language.name]?.[last] ?? []).flatMap(base => this.addedTo(base, seen))];
  }

  private indexDerived(): void {
    for (const [file, facts] of this.facts) {
      for (const [name, base] of facts.extensions) {
        const known = this.classesNamed(file, [name]);
        for (const item of known.length ? known : this.is('dart', 'rust') ? [this.outsideClass(name)] : []) item.bases.push({ file, type: base });
      }
    }
    for (const list of [...this.classes.values(), this.is('swift') ? [...this.outsideClasses.values()] : []]) {
      for (const known of list) {
        for (const base of this.bases(known).classes) {
          const derived = this.derived.get(base) ?? new Set();
          this.derived.set(base, derived.add(known));
        }
      }
    }
    if (this.is('go')) this.indexGoInterfaces();
    if (this.is('csharp', 'kotlin')) {
      for (const facts of this.facts.values()) for (const [id, list] of Object.entries(facts.overloads ?? {})) {
        const symbol = this.symbols.get(id);
        if (symbol && list.some(([, , types]) => types.startsWith('this '))) this.added.set(pathOf(symbol).at(-1)!, [...this.added.get(pathOf(symbol).at(-1)!) ?? [], symbol]);
      }
    }
  }

  /** A Go type implements an interface when it has its methods. */
  private indexGoInterfaces(): void {
    const all = [...this.classes.values()].flat();
    const byMethod = new Map<string, Class[]>();
    for (const known of all) for (const name of known.members.keys()) byMethod.set(name, [...byMethod.get(name) ?? [], known]);
    for (const known of all) {
      if (known.symbols[0].kind !== 'interface') continue;
      const names = this.allNames(known);
      const outside = this.outsideBases(known);
      const isKnown = outside.every(name => Object.hasOwn(GO_INTERFACES, name));
      const other = outside.flatMap(name => Object.entries(GO_INTERFACES[name] ?? {}));
      for (const type of byMethod.get(names[0]) ?? []) {
        if (type === known || type.symbols[0].kind === 'interface' || !names.every(name => this.sizeOf(type, name) === this.sizeOf(known, name))) continue;
        // An embedded type from another project can have the rest.
        const isOpen = this.hasOutsideBase(type);
        const target = isKnown && (isOpen || other.every(([name, size]) => this.sizeOf(type, name) === size)) ? this.derived : isKnown ? undefined : this.maybeDerived;
        target?.set(known, (target.get(known) ?? new Set()).add(type));
        // Without the method the type no longer fits, also when nothing calls it.
        if (target) for (const name of names) {
          for (const symbol of type.members.get(name) ?? []) this.addPossible(symbol.id, known.symbols[0].id, known.symbols[0].startLine);
          for (const symbol of known.members.get(name) ?? []) this.addPossible(symbol.id, type.symbols[0].id, type.symbols[0].startLine);
        }
      }
    }
  }
  /** Types that have what can be seen of an interface. */
  private readonly maybeDerived = new Map<Class, Set<Class>>();

  private outsideBases(known: Class, seen = new Set<Class>()): string[] {
    if (seen.has(known)) return [];
    seen.add(known);
    const own = known.bases.filter(({ file, type }) => !this.classesNamed(file, type[0].split('.')).length && type[0] !== 'comparable').map(({ type }) => type[0]);
    return [...own, ...this.bases(known).classes.flatMap(base => this.outsideBases(base, seen))];
  }

  private allNames(known: Class, seen = new Set<Class>()): string[] {
    if (seen.has(known)) return [];
    seen.add(known);
    return [...known.members.keys(), ...this.bases(known).classes.flatMap(base => this.allNames(base, seen))];
  }

  private sizeOf(known: Class, name: string): number | undefined {
    const symbol = this.membersOf(known, name)[0];
    return symbol && this.facts.get(symbol.filePath)!.sizes?.[symbol.id];
  }

  private bases(known: Class): { classes: Class[]; isOutside: boolean } {
    const cached = this.baseCache.get(known);
    if (cached) return cached;
    const classes = new Set<Class>();
    let isOutside = false;
    const place = this.place;
    this.baseCache.set(known, { classes: [], isOutside: false });
    if (this.is('csharp', 'kotlin') && known.symbols.length) {
      const { id, filePath, startLine } = known.symbols[0];
      this.place = { file: filePath, line: startLine, source: id.slice(0, id.lastIndexOf('.') > id.indexOf('::') ? id.lastIndexOf('.') : id.indexOf('::') + 2) };
    }
    if (this.is('ruby') && known.symbols.length) this.place = { file: known.symbols[0].filePath, line: 0, source: known.symbols[0].id };
    for (const { file, type } of known.bases) {
      if (this.is('ruby')) this.place = { ...this.place, file };
      const found = this.classesNamed(file, type[0].split('.')).filter(item => item !== known);
      if (!found.length && !this.language.plain.has(type[0])) isOutside = true;
      for (const item of found) classes.add(item);
      if (this.is('swift') && !found.length) for (const item of this.addedTo(type[0])) if (item !== known) classes.add(item);
      // Rust's `T: Base` and aliases lead further through their own types.
    }
    this.place = place;
    // In PHP what a trait or a class has comes before what an interface only names.
    const order = (item: Class): number => item.symbols[0]?.kind === 'interface' ? 1 : 0;
    const result = { classes: this.is('php') ? [...classes].sort((a, b) => order(a) - order(b)) : [...classes], isOutside };
    this.baseCache.set(known, result);
    return result;
  }

  private hasOutsideBase(known: Class, seen = new Set<Class>()): boolean {
    if (seen.has(known)) return false;
    seen.add(known);
    const { classes, isOutside } = this.bases(known);
    return isOutside || classes.some(base => this.hasOutsideBase(base, seen));
  }

  // ── Names ────────────────────────────────────────────────

  /** The files whose top-level names can be used in this one without a path. */
  private visibleFrom(file: string): Set<string> {
    const known = this.visible.get(file);
    if (known) return known;
    const files = new Set<string>();
    this.visible.set(file, files);
    const folder = folderOf(file);
    const own = this.facts.get(file)!.packages[0];
    for (const other of this.facts.keys()) {
      if (other === file) continue;
      if (this.is('java', 'kotlin') ? this.facts.get(other)!.packages[0] === own : this.is('go') && folderOf(other) === folder) files.add(other);
    }
    for (const item of this.facts.get(file)!.imports) {
      if (!item.all) continue;
      for (const target of this.filesOf(file, item)) files.add(target);
    }
    if (this.is('dart')) {
      // A library and its `part` files are one, and share what the library imports.
      const library = this.libraryOf(file);
      for (const target of [library, ...this.partsOf(library)]) if (target !== file) files.add(target);
      if (library !== file) for (const target of this.visibleFrom(library)) if (target !== file) files.add(target);
    }
    return files;
  }

  private partsOf(library: string): string[] {
    const { edges, symbols } = this.byPath.get(library)!;
    const lines = new Set(symbols.filter(symbol => symbol.id.includes('::part:')).map(symbol => symbol.startLine));
    return lines.size ? edges.filter(edge => edge.kind === 'imports' && lines.has(edge.line)).map(edge => edge.target.slice(0, edge.target.indexOf('::'))).filter(path => this.facts.has(path)) : [];
  }

  private libraryOf(file: string): string {
    if (!this.libraries) {
      this.libraries = new Map();
      for (const library of this.facts.keys()) for (const part of this.partsOf(library)) this.libraries.set(part, library);
    }
    return this.libraries.get(file) ?? file;
  }
  private libraries: Map<string, string> | undefined;

  /** The files that an import leads to: what the parser of the language found, or a package with that name. */
  private filesOf(file: string, item: ImportedName): Set<string> {
    let byLine = this.importTargets.get(file);
    if (!byLine) {
      this.importTargets.set(file, byLine = new Map());
      for (const edge of this.byPath.get(file)?.edges ?? []) {
        if (edge.kind !== 'imports') continue;
        const target = edge.target.slice(0, edge.target.indexOf('::'));
        if (this.facts.has(target) && target !== file) byLine.set(edge.line, (byLine.get(edge.line) ?? new Set()).add(target));
      }
    }
    const found = byLine.get(item.line) ?? new Set<string>();
    if (this.is('dart')) for (const target of [...found]) this.addExports(target, found);
    // The Go parser knows the module's own path, and `context` is not a folder with that name.
    if (found.size || this.is('go')) return found;
    return this.filesNamed(item.path, file);
  }

  private addExports(file: string, result: Set<string>): void {
    for (const target of this.exportsOf(file)) if (!result.has(target)) { result.add(target); this.addExports(target, result); }
  }

  /** What a file imports stays in it. What it exports goes on, and its parts belong to it. */
  private exportsOf(file: string): string[] {
    const known = this.exported.get(file);
    if (known) return known;
    const { symbols, edges } = this.byPath.get(file)!;
    const lines = new Set(symbols.filter(symbol => /::(?:export|part):/.test(symbol.id)).map(symbol => symbol.startLine));
    const result = lines.size ? edges.filter(edge => edge.kind === 'imports' && lines.has(edge.line!)).map(edge => edge.target.slice(0, edge.target.indexOf('::'))).filter(target => this.facts.has(target)) : [];
    this.exported.set(file, result);
    return result;
  }
  private readonly exported = new Map<string, string[]>();

  /** The files that are, or are in, a package, namespace, module or folder with this path. */
  private filesNamed(path: string[], from: string): Set<string> {
    const key = `${path.join('.')}\n${this.is('rust', 'mojo', 'dart') ? folderOf(from) : ''}`;
    const known = this.pathFiles.get(key);
    if (known) return known;
    const files = new Set<string>();
    this.pathFiles.set(key, files);
    const text = path.join('.');
    for (const [file, facts] of this.facts) if (facts.packages.includes(text)) files.add(file);
    if (files.size || this.is('java', 'kotlin', 'csharp', 'php', 'ruby')) return files;
    const names = path.filter(part => !['crate', 'self', 'super'].includes(part));
    if (!names.length) return files;
    const end = `/${names.join('/')}`;
    for (const file of this.facts.keys()) {
      const base = `/${file.slice(0, file.lastIndexOf('.'))}`;
      if (base.endsWith(end) || base.endsWith(`${end}/mod`) || base.endsWith(`${end}/__init__`) || (this.is('go') && `/${folderOf(file)}`.endsWith(end))) files.add(file);
    }
    return files;
  }
  private readonly pathFiles = new Map<string, Set<string>>();

  private importsOf(file: string): Map<string, ImportedName> {
    const known = this.imported.get(file);
    if (known) return known;
    const names = new Map<string, ImportedName>();
    for (const item of this.facts.get(file)!.imports) if (item.alias) names.set(item.alias, item);
    this.imported.set(file, names);
    return names;
  }

  /** The top-level symbols that a name without a path means in this file. Empty when it is not known. */
  private find(file: string, name: string): SymbolNode[] | 'outside' {
    const place = this.is('rust') && this.place.file === file ? this.inlineModules(file).findIndex(([start, end]) => start <= this.place.line && this.place.line <= end) : -1;
    const space = this.is('php') && this.place.file === file ? this.spaceOf(file, this.place.line) : '';
    const scope = this.is('ruby') && this.place.file === file ? this.place.source.slice(this.place.source.indexOf('::')) : '';
    const key = this.is('csharp', 'kotlin') ? this.csharpKey(file, name) : `${file}\n${name}\n${place}${space}${scope}`;
    const known = this.found.get(key);
    if (known) return known;
    this.found.set(key, []);
    this.finding++;
    try {
      const result = this.findName(file, name);
      this.found.set(key, result);
      return result;
    } finally { this.finding--; }
  }

  private staticMembers(file: string, path: string[], name: string): SymbolNode[] {
    return path.length && this.classes.has(path.at(-1)!) ? this.classesNamed(file, path).flatMap(known => this.membersOf(known, name)) : [];
  }

  /** In Java a class inside another one needs a path or an import, except where the outer class is a parent. */
  private isInReach(file: string, symbol: SymbolNode): boolean {
    if (!this.is('java') || symbol.filePath === file) return true;
    const path = pathOf(symbol);
    return path.length < 2 || this.basesIn(file).has(path.at(-2)!);
  }

  private basesIn(file: string): Set<string> {
    const cached = this.baseNames.get(file);
    if (cached) return cached;
    const result = new Set<string>();
    const waiting = Object.values(this.facts.get(file)!.classes).flatMap(item => item.bases.map(base => base[0]));
    for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
      const name = next.slice(next.lastIndexOf('.') + 1);
      if (result.has(name)) continue;
      result.add(name);
      for (const known of this.classes.get(name) ?? []) for (const base of known.bases) waiting.push(base.type[0]);
    }
    this.baseNames.set(file, result);
    return result;
  }
  private readonly baseNames = new Map<string, Set<string>>();

  private findName(file: string, name: string): SymbolNode[] | 'outside' {
    if (this.is('php')) return this.findPhp(file, name);
    if (this.is('csharp')) return this.findCSharp(file, name);
    if (this.is('kotlin')) return this.findKotlin(file, name);
    const all = (this.top.get(name) ?? []).filter(symbol => this.isInReach(file, symbol));
    if (this.is('rust')) return this.findInModule(file, name);
    if (this.is('ruby') && all.length) { const found = this.findInside(file, [name]); if (found.length) return found; }
    const own = all.filter(symbol => symbol.filePath === file);
    if (own.length) return this.withReal(own, all, file);
    const given = this.importsOf(file).get(name);
    if (given && !this.is('go', 'dart')) {
      const found = this.findPath(file, given.path);
      if (!found.length && this.is('java', 'kotlin')) found.push(...this.staticMembers(file, given.path.slice(0, -1), given.path.at(-1)!));
      return found.length ? found : this.isProjectPath(file, given.path) ? [] : 'outside';
    }
    // `import static shop.Names.*`
    if (!all.length && this.is('java')) for (const item of this.facts.get(file)!.imports) if (item.all && item.path.length > 1) { const found = this.staticMembers(file, item.path, name); if (found.length) return found; }
    if (!all.length) return [];
    const usable = all.filter(symbol => this.canReach(symbol, file));
    if (this.is('cpp')) {
      const included = usable.filter(symbol => this.includedBy(file).has(symbol.filePath));
      if (included.length) return this.withReal(included, all, file);
    }
    const visible = this.visibleFrom(file);
    const near = usable.filter(symbol => visible.has(symbol.filePath));
    if (near.length) return near;
    if (this.language.reach === 'folder') return [];
    return this.closest(file, usable);
  }

  /** `#define send(x) 0` stands in for a function in some builds only, so a use of it can be a use of the function. */
  private withReal(found: SymbolNode[], all: SymbolNode[], file: string): SymbolNode[] {
    if (!this.macros.size || !found.every(symbol => this.macros.has(symbol.id))) return found;
    const real = all.filter(symbol => !this.macros.has(symbol.id) && isFunction(symbol) && this.canReach(symbol, file));
    return real.length ? [...found, ...this.closest(file, real)] : found;
  }
  private readonly macros = new Set<string>();

  // ── C#'s namespaces ──────────────────────────────────────

  private csharpKey(file: string, name: string): string {
    if (this.place.file !== file) return `${file}\n${name}`;
    const space = this.facts.get(file)!.packages.length > 1 ? this.spaceOf(file, this.place.line) : '';
    const isNested = this.top.get(name)?.some(symbol => pathOf(symbol).length > 1);
    return `${file}\n${name}\n${space}\n${isNested ? this.place.source : ''}`;
  }

  /** The namespaces around a place, from the inside out. The last one has no name. */
  private spacesAround(file: string): string[] {
    const { packages } = this.facts.get(file)!;
    const own = packages.length > 1 && this.place.file === file ? [this.spaceOf(file, this.place.line)] : packages;
    const result: string[] = [];
    for (const space of own) for (let text = space; text; text = text.slice(0, Math.max(0, text.lastIndexOf('.')))) result.push(text);
    return [...new Set(result), ''];
  }

  private inSpace(symbols: SymbolNode[], space: string): SymbolNode[] {
    return symbols.filter(symbol => this.spaceOf(symbol.filePath, symbol.startLine) === space);
  }

  /** The classes around a name come first, then the namespaces around it, and then what `using` brings. */
  private findCSharp(file: string, name: string): SymbolNode[] | 'outside' {
    const all = this.top.get(name) ?? [];
    const inside = this.findInClasses(file, name, all);
    if (inside.length) return inside;
    const plain = all.filter(symbol => pathOf(symbol).length === 1);
    const spaces = this.spacesAround(file);
    for (const space of spaces) { const found = this.inSpace(plain, space); if (found.length) return this.closest(file, found); }
    const given = this.importsOf(file).get(name);
    if (given) { const found = this.findPath(file, given.path); return found.length ? found : this.isProjectPath(file, given.path) ? [] : 'outside'; }
    if (!all.length) return name.endsWith('Attribute') && name !== 'Attribute' ? this.findAttribute(file, name.slice(0, -9)) : [];
    const seen = this.spacesSeen(file);
    const found = plain.filter(symbol => seen.has(this.spaceOf(symbol.filePath, symbol.startLine)));
    if (found.length) return this.closest(file, found);
    for (const item of [...this.facts.get(file)!.imports, ...this.globalsFor(file)]) if (item.all && item.path.length && this.classes.has(item.path.at(-1)!)) { const inner = this.staticMembers(file, item.path, name); if (inner.length) return inner; }
    return [];
  }
  /** What a project file (.csproj) imports is for the files in its folder. */
  private globalsFor(file: string): ImportedName[] {
    this.globals ??= [...this.facts].flatMap(([path, facts]) => facts.imports.filter(item => item.global).map(item => ({ item, folder: path.endsWith('.csproj') ? path.slice(0, path.lastIndexOf('/') + 1) : '' })));
    return this.globals.filter(({ folder }) => file.startsWith(folder)).map(({ item }) => item);
  }
  private globals: Array<{ item: ImportedName; folder: string }> | undefined;

  /** A class in one of the classes around the place, or in a parent of those. */
  private findInClasses(file: string, name: string, all: SymbolNode[]): SymbolNode[] {
    const nested = all.filter(symbol => pathOf(symbol).length > 1);
    if (!nested.length) return [];
    if (this.place.file !== file) { const own = nested.filter(symbol => symbol.filePath === file); return own.length === 1 && all.length === 1 ? own : []; }
    const inClass = (known: Class, seen: Set<Class>): SymbolNode[] => {
      if (seen.has(known)) return [];
      seen.add(known);
      const own = (known.members.get(name) ?? []).filter(symbol => CLASSES.has(symbol.kind));
      if (own.length) return own;
      for (const next of [...this.companionsOf(known), ...this.bases(known).classes]) { const found = inClass(next, seen); if (found.length) return found; }
      return [];
    };
    for (const known of this.classesAround(this.place.source)) { const found = inClass(known, new Set()); if (found.length) return found; }
    return [];
  }

  /** In Kotlin an import comes first, then the package of the file, and then `import a.b.*`. */
  private findKotlin(file: string, name: string): SymbolNode[] | 'outside' {
    const all = this.top.get(name) ?? [];
    const inside = this.findInClasses(file, name, all);
    if (inside.length) return inside;
    const plain = all.filter(symbol => pathOf(symbol).length === 1);
    const space = this.facts.get(file)!.packages[0] ?? '';
    const given = this.importsOf(file).get(name);
    if (given) {
      // `import a.convert` and `import b.convert` can stand side by side.
      const found = [...new Set(this.facts.get(file)!.imports.filter(item => !item.all && item.alias === name).flatMap(item => this.findKotlinPath(file, item.path)))];
      // `import a.write` can name functions of other types than the one in this package.
      if (found.length) return found.every(symbol => this.isAdded(symbol)) ? [...new Set([...found, ...this.inSpace(plain, space).filter(symbol => this.isAdded(symbol))])] : found;
      return this.isProjectPath(file, given.path) ? [] : 'outside';
    }
    const near = this.inSpace(plain, space);
    const seen = new Set(this.facts.get(file)!.imports.filter(item => item.all).map(item => item.path.join('.')));
    const far = seen.size ? plain.filter(symbol => seen.has(this.spaceOf(symbol.filePath, symbol.startLine))) : [];
    if (near.length) return [...near, ...near.every(symbol => this.isAdded(symbol)) ? far.filter(symbol => this.isAdded(symbol) && !near.includes(symbol)) : []];
    if (far.length) return far;
    for (const item of this.facts.get(file)!.imports) if (item.all && this.classes.has(item.path.at(-1) ?? '')) { const found = this.kotlinMembers(file, item.path, name); if (found.length) return found; }
    return [];
  }

  private findKotlinPath(file: string, path: string[]): SymbolNode[] {
    const name = path.at(-1)!, before = path.slice(0, -1);
    const found = this.inSpace((this.top.get(name) ?? []).filter(symbol => pathOf(symbol).length === 1), before.join('.'));
    return found.length || !before.length || !this.classes.has(before.at(-1)!) ? found : this.kotlinMembers(file, before, name);
  }

  private kotlinMembers(file: string, path: string[], name: string): SymbolNode[] {
    return this.classesNamed(file, path).flatMap(known => [known, ...this.companionsOf(known)]).flatMap(known => known.members.get(name) ?? []);
  }

  /** `a.b.Outer.Inner`, or `Outer.Inner` with a name that the file knows. */
  private kotlinAny(file: string, path: string[]): SymbolNode[] {
    const found = this.findKotlinPath(file, path);
    return found.length ? found : [];
  }

  private companionsOf(known: Class): Class[] {
    if (!this.is('kotlin')) return [];
    return [...new Set((known.members.get('Companion') ?? []).flatMap(symbol => this.classOfSymbol.get(symbol.id) ?? []))];
  }

  /** Whether a Kotlin function belongs to another type: `fun User.greet()`. */
  private isAdded(symbol: SymbolNode): boolean { return this.receiversOf(symbol.id).length > 0; }

  private receiversOf(id: string): string[] {
    const known = this.receivers.get(id);
    if (known) return known;
    const file = id.slice(0, id.indexOf('::'));
    const result = (this.facts.get(file)?.overloads?.[id] ?? []).flatMap(([, , types]) => /^this ([^,]+)/.exec(types)?.[1] ?? []);
    this.receivers.set(id, result);
    return result;
  }
  private readonly receivers = new Map<string, string[]>();

  /** The class that `fun User.greet()` is added to. */
  private receiverOf(symbol: SymbolNode, name: string): Class | undefined {
    const key = `${symbol.id} ${name}`;
    if (this.receiverClass.has(key)) return this.receiverClass.get(key);
    const result = this.from(symbol.id, () => this.is('kotlin') ? this.receiverClasses(symbol.filePath, name)[0] : this.classesNamed(symbol.filePath, name.split('.'))[0]);
    this.receiverClass.set(key, result);
    return result;
  }
  private readonly receiverClass = new Map<string, Class | undefined>();

  /** `[Checked]` can mean a class with that whole name too, when it is an attribute. */
  private findAttribute(file: string, name: string): SymbolNode[] {
    const found = this.find(file, name);
    return found === 'outside' ? [] : found.filter(symbol => this.classOfSymbol.get(symbol.id)?.bases.some(base => /Attribute$/.test(base.type[0])));
  }

  /** `Json.Formatting` from inside `Newtonsoft`, and `Outer.Inner`. */
  private findCSharpPath(file: string, path: string[]): SymbolNode[] {
    const name = path.at(-1)!, before = path.slice(0, -1);
    const all = this.top.get(name) ?? [];
    if (!all.length) return [];
    const plain = all.filter(symbol => pathOf(symbol).length === 1);
    for (const space of this.spacesAround(file)) {
      const found = this.inSpace(plain, [...space ? [space] : [], ...before].join('.'));
      if (found.length) return this.closest(file, found);
    }
    if (!this.classes.has(before.at(-1)!)) return [];
    return this.classesNamed(file, before).flatMap(known => (known.members.get(name) ?? []).filter(symbol => CLASSES.has(symbol.kind)));
  }

  /** `"{0}".FormatWith(x)`, by the name of the method. */
  private readonly added = new Map<string, SymbolNode[]>();

  /** The functions with `this` before their first parameter that fit an object and that the file can see. */
  private addedMethods(file: string, object: Value | undefined, name: string, size: number | undefined): SymbolNode[] {
    const all = this.added.get(name);
    if (!all) return [];
    const isKotlin = this.is('kotlin');
    const spaces = isKotlin ? new Set<string>() : this.spacesSeen(file);
    return all.filter(symbol => {
      if (isKotlin ? !this.canCall(file, symbol, name) : !spaces.has(this.spaceOf(symbol.filePath, symbol.startLine))) return false;
      const fit = (this.facts.get(symbol.filePath)!.overloads?.[symbol.id] ?? []).filter(([least, most]) => { const given = size === undefined || isKotlin ? size : size + 1; return given === undefined || (least <= given && given <= most); });
      return fit.some(([, , types]) => {
        const first = /^this (?:ref |in )?([\w.]+)/.exec(types)?.[1];
        if (!first) return false;
        const target = this.receiverOf(symbol, first);
        if (!object || object.kind === 'result' || object.kind === 'path' || object.kind === 'functions') return true;
        if (object.kind !== 'object') return !target || target.symbols[0].kind === 'interface';
        return target ? this.isKindOf(object.of, target) : this.hasOutsideBase(object.of) || /^(?:[A-Z]|T\w*|object|dynamic|Any)$/.test(first);
      });
    });
  }

  /** Every namespace whose names a place can use without a path. */
  private spacesSeen(file: string): Set<string> {
    const around = this.spacesAround(file);
    const known = this.seenFrom.get(`${file}\n${around[0]}`);
    if (known) return known;
    const result = new Set(around);
    for (const item of [...this.facts.get(file)!.imports, ...this.globalsFor(file)]) if (item.all) for (const space of around) result.add([...space ? [space] : [], ...item.path].join('.'));
    this.seenFrom.set(`${file}\n${around[0]}`, result);
    return result;
  }
  private readonly seenFrom = new Map<string, Set<string>>();

  /** Whether a Kotlin file can use a function that is added to a type. */
  private canCall(file: string, symbol: SymbolNode, name: string): boolean {
    const given = this.importsOf(file).get(name);
    if (pathOf(symbol).length > 1) {
      const owner = this.memberOf.get(symbol.id);
      if (given?.path.at(-2) === (owner?.name === 'Companion' ? 'Companion' : owner?.name)) return true;
      for (const known of this.classesAround(this.place.source)) if (owner && (this.isKindOf(known, owner) || this.companionsOf(known).includes(owner))) return true;
      return false;
    }
    const space = this.spaceOf(symbol.filePath, symbol.startLine);
    return this.kotlinSpaces(file).has(space) || (given !== undefined && this.facts.get(file)!.imports.some(item => item.alias === name && item.path.slice(0, -1).join('.') === space));
  }

  /** The package of a Kotlin file, and those that it takes everything from. */
  private kotlinSpaces(file: string): Set<string> {
    let known = this.seenFrom.get(file);
    if (!known) {
      const { imports, packages } = this.facts.get(file)!;
      this.seenFrom.set(file, known = new Set([packages[0] ?? '', ...imports.filter(item => item.all).map(item => item.path.join('.'))]));
    }
    return known;
  }

  /** Reads names as they are where a symbol stands. */
  private from<T>(id: string, read: () => T): T {
    const symbol = this.is('csharp', 'kotlin') ? this.symbols.get(id) : undefined;
    if (!symbol) return read();
    const place = this.place;
    this.place = { file: symbol.filePath, line: symbol.startLine, source: id };
    try { return read(); } finally { this.place = place; }
  }

  private isKindOf(known: Class, target: Class, seen = new Set<Class>()): boolean {
    if (known === target) return true;
    if (seen.has(known)) return false;
    seen.add(known);
    return this.bases(known).classes.some(base => this.isKindOf(base, target, seen));
  }

  /** PHP has one rule for what a name means, with or without a path. */
  private findPhp(file: string, name: string): SymbolNode[] | 'outside' {
    const parts = name.split('\\');
    const last = parts.at(-1)!;
    const all = this.top.get(last) ?? [];
    const inSpace = (path: string[]): SymbolNode[] => {
      const space = path.slice(0, -1).join('.');
      const found = all.filter(symbol => this.spaceOf(symbol.filePath, symbol.startLine) === space);
      const own = found.filter(symbol => symbol.filePath === file);
      return own.length ? own : found;
    };
    if (parts[0] === '') { const found = inSpace(parts.slice(1)); return found.length ? found : 'outside'; }
    const given = this.importsOf(file).get(parts[0]);
    if (given) {
      const path = [...given.path, ...parts.slice(1)];
      // `use function a\b as c` has another last name.
      const found = path.at(-1) === last ? inSpace(path) : this.findPhp(file, `\\${path.join('\\')}`);
      return found.length ? found : this.isProjectPath(file, path) ? [] : 'outside';
    }
    // `found` keeps one answer for a file, so a file with several namespaces asks for each of them.
    const spaces = this.facts.get(file)!.packages;
    const own = spaces.length > 1 && this.place.file === file ? [this.spaceOf(file, this.place.line)] : spaces;
    for (const space of own) { const found = inSpace([...space.split('.').filter(Boolean), ...parts]); if (found.length) return found; }
    return inSpace(parts);
  }

  /** The PHP namespace of a line. */
  private spaceOf(file: string, line: number): string {
    const { packages } = this.facts.get(file)!;
    if (packages.length < 2) return packages[0] ?? '';
    const starts = this.byPath.get(file)!.symbols.filter(symbol => symbol.kind === 'module' && symbol.startLine <= line);
    return starts.at(-1)?.name.replace(/\\/g, '.') ?? '';
  }

  // ── Rust's modules ───────────────────────────────────────

  /** The folder that each crate's modules are in, by the name that other crates use. */
  private crates: Map<string, string> | undefined;

  private crateNames(): Map<string, string> {
    if (this.crates) return this.crates;
    this.crates = new Map();
    const roots = new Set<string>();
    for (const file of this.facts.keys()) { const at = `/${file}`.lastIndexOf('/src/'); if (at >= 0) roots.add(file.slice(0, at)); }
    for (const root of roots) {
      const path = join(this.projectRoot, root, 'Cargo.toml');
      if (!existsSync(path)) continue;
      const text = readFileSync(path, 'utf8');
      for (const match of text.matchAll(/^\[(?:package|lib)\][^[]*?^\s*name\s*=\s*"([^"]+)"/gm)) this.crates.set(match[1].replace(/-/g, '_'), `${root ? `${root}/` : ''}src`);
    }
    return this.crates;
  }

  /** The folder that `crate` means in a file, and the modules from there to the file. */
  /** The folders where a program or library of its own starts, with the file that it starts in. */
  private programs(): Map<string, string> {
    if (this.starts) return this.starts;
    this.starts = new Map();
    for (const file of this.facts.keys()) if (/(?:^|\/)(?:lib|main)\.rs$/.test(file) && (file.endsWith('lib.rs') || !this.starts.has(folderOf(file)))) this.starts.set(folderOf(file), file);
    for (const folder of ['', ...this.folders]) {
      const path = join(this.projectRoot, folder, 'Cargo.toml');
      if (!existsSync(path)) continue;
      this.cargo.add(folder);
      for (const match of readFileSync(path, 'utf8').matchAll(/^\s*path\s*=\s*"([^"]+\.rs)"/gm)) {
        const file = posix.normalize(posix.join(folder, match[1]));
        if (this.facts.has(file) && !this.starts.has(folderOf(file))) this.starts.set(folderOf(file), file);
      }
    }
    return this.starts;
  }
  private starts: Map<string, string> | undefined;
  /** The folders with a Cargo.toml. */
  private readonly cargo = new Set<string>();

  private moduleOf(file: string): { root: string; path: string[] } {
    const known = this.modules.get(file);
    if (known) return known;
    const result = this.readModuleOf(file);
    this.modules.set(file, result);
    return result;
  }
  private readonly modules = new Map<string, { root: string; path: string[] }>();

  private readModuleOf(file: string): { root: string; path: string[] } {
    const parts = file.slice(0, file.lastIndexOf('.')).split('/');
    // `tests/all/main.rs`, and `crates/core/main.rs` when Cargo.toml names it.
    for (let size = parts.length - 1; size >= 0 && parts[size - 1] !== 'src'; size--) {
      const folder = parts.slice(0, size).join('/');
      const start = this.programs().get(folder);
      if (!start) continue;
      const path = start === file ? [] : parts.slice(size);
      if (path.at(-1) === 'mod') path.pop();
      return { root: folder, path };
    }
    this.programs();
    let top = parts.length - 2;
    // `src/runtime/tests/` is a module, and `tests/` next to Cargo.toml holds programs.
    while (top >= 0 && parts[top] !== 'src' && !(['tests', 'benches', 'examples'].includes(parts[top]) && (this.cargo.has(parts.slice(0, top).join('/')) || !parts.slice(0, top).includes('src')))) top--;
    const path = parts.slice(top + 1);
    if (path.at(-1) === 'mod' || (path.length === 1 && (['lib', 'main'].includes(path[0]) || parts[top] !== 'src'))) path.pop();
    return { root: parts.slice(0, top + 1).join('/'), path };
  }

  /** The files of `#[path = "unix.rs"] mod imp;`, by name. */
  private namedModules(file: string): Map<string, string[]> {
    const known = this.namedIn.get(file);
    if (known) return known;
    const result = new Map<string, string[]>();
    for (const [name, path] of this.facts.get(file)!.modules ?? []) {
      const target = posix.normalize(posix.join(folderOf(file), path));
      if (this.facts.has(target)) result.set(name, [...result.get(name) ?? [], target]);
    }
    for (const files of result.values()) if (files.length > 1) for (const target of files) this.standIns.set(target, files);
    this.namedIn.set(file, result);
    return result;
  }
  private readonly namedIn = new Map<string, Map<string, string[]>>();
  /** Files that take each other's place, in other kinds of build. */
  private readonly standIns = new Map<string, string[]>();

  private moduleFile(root: string, path: string[], from: string): string | undefined {
    const base = [root, ...path].filter(Boolean).join('/');
    const names = path.length ? [`${base}.rs`, `${base}/mod.rs`] : [`${base}/lib.rs`, `${base}/main.rs`, 'lib.rs', 'main.rs'];
    const start = path.length ? undefined : this.programs().get(root);
    if (start) return start;
    if (!path.length && this.moduleOf(from).root === root && !root.endsWith('src')) return from;
    return names.find(name => this.facts.has(name));
  }

  /** The file of a module path, with the names that are left: `a::Type::new` leaves the last two. */
  private module(file: string, path: string[], steps = 0): { file: string; rest: string[] } | 'outside' | undefined {
    const own = this.moduleOf(file);
    let root = own.root;
    let at: string[];
    let rest = path;
    if (path[0] === 'crate') { at = []; rest = path.slice(1); }
    else if (path[0] === 'self' || path[0] === 'super') {
      at = [...own.path];
      while (rest[0] === 'self' || rest[0] === 'super') { if (rest[0] === 'super') at.pop(); rest = rest.slice(1); }
    } else {
      const inside = this.namedModules(file).get(path[0])?.[0] ?? this.moduleFile(root, [...own.path, path[0]], file);
      const crate = this.crateNames().get(path[0]);
      // `use task::spawn` after `use crate::runtime::task`.
      const given = !inside && steps < 5 ? this.importsOf(file).get(path[0]) : undefined;
      if (given && given.path[0] !== path[0]) return this.module(file, [...given.path, ...path.slice(1)], steps + 1);
      if (inside) at = [...own.path];
      else if (crate) { root = crate; at = []; rest = path.slice(1); }
      else if (this.moduleFile(root, [path[0]], file)) at = [];
      else return path.length > 1 && !this.known.has(path[0]) ? 'outside' : { file, rest: path };
    }
    let result = this.moduleFile(root, at, file);
    while (rest.length) {
      const named = result && this.namedModules(result).get(rest[0])?.[0];
      if (named) { ({ root, path: at } = this.moduleOf(named)); at = [...at]; rest = rest.slice(1); result = named; continue; }
      const next = this.moduleFile(root, [...at, rest[0]], file);
      if (!next) break;
      at.push(rest[0]);
      rest = rest.slice(1);
      result = next;
    }
    return result ? { file: result, rest } : undefined;
  }

  /** What a name means in a module, also when the module only passes it on. */
  private findInModule(file: string, name: string, seen = new Set<string>()): SymbolNode[] | 'outside' {
    if (seen.has(file)) return [];
    seen.add(file);
    const all = (this.top.get(name) ?? []).filter(symbol => symbol.filePath === file);
    const own = all.length && this.inlineModules(file).length ? all.filter(symbol => this.isInScope(symbol)) : all;
    const items = own.filter(symbol => symbol.kind !== 'module');
    if (items.length) return items;
    const result: SymbolNode[] = [];
    let isOutside = false;
    for (const item of this.facts.get(file)!.imports) {
      if (!item.all && item.alias !== name) continue;
      const path = item.all ? [...item.path, name] : item.path;
      const place = this.module(file, path);
      if (place === 'outside') { if (!item.all) isOutside = true; continue; }
      if (place && !place.rest.length && path.length > 1) {
        // `crate::fill` can be the file fill.rs, and a function that its parent passes on.
        const parent = this.module(file, path.slice(0, -1));
        const found = parent && parent !== 'outside' && !parent.rest.length && parent.file !== place.file ? this.findInModule(parent.file, path.at(-1)!, new Set(seen)) : [];
        if (found !== 'outside') result.push(...found.filter(symbol => symbol.kind !== 'module'));
      }
      if (place && place.file === file && path.length > 1 && !item.all) {
        // `pub use inner::Inner`, where `mod inner { ... }` stands in this file, perhaps once for each kind of build.
        const around = new Set(this.byPath.get(file)!.symbols.filter(symbol => symbol.kind === 'module').map(symbol => symbol.name));
        const wanted = place.rest.filter((part, index) => index === place.rest.length - 1 || !around.has(part)).join('.');
        const inside = place.rest.length > 1 && around.has(place.rest[0]) ? (this.top.get(path.at(-1)!) ?? []).filter(symbol => symbol.filePath === file && symbol.kind !== 'module' && pathOf(symbol).join('.') === wanted) : [];
        if (inside.length) { result.push(...inside); continue; }
      }
      if (!place || !place.rest.length || (place.file === file && place.rest.length === path.length && item.alias === name)) continue;
      const found = place.rest.length > 1 ? this.memberSymbols(place.file, place.rest, seen) : this.findInModule(place.file, place.rest[0], new Set(seen));
      if (found !== 'outside') result.push(...found);
      if (found === 'outside' || !found.length || item.maybe || item.all) continue;
      // Another `use` of this name can be for another kind of build, or for one function.
      for (const other of this.facts.get(file)!.imports) {
        if (other === item || other.all || other.alias !== name || other.path.join() === item.path.join()) continue;
        const there = this.module(file, other.path);
        const more = there && there !== 'outside' && there.file !== file && there.rest.length === 1 ? this.findInModule(there.file, there.rest[0], new Set(seen)) : [];
        for (const symbol of more === 'outside' ? [] : more) if (!found.includes(symbol)) this.addPossible(symbol.id, this.place.source || `${file}::__file__`, this.place.line || other.line);
      }
      return found;
    }
    return result.length ? [...new Set(result)] : isOutside ? 'outside' : own;
  }

  /** Modules that are written inside a file, as [first line, last line]. */
  private inlineModules(file: string): Array<[number, number]> {
    const known = this.inline.get(file);
    if (known) return known;
    const found = this.byPath.get(file)!.symbols.filter(symbol => symbol.kind === 'module' && symbol.endLine > symbol.startLine).map((symbol): [number, number] => [symbol.startLine, symbol.endLine]);
    this.inline.set(file, found);
    return found;
  }
  private readonly inline = new Map<string, Array<[number, number]>>();

  /** Whether a symbol in `mod tests { ... }` is used from there. */
  private isInScope(symbol: SymbolNode): boolean {
    if (this.place.file !== symbol.filePath) return !this.inlineModules(symbol.filePath).some(([start, end]) => start < symbol.startLine && symbol.startLine <= end);
    return this.inlineModules(symbol.filePath).every(([start, end]) => !(start < symbol.startLine && symbol.startLine <= end) || (start <= this.place.line && this.place.line <= end));
  }
  /** The use that is being followed. */
  private place = { file: '', line: 0, source: '' };

  /** `Kind::First` in a use, or a name in a module that is written inside the file. */
  private memberSymbols(file: string, path: string[], seen: Set<string>): SymbolNode[] {
    const name = path.at(-1)!;
    const found = (this.top.get(name) ?? []).filter(symbol => symbol.filePath === file);
    if (found.length || path.length > 2) return found;
    const last = this.findInModule(file, name, new Set(seen));
    if (last !== 'outside' && last.length) return last;
    // `loom::sys::count`, where loom has `use self::std::*`, and std.rs has `mod sys { ... }`.
    return this.facts.get(file)!.imports.filter(item => item.all).flatMap(item => {
      const place = this.module(file, item.path);
      if (!place || place === 'outside' || place.rest.length || place.file === file) return [];
      const ranges = this.byPath.get(place.file)!.symbols.filter(symbol => symbol.kind === 'module' && symbol.name === path[0]);
      return (this.top.get(name) ?? []).filter(symbol => symbol.filePath === place.file && ranges.some(range => range.startLine < symbol.startLine && symbol.startLine <= range.endLine));
    });
  }

  /**
   * Whether this file can use the symbol without a path. In C a function or a variable that is not
   * `static` can be declared anywhere. All else has to come by `#include`.
   */
  private canReach(symbol: SymbolNode, file: string): boolean {
    if (!this.is('cpp') || symbol.filePath === file) return true;
    const isLinked = symbol.exported && (isFunction(symbol) || symbol.kind === 'variable') && !this.macros.has(symbol.id) && C_SOURCE.test(symbol.filePath);
    return isLinked || this.includedBy(file).has(symbol.filePath) || this.isIncludedWith(file, symbol.filePath);
  }

  /** The same for what was found through a class, which can have parts in files that are not included here. */
  private isInSight(id: string, file: string): boolean {
    const symbol = this.symbols.get(id)!;
    const parts = symbol.filePath === file ? undefined : this.memberOf.get(id)?.symbols;
    if (!parts?.length) return this.canReach(symbol, file);
    // The body of `Shape::area` stands in another file than the class.
    const near = parts.filter(part => part.filePath === symbol.filePath);
    return (near.length ? near : parts).some(part => this.canReach(part, file));
  }

  /** A header can use what a file includes next to it. */
  private isIncludedWith(file: string, other: string): boolean {
    if (!this.includers) {
      this.includers = new Map();
      for (const from of this.facts.keys()) for (const to of this.includedBy(from)) { const list = this.includers.get(to); if (list) list.add(from); else this.includers.set(to, new Set([from])); }
    }
    if (C_SOURCE.test(file)) return false;
    const a = this.includers.get(file);
    const b = this.includers.get(other);
    if (!a || !b) return false;
    let found = this.together.get(file);
    if (!found) this.together.set(file, found = new Map());
    const known = found.get(other);
    if (known !== undefined) return known;
    const result = a.size < b.size ? [...a].some(item => b.has(item)) : [...b].some(item => a.has(item));
    found.set(other, result);
    return result;
  }
  private includers: Map<string, Set<string>> | undefined;
  private readonly together = new Map<string, Map<string, boolean>>();

  /** The files that the `#include` lines of a file name. */
  private includesOf(file: string): string[] {
    if (!this.endings.size) for (const path of this.facts.keys()) { const name = path.slice(path.lastIndexOf('/') + 1); const list = this.endings.get(name); if (list) list.push(path); else this.endings.set(name, [path]); }
    const result = new Set<string>();
    for (const text of this.facts.get(file)!.includes ?? []) {
      const path = text.slice(1).trim();
      const beside = posix.join(folderOf(file), path);
      if (text[0] === '"' && this.facts.has(beside)) { result.add(beside); continue; }
      if (text[0] === '<' && C_HEADERS.test(path)) continue;
      const end = `/${posix.normalize(path).replace(/^(?:\.\.\/)+/, '')}`;
      const found = (this.endings.get(end.slice(end.lastIndexOf('/') + 1)) ?? []).filter(other => `/${other}`.endsWith(end));
      // Of several headers with this name, the one that shares most folders with this file.
      const shared = found.map(other => { const [a, b] = [file.split('/'), other.split('/')]; let size = 0; while (size < a.length && a[size] === b[size]) size++; return size; });
      const most = Math.max(...shared);
      found.forEach((other, index) => { if (shared[index] === most && other !== file) result.add(other); });
    }
    return [...result];
  }
  private readonly endings = new Map<string, string[]>();

  /** The files that a C file includes, also through others. */
  private includedBy(file: string): Set<string> {
    const known = this.included.get(file);
    if (known) return known;
    const result = new Set<string>();
    this.included.set(file, result);
    const waiting = [file];
    for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
      let direct = this.direct.get(next);
      if (!direct) { direct = this.includesOf(next); this.direct.set(next, direct); }
      for (const target of direct) if (!result.has(target)) { result.add(target); waiting.push(target); }
    }
    return result;
  }
  private readonly direct = new Map<string, string[]>();
  private readonly included = new Map<string, Set<string>>();

  /** When several files declare a name, the one in the same namespace or folder, if only one is. */
  private closest(file: string, symbols: SymbolNode[]): SymbolNode[] {
    if (symbols.length < 2) return symbols;
    const ids = new Set(symbols.map(symbol => pathOf(symbol).join('.')));
    // Two programs can each have a function with this name.
    const isPlain = this.is('cpp') && new Set(symbols.map(symbol => symbol.filePath)).size > 1;
    const isOne = ids.size === 1 && !isPlain && (this.is('ruby', 'cpp') || (this.is('csharp') && CLASSES.has(symbols[0].kind)));
    if (isOne) return symbols;
    const own = this.facts.get(file)!.packages;
    const same = symbols.filter(symbol => this.facts.get(symbol.filePath)!.packages.some(item => own.includes(item)));
    if (new Set(same.map(symbol => symbol.filePath)).size === 1) return same;
    const near = (same.length ? same : symbols).filter(symbol => folderOf(symbol.filePath) === folderOf(file));
    return new Set(near.map(symbol => symbol.filePath)).size === 1 ? near : [];
  }

  /** Whether all of these are modules that are written inside the file. */
  private areModules(file: string, names: string[]): boolean {
    return names.every(name => (this.top.get(name) ?? []).some(symbol => symbol.kind === 'module' && symbol.filePath === file));
  }

  private isProjectPath(file: string, path: string[]): boolean {
    if (this.is('go')) return false;
    if (this.is('rust')) { const place = this.module(file, path); return place !== undefined && place !== 'outside' && (place.file !== file || !place.rest.length || (path.length > 1 && this.areModules(file, place.rest))); }
    if (this.packages.has(path.join('.')) || this.packages.has(path.slice(0, -1).join('.'))) return true;
    return this.is('mojo') ? this.filesNamed(path.slice(0, 1), file).size > 0 : false;
  }

  /** Ruby looks for a name in the module that the use stands in, then in the one around that, and so on. */
  private findInside(file: string, path: string[]): SymbolNode[] {
    const around = this.place.file === file ? this.place.source.slice(this.place.source.indexOf('::') + 2).split('.') : [];
    const all = (this.top.get(path.at(-1)!) ?? []).map(symbol => ({ symbol, path: pathOf(symbol).join('.') }));
    for (let size = around.length; size >= 0; size--) {
      const wanted = [...around.slice(0, size), ...path].join('.');
      const found = all.filter(item => item.path === wanted).map(item => item.symbol);
      if (found.length) return found;
    }
    return [];
  }

  /** The symbols at the end of `a.b.C`. */
  private findPath(file: string, path: string[]): SymbolNode[] {
    const name = path.at(-1)!;
    const before = path.slice(0, -1);
    if (this.is('ruby')) { const found = this.findInside(file, path); if (found.length) return found; }
    if (this.is('csharp')) return this.findCSharpPath(file, path);
    if (this.is('kotlin')) return path.length > 1 ? this.kotlinAny(file, path) : this.findKotlinPath(file, path);
    if (this.is('rust')) {
      const place = this.module(file, path);
      if (!place || place === 'outside' || !place.rest.length) return [];
      const found = place.rest.length > 1 ? this.memberSymbols(place.file, place.rest, new Set()) : this.find(place.file, place.rest[0]);
      return found === 'outside' ? [] : found;
    }
    if (this.is('mojo')) return this.findMojoPath(file, path);
    const candidates = (this.top.get(name) ?? []).filter(symbol => this.canReach(symbol, file));
    if (!candidates.length) return [];
    if (!before.length) return this.closest(file, candidates);
    const files = this.filesNamed(before, file);
    const exact = candidates.filter(symbol => files.has(symbol.filePath));
    // `import shop.Tag` means the class of that package, and not one inside another class.
    const plain = this.is('java', 'kotlin', 'csharp') ? exact.filter(symbol => pathOf(symbol).length === 1) : [];
    if (exact.length) return plain.length ? plain : exact;
    // `Outer.Inner`, and what a Rust module passes on with `pub use`.
    const nested = candidates.filter(symbol => pathOf(symbol).at(-2) === before.at(-1));
    if (nested.length || !this.is('cpp') || !this.packages.has(before.at(-1)!)) return nested;
    // A macro can open a namespace, and then the names in it look as if they were outside.
    return this.closest(file, candidates.filter(symbol => pathOf(symbol).length === 1 && (symbol.filePath === file || this.includedBy(file).has(symbol.filePath))));
  }

  /** `from shapes import Square`, where the package can itself have taken Square from another file. */
  private findMojoPath(file: string, path: string[], seen = new Set<string>()): SymbolNode[] {
    const name = path.at(-1)!;
    const key = `${file} ${path.join('.')}`;
    if (seen.has(key) || seen.size > 50) return [];
    seen.add(key);
    const files = path.length > 1 ? this.filesNamed(path.slice(0, -1), file) : new Set([file]);
    const own = (this.top.get(name) ?? []).filter(symbol => files.has(symbol.filePath));
    if (own.length) return this.closest(file, own);
    for (const other of files) {
      const given = this.importsOf(other).get(name);
      const all = this.facts.get(other)!.imports.filter(item => item.all);
      for (const next of given ? [given.path] : all.map(item => [...item.path, name])) {
        const found = this.findMojoPath(other, next, seen);
        if (found.length) return found;
      }
    }
    return [];
  }

  private classesNamed(file: string, path: string[]): Class[] {
    if (this.is('php')) {
      const symbols = this.find(file, path.join('\\'));
      return symbols === 'outside' ? [] : [...new Set(symbols.flatMap(symbol => this.classOfSymbol.get(symbol.id) ?? []))];
    }
    const name = path.at(-1)!;
    if (this.is('cpp') && path[0] === 'std') return [];
    const list = this.classes.get(name);
    const aliased = path.length === 1 ? this.importsOf(file).get(name) : undefined;
    if (!list && !aliased) return [];
    let symbols: SymbolNode[] | 'outside';
    if (path.length > 1) {
      const files = this.is('go', 'dart') ? this.importsOf(file).get(path[0]) : undefined;
      symbols = files ? (this.top.get(name) ?? []).filter(symbol => this.filesOf(file, files).has(symbol.filePath)) : this.findPath(file, path);
      if (!symbols.length && !files) {
        const head = this.importsOf(file).get(path[0]);
        if (head) symbols = this.findPath(file, [...head.path, ...path.slice(1)]);
      }
    } else symbols = this.find(file, name);
    if (symbols === 'outside') return [];
    return [...new Set(symbols.flatMap(symbol => this.classOfSymbol.get(symbol.id) ?? []))];
  }

  // ── Values ───────────────────────────────────────────────

  private type(file: string, type: NamedType, depth = 0): Value[] {
    const [name, ...parts] = type;
    if (!name || depth > 8) return [];
    if (name === '=>') return [{ kind: 'result', file, type: parts[0] ?? [''] }];
    // `T extends Closeable` has what Closeable has, and is a class of this project as well when Closeable is not from here.
    if (name === '?' && !parts.length) return [];
    if (name === '?') { const known = this.type(file, parts[0], depth + 1); return known.every(value => value.kind === 'outside') ? [] : known; }
    if (['[]', '{}', '()'].includes(name)) return [{ kind: 'holder', file, name, parts }];
    const path = name.split('.');
    const found = this.classesNamed(file, path);
    if (found.length) {
      return found.flatMap((known): Value[] => {
        const alias = known.symbols.find(symbol => symbol.kind === 'type_alias');
        const given = alias && this.facts.get(alias.filePath)!.results[alias.id];
        if (given?.[0] === 'typed' && given[1][0] !== known.name && !known.members.size) return this.type(alias!.filePath, given[1], depth + 1);
        return [{ kind: 'object', of: known }];
      });
    }
    const added = this.addedTo(name);
    if (this.language.plain.has(name)) return added.length ? added.map(of => ({ kind: 'object', of })) : [{ kind: 'outside' }];
    if (this.language.self.has(name)) return [];
    if (this.is('php') && this.find(file, path.join('\\')) === 'outside') return [{ kind: 'outside' }];
    // A type parameter such as T can be anything.
    if (!parts.length && (/^[A-Z][A-Z\d]?$/.test(name) || this.classes.has(path.at(-1)!))) return [];
    if (parts.length) return [{ kind: 'holder', file, name, parts }];
    return added.length ? added.map(of => ({ kind: 'object', of })) : /^T[A-Z]/.test(name) ? [] : [{ kind: 'outside' }];
  }

  private value(file: string, chain: Chain): Value[] {
    const known = this.values.get(chain);
    if (known) return known;
    if (this.active.has(chain) || this.active.size > MAX_DEPTH) return [];
    this.active.add(chain);
    try {
      const result = this.orUnknown(() => unique(this.computeValue(file, chain)), []);
      this.values.set(chain, result);
      return result;
    } finally { this.active.delete(chain); }
  }

  /** One value that can't be followed is not known. It must not stop the reading of a whole project. */
  private orUnknown<T>(read: () => T, unknown: T): T {
    try { return read(); } catch { this.failed++; return unknown; }
  }
  private failed = 0;

  private computeValue(file: string, chain: Chain): Value[] {
    switch (chain[0]) {
      case 'basic': return [{ kind: 'outside' }];
      case 'typed': return this.type(file, chain[1]);
      case 'any': return chain[1].flatMap(item => this.value(file, item));
      case 'given': return this.givenValue(file, chain[1], chain[2], chain[3], chain[4]);
      case 'implied': return this.value(file, chain[1]).flatMap((value): Value[] => value.kind === 'object' ? [{ kind: 'class', of: value.of }] : []);
      case 'argument': return this.takenBy(file, chain[1], chain[2], chain[3]).flatMap((value): Value[] => value.kind === 'object' ? [{ kind: 'class', of: value.of }] : value.kind === 'holder' ? [value] : []);
      case 'self': {
        for (const block of chain[2] ?? []) { const own = this.value(file, block); if (own.length) return own; }
        const receivers = this.is('kotlin') ? this.receiversOf(chain[1]) : [];
        if (receivers.length) return this.from(chain[1], () => receivers.flatMap(name => this.type(file, [name])));
        const known = this.around(chain[1]);
        const also = this.alsoAround(chain[1]);
        if (known && also.length) return [known, ...also].map(of => ({ kind: 'object' as const, of }));
        return known ? [{ kind: this.isOnClass(chain[1]) ? 'class' : 'object', of: known }] : [];
      }
      case 'parent': {
        const known = this.around(chain[1]);
        return known ? this.bases(known).classes.map(of => ({ kind: 'object' as const, of })) : [];
      }
      case 'name': return this.nameValue(file, chain[1], chain[2], chain[3]);
      case 'member': return this.value(file, chain[1]).flatMap(object => this.memberValue(file, object, chain[2]));
      case 'call': {
        const callee = chain[1];
        // `fun name(x: String) = apply { ... }` gives the object itself.
        if (this.is('kotlin') && (callee[0] === 'member' ? callee[2] : callee[1]) === 'apply' && !(this.known.has('apply') && this.quietly(() => this.targets(file, callee, true, chain[2]))?.size)) return callee[0] === 'member' ? this.value(file, callee[1]) : callee[0] === 'name' && callee[2] ? this.value(file, callee[3] ? ['self', callee[2], callee[3]] : ['self', callee[2]]) : [];
        const called = callee[0] === 'member' ? this.value(file, callee[1]).flatMap(object => {
          let values = object.kind === 'object' && this.isOnlyAdded(object.of, callee[2], chain[2]) ? [] : this.memberValue(file, object, callee[2], true, chain[2]);
          if (this.is('csharp', 'kotlin') && (object.kind === 'outside' || !values.length) && !(this.is('kotlin') ? KOTLIN_NAMES : DOTNET_NAMES).has(callee[2])) { const added = this.addedMethods(file, object, callee[2], chain[2]); if (added.length === 1) values = [{ kind: 'functions', symbols: added }]; }
          // What `static` and `$this` mean depends on the object.
          const isSame = (object.kind === 'object' || object.kind === 'class') && values.some(value => value.kind === 'functions' && value.symbols.some(symbol => this.givesItself(symbol)));
          return isSame ? [...values.filter(value => value.kind !== 'functions'), { kind: 'class' as const, of: object.of }] : values;
        }) : this.value(file, callee);
        if (chain[3]) {
          const given = chain[3];
          const isGeneric = called.some(value => value.kind === 'functions' && value.symbols.some(symbol => this.overloadsOf(symbol, chain[2]!).some(([, , , result]) => result?.[0] === 'typed' && /^T(?:[A-Z]\w*)?$/.test(result[1][0]) && !result[1][1])));
          const isOutside = called.every(value => value.kind === 'outside') && callee[0] === 'member' && /^(?:Get(?:Required)?Service|GetComponent(?:InChildren|InParent)?|Resolve|Deserialize\w*|CreateInstance|GetCustomAttribute|Get)$/.test(callee[2]);
          if (isGeneric || isOutside) return this.type(file, given);
        }
        return called.flatMap((value): Value[] => {
          if (value.kind === 'functions') return this.language.calledByName && value.symbols.some(symbol => symbol.kind === 'property') ? this.results(value.symbols) : this.results(value.symbols, chain[2]);
          // A Ruby method can give a class, and only `new` makes an object of it.
          if (value.kind === 'class') return this.is('ruby') ? [value] : [{ kind: 'object', of: value.of }];
          if (value.kind === 'result') return this.type(value.file, value.type);
          // In a language where a name alone calls, the value is already the result.
          return this.language.calledByName || value.kind === 'holder' || (value.kind === 'object' && callee[0] === 'member') ? [value] : [];
        });
      }
      case 'make': return this.value(file, chain[1]).map(value => value.kind === 'class' ? { kind: 'object', of: value.of } : value);
      case 'list': return [{ kind: 'holder', file, name: '[]', parts: [] }];
      case 'item': return chain[1][0] === 'list' ? chain[1][1].flatMap(item => this.value(file, item)) : this.value(file, chain[1]).flatMap((value): Value[] => {
        if (value.kind === 'holder') return value.parts.length ? this.type(value.file, this.itemOf(value)) : [];
        if (value.kind === 'outside' && this.is('kotlin')) return [value];
        if (value.kind !== 'object') return [];
        // `type byName []*User`
        const held = this.aliasOf(value.of);
        if (held?.kind === 'holder' && held.parts.length) return this.type(held.file, this.itemOf(held));
        if (this.is('csharp', 'swift')) return this.fieldsOf(value.of, '[]').flatMap(field => this.value(field.file, field.chain));
        if (!this.is('cpp')) return this.is('rust') ? [value] : [];
        const own = this.membersOf(value.of, 'operator[]');
        return own.length ? this.results(own) : [value];
      });
      case 'part':
        // `for (key, user) in users`
        if (chain[1][0] === 'item') {
          const maps = this.value(file, chain[1][1]).filter(value => value.kind === 'holder' && value.parts.length === 2 && /(?:Map|Dictionary|\{\})$/.test(value.name)) as Array<Value & { kind: 'holder' }>;
          if (maps.length) return maps.flatMap(map => this.type(map.file, map.parts[chain[2]] ?? ['']));
        }
        return this.value(file, chain[1]).flatMap((value): Value[] => {
        if (value.kind !== 'holder' || value.name !== '()') return chain[2] === 0 ? [value] : [{ kind: 'outside' }];
        return value.parts[chain[2]] ? this.type(value.file, value.parts[chain[2]]) : [];
      });
      default: return [];
    }
  }

  /** What a Swift function, or the struct that it makes, takes with this label. */
  private takenBy(file: string, callee: Chain, label: string, at: number): Value[] {
    return this.value(file, callee).flatMap((value): Value[] => {
      const symbols = value.kind === 'functions' ? value.symbols : value.kind === 'class' ? this.language.constructors.has('init') ? this.membersOf(value.of, 'init') : [] : [];
      const found = symbols.flatMap(symbol => {
        const list = this.facts.get(symbol.filePath)!.takes?.[symbol.id] ?? [];
        const takes = label ? list.filter(item => item[0] === label) : list[at]?.[0] === '' ? [list[at]] : list.filter(item => item[0] === '').slice(0, 1);
        return takes.flatMap(item => this.type(symbol.filePath, item[1]));
      });
      return found.length || value.kind !== 'class' ? found : label ? this.fieldsOf(value.of, label).flatMap(field => this.value(field.file, field.chain)) : [];
    });
  }

  /** What `this` or `it` is in the block after a call: `user.apply { ... }`, `users.forEach { ... }`. */
  private givenValue(file: string, callee: Chain, which: 'this' | 'it', size?: number, first?: Chain): Value[] {
    const name = callee[0] === 'member' ? callee[2] : callee[0] === 'name' ? callee[1] : '';
    if (callee[0] === 'typed') return this.blockValue(file, callee[1][0], which, () => []);
    const objects = callee[0] === 'member' ? this.value(file, callee[1]) : callee[0] === 'name' && callee[2] ? this.value(file, callee[3] ? ['self', callee[2], callee[3]] : ['self', callee[2]]) : [];
    const own = this.known.has(name) ? [...this.quietly(() => this.targets(file, callee, true, size)) ?? []].map(id => this.symbols.get(id)!).filter(isFunction) : [];
    if (own.length && this.is('swift')) return own.flatMap(symbol => {
      const text = this.facts.get(symbol.filePath)!.takes?.[symbol.id]?.at(-1)?.[2];
      const type = text && /^(?:\w+ )*?\( (?:_ )?(?:\w+ : )?([\w.]+(?: \. \w+)*)(?: <.*>)? \)/.exec(text)?.[1].replace(/ /g, '');
      return type && type.length > 1 ? this.type(symbol.filePath, [type]) : [];
    });
    if (own.length) return own.flatMap(symbol => {
      const types = this.overloadsOf(symbol, size ?? 1).map(([, , types]) => types.split(',').at(-1)!);
      return this.from(symbol.id, () => [...new Set(types)].flatMap(type => this.blockValue(symbol.filePath, type, which, name => this.receiversOf(symbol.id).includes(name) ? objects : [])));
    });
    if (which === 'this') return ['apply', 'run'].includes(name) ? objects : name === 'with' && first ? this.value(file, first) : [];
    if (['let', 'also', 'takeIf', 'takeUnless', 'use'].includes(name)) return objects;
    return objects.flatMap(object => object.kind === 'holder' && object.parts.length === 1 && EACH.has(name) ? this.type(object.file, object.parts[0]) : object.kind === 'outside' ? [object] : []);
  }

  /** `User.(Order) -> Unit`, or the name of a `typealias` for it. */
  private blockValue(file: string, type: string, which: 'this' | 'it', generic: (name: string) => Value[], depth = 0): Value[] {
    if (!type.includes('->')) {
      const found = depth < 4 ? this.find(file, /^(?:(?:crossinline|noinline|suspend) )?(\w+)/.exec(type)?.[1] ?? '') : 'outside';
      return found === 'outside' ? [] : found.filter(symbol => symbol.kind === 'type_alias').slice(0, 1).flatMap(symbol => (this.facts.get(symbol.filePath)!.overloads?.[symbol.id] ?? []).flatMap(([, , text]) => this.blockValue(symbol.filePath, text, which, () => [], depth + 1)));
    }
    const pattern = which === 'this' ? /^(?:\w+ )*?([\w.]+(?: \. \w+)*)(?: <.*>)? \. \( .*\) ->/ : /^(?:\w+ )*?(?:[\w. ]+ \. )?\( (?:\w+ : )?([\w.]+(?: \. \w+)*)(?: <.*>)? \) ->/;
    const name = pattern.exec(type)?.[1].replace(/ /g, '');
    return !name ? [] : /^[A-Z]$/.test(name) ? generic(name) : this.type(file, [name]);
  }

  /** Reads what a use means without keeping the possible uses. */
  private quietly<T>(read: () => T): T {
    const { possible } = this;
    this.possible = new Map();
    try { return read(); } finally { this.possible = possible; }
  }

  private givesItself(symbol: SymbolNode): boolean {
    const given = this.facts.get(symbol.filePath)?.results[symbol.id];
    return given?.[0] === 'typed' ? ['static', '$this', 'Self'].includes(given[1][0]) : given?.[0] === 'self';
  }

  private aliasOf(known: Class): Value | undefined {
    const alias = known.symbols.find(symbol => symbol.kind === 'type_alias');
    const given = alias && this.facts.get(alias.filePath)!.results[alias.id];
    return given?.[0] === 'typed' && given[1][0] !== known.name ? this.type(alias!.filePath, given[1])[0] : undefined;
  }

  private itemOf(value: Value & { kind: 'holder' }): NamedType {
    // `Result<Value, Error>` holds the first, and a map the last.
    return /(?:^|\.)(?:Result|Either|Try|expected)$/.test(value.name) ? value.parts[0] : value.parts.at(-1)!;
  }

  /** The class that a symbol is, or belongs to. */
  private around(id: string): Class | undefined {
    for (let at = id; at.includes('::'); at = at.slice(0, at.lastIndexOf('.'))) {
      const known = this.classOfSymbol.get(at) ?? this.memberOf.get(at);
      if (known) return known;
      if (at.lastIndexOf('.') < at.indexOf('::')) break;
    }
    return undefined;
  }

  /** What `self` also is, by `extension Shape where Self: Named`. */
  private alsoAround(id: string): Class[] {
    if (!this.is('swift')) return [];
    const file = id.slice(0, id.indexOf('::'));
    return (this.facts.get(file)?.also?.[id] ?? []).flatMap(type => this.classesNamed(file, type[0].split('.')));
  }

  /** In Ruby `self` in the body of a class, or in `def self.name`, is the class and not one of its objects. */
  private isOnClass(id: string): boolean {
    return this.is('ruby') && (this.classOfSymbol.has(id) || this.symbols.get(id)?.name.startsWith('self.') === true);
  }

  private results(symbols: SymbolNode[], size?: number): Value[] {
    return symbols.flatMap((symbol): Value[] => {
      if (this.is('dart') && symbol.scope && symbol.name.split('.')[0] === symbol.scope) {
        const made = this.memberOf.get(symbol.id);
        if (made) return [{ kind: 'object', of: made }];
      }
      const given = (size !== undefined && this.overloadsOf(symbol, size)[0]?.[3]) || this.facts.get(symbol.filePath)?.results[symbol.id];
      if (!given) return [];
      if (given[0] === 'typed' && this.language.self.has(given[1][0])) {
        const own = this.memberOf.get(symbol.id);
        return own ? [{ kind: 'object', of: own }] : [];
      }
      return this.from(symbol.id, () => this.value(symbol.filePath, given));
    });
  }

  private symbolValue(symbols: SymbolNode[]): Value[] {
    const result: Value[] = [];
    if (this.is('rust') && symbols.length && symbols.every(symbol => symbol.kind === 'module')) return [];
    const functions = symbols.filter(symbol => symbol.kind === 'function' || symbol.kind === 'method');
    if (functions.length) {
      const own = this.language.calledByName ? this.results(functions) : [];
      result.push(...own.length ? own : [{ kind: 'functions' as const, symbols: functions }]);
    }
    for (const symbol of symbols) {
      const known = this.classOfSymbol.get(symbol.id);
      if (known) result.push({ kind: 'class', of: known });
      else if (!functions.includes(symbol)) result.push(...this.results([symbol]));
    }
    return result;
  }

  /** Inside a class its name, or that of a parent, means the class, and not the constructor with the same name. */
  private isConstructor(known: Class, name: string): boolean {
    return this.is('cpp', 'java', 'csharp', 'dart') && this.membersOf(known, name).some(symbol => this.memberOf.get(symbol.id)?.name === name);
  }

  /** The macro makes the body of `TEST_F(Fixture, Name) {...}` a function of that class, or of one that extends it. */
  private isInFixture(file: string, inside: string, name: string): boolean {
    if (!this.fixtures.has(inside)) return false;
    // Only a function outside the class can be taken for the one in it.
    const other = this.find(file, name);
    if (other !== 'outside' && other.length && !other.some(symbol => symbol.kind === 'function')) return false;
    for (const fixture of this.fixtures.get(inside) ?? []) {
      const found = this.find(file, fixture);
      const classes = found === 'outside' ? [] : found.flatMap(symbol => this.classOfSymbol.get(symbol.id) ?? []);
      if (classes.some(known => !this.isConstructor(known, name) && this.membersOf(known, name).length || this.fieldsOf(known, name).length)) return true;
    }
    return false;
  }

  private nameValue(file: string, name: string, inside?: string, blocks?: Chain[]): Value[] {
    for (const block of blocks ?? []) for (const object of this.value(file, block)) {
      if (object.kind === 'object' && (this.membersOf(object.of, name).length || this.fieldsOf(object.of, name).length)) return this.memberValue(file, object, name);
    }
    if (inside) {
      for (const known of this.classesAround(inside)) {
        if ((!this.isConstructor(known, name) && this.membersOf(known, name, this.isOnClass(inside)).length) || this.fieldsOf(known, name).length) return this.memberValue(file, { kind: this.isOnClass(inside) ? 'class' : 'object', of: known }, name);
      }
    }
    if (this.fixtures.size && this.isInFixture(file, inside ?? this.place.source, name)) return [];
    if (this.is('cpp') && name === 'std') return [{ kind: 'outside' }];
    const found = this.find(file, name);
    if (found === 'outside') return [{ kind: 'outside' }];
    const isModule = this.is('rust', 'cpp') && found.length > 0 && found.every(symbol => symbol.kind === 'module');
    if (found.length && !isModule) return this.symbolValue(found);
    if (isModule && this.is('cpp')) return [{ kind: 'path', path: [name] }];
    const given = this.importsOf(file).get(name);
    if (given && this.is('rust')) return this.isProjectPath(file, given.path) ? [{ kind: 'path', path: given.path }] : [{ kind: 'outside' }];
    if (given) {
      const files = this.filesOf(file, given);
      return files.size || this.isProjectPath(file, given.path) ? [{ kind: 'path', path: given.path, files }] : [{ kind: 'outside' }];
    }
    if (this.is('rust') && (isModule || ['crate', 'super'].includes(name) || this.isProjectPath(file, [name]))) return [{ kind: 'path', path: [name] }];
    if (this.is('csharp')) { const space = this.spacesAround(file).find(around => around && this.packages.has(`${around}.${name}`)); if (space) return [{ kind: 'path', path: [...space.split('.'), name] }]; }
    if (this.packages.has(name) || (this.is('mojo') && this.filesNamed([name], file).size)) return [{ kind: 'path', path: [name] }];
    if (this.language.plain.has(name) || this.outsideClasses.has(name)) return this.outsideClasses.has(name) ? [{ kind: 'object', of: this.outsideClasses.get(name)! }] : [{ kind: 'outside' }];
    return [];
  }

  private memberValue(file: string, object: Value, name: string, isCalled = false, size?: number): Value[] {
    if (object.kind === 'outside') return [object];
    if (object.kind === 'holder') {
      if (object.name === '()') return [];
      if (['enumerate', 'withIndex', 'enumerated', 'indexed'].includes(name) && object.parts.length) return [{ kind: 'holder', file: object.file, name: '[]', parts: [['()', ['int'], this.itemOf(object)]] }];
      if (this.isPointer(object)) {
        const inner = this.type(object.file, object.parts.at(-1)!).flatMap(value => this.memberValue(file, value, name, isCalled));
        if (inner.length) return inner;
      }
      const given = this.addedTo(object.name).filter(of => this.membersOf(of, name).length || this.fieldsOf(of, name).length).flatMap(of => this.memberValue(file, { kind: 'object', of }, name, isCalled));
      if (given.length) return given;
      // What comes out of an `Option<T>` is a T, also when nobody knows what T is.
      const isOut = /^(?:unwrap|expect)$/.test(name) && object.parts.length > 0 && /(?:^|\.)(?:Option|Result)$/.test(object.name);
      if (GIVES_SAME.has(name) && !isOut) return [object, ...(GIVES_ITEM.has(name) && object.parts.length ? this.type(object.file, this.itemOf(object)) : [])];
      return GIVES_ITEM.has(name) && object.parts.length ? this.type(object.file, this.itemOf(object)) : [];
    }
    if (object.kind === 'path') {
      const symbols = this.inPath(file, object, name);
      if (symbols.length && !(this.is('rust') && symbols.every(symbol => symbol.kind === 'module'))) return this.symbolValue(symbols);
      const path = [...object.path, name];
      return symbols.length || this.isProjectPath(file, path) || (!this.is('rust') && this.filesNamed(path, file).size) ? [{ kind: 'path', path }] : [];
    }
    if (object.kind !== 'object' && object.kind !== 'class') return [];
    if (name === 'class' && object.kind === 'object' && this.is('ruby')) return [{ kind: 'class', of: object.of }];
    // `Outer.this`
    if (name === 'this' && object.kind === 'class') return [{ kind: 'object', of: object.of }];
    const members = this.chosen(this.fitting(this.membersOf(object.of, name, object.kind === 'class'), object.of, name, isCalled), object.of, name, size);
    // Kotlin's `user.name` is the property, also when there is a function `name()`.
    const isProperty = this.is('kotlin') && !isCalled && (!members.length || members.every(isFunction));
    const fields = members.some(isFunction) && !isProperty ? [] : this.fieldsOf(object.of, name);
    if (isProperty && members.length && fields.length) members.length = 0;
    const typed = fields.flatMap(field => this.from(object.of.symbols.find(symbol => symbol.filePath === field.file)?.id ?? '', () => this.value(field.file, field.chain)));
    if (members.length) {
      const own = this.symbolValue(members);
      return own.length ? own : typed;
    }
    if (typed.length) return typed;
    const inner = this.behindArrow(object.of).filter(value => value.kind === 'object' && value.of !== object.of);
    if (inner.length) return inner.flatMap(value => this.memberValue(file, value, name, isCalled));
    if (object.kind === 'class' && name === 'default' && this.is('rust')) return [{ kind: 'object', of: object.of }];
    // `clone()` and the like give the same object.
    return ['clone', 'copy', 'apply', 'also', 'copyWith', 'borrow', 'as_ref', 'as_mut', 'to_owned', 'get', 'dup', 'freeze', 'itself', 'tap'].includes(name) ? [{ kind: 'object', of: object.of }] : [];
  }

  /** What a C++ class with its own `->` leads to. */
  private behindArrow(known: Class): Value[] { return this.is('cpp') ? this.results(this.membersOf(known, 'operator->')) : []; }

  /** `Rc<User>` and `std::unique_ptr<User>` have the members of what they hold. */
  private isPointer(value: Value & { kind: 'holder' }): boolean {
    return /(?:^|\.)(?:Rc|Arc|Box|Ref|RefMut|MutexGuard|Cow|Pin|unique_ptr|shared_ptr|weak_ptr|observer_ptr|Lazy|LazyLock|Future|FutureOr|Task|ValueTask|CompletableFuture)$/.test(value.name) && value.parts.length > 0;
  }

  private inPath(file: string, { path, files }: Value & { kind: 'path' }, name: string): SymbolNode[] {
    if (files?.size) {
      const found = (this.top.get(name) ?? []).filter(symbol => files.has(symbol.filePath));
      if (found.length || this.is('go', 'dart')) return found;
    }
    return this.findPath(file, [...path, name]);
  }

  // ── Members ──────────────────────────────────────────────

  private membersOf(known: Class, name: string, isOnClass = false): SymbolNode[] {
    if (isOnClass && this.is('ruby')) return this.classMembers(known, name);
    if (!this.isPlaced || this.finding || !known.bases.length) return this.findMembers(known, name, new Set());
    let all = this.inherited.get(known);
    if (!all) this.inherited.set(known, all = new Map());
    let found = all.get(name);
    if (!found) all.set(name, found = this.findMembers(known, name, new Set()));
    return found;
  }
  private readonly inherited = new Map<Class, Map<string, SymbolNode[]>>();

  private findMembers(known: Class, name: string, seen: Set<Class>): SymbolNode[] {
    if (seen.has(known)) return [];
    seen.add(known);
    const own = known.members.get(name) ?? (this.is('ruby') ? known.members.get(`@${name}`) : undefined);
    if (own) {
      // In Rust another file can add a trait's method with the same name. The type's own comes first.
      const near = this.is('rust') ? own.filter(symbol => known.files.has(symbol.filePath)) : own;
      return near.length ? near : own;
    }
    for (const base of [...this.companionsOf(known), ...this.bases(known).classes]) {
      const found = this.findMembers(base, name, seen);
      if (found.length) return found;
    }
    return [];
  }

  /** What can be called on a Ruby class: `def self.name`, what it takes with `extend`, and the functions of a module. */
  private classMembers(known: Class, name: string, seen = new Set<Class>()): SymbolNode[] {
    if (seen.has(known)) return [];
    seen.add(known);
    const own = (name[0] === '@' ? known.members.get(name) : undefined) ?? known.members.get(`self.${name}`) ?? known.members.get(`@${name}`) ?? (/^[A-Z]/.test(name) ? known.members.get(name) : undefined);
    if (own) return own;
    for (const { file, type } of known.extended) for (const module of this.classesNamed(file, type[0].split('.'))) {
      const found = this.membersOf(module, name);
      if (found.length) return found;
    }
    for (const base of this.bases(known).classes) {
      const found = this.classMembers(base, name, seen);
      if (found.length) return found;
    }
    return known.symbols.some(symbol => symbol.kind === 'module') ? known.members.get(name) ?? [] : [];
  }

  private fieldsOf(known: Class, name: string, seen = new Set<Class>()): Array<{ file: string; chain: Chain }> {
    if (seen.has(known)) return [];
    seen.add(known);
    const own = known.fields.get(name) ?? (this.is('ruby') ? known.fields.get(`@${name}`) : undefined);
    if (own) return own;
    for (const base of [...this.companionsOf(known), ...this.bases(known).classes]) {
      const found = this.fieldsOf(base, name, seen);
      if (found.length) return found;
    }
    return [];
  }

  /** A field and a method can share a name. Brackets after it tell which one is meant. */
  private fitting(members: SymbolNode[], known: Class, name: string, isCalled: boolean): SymbolNode[] {
    if (!members.some(isFunction)) return members;
    const others = members.filter(symbol => !isFunction(symbol));
    if (isCalled) return others.length < members.length ? members.filter(isFunction) : members;
    if (others.length) return others;
    // In Java `Supplier<User> made = () -> ...` is a field, and is found as a function.
    return this.fieldsOf(known, name).length && !this.language.calledByName ? members.filter(symbol => this.language.overloads && !this.facts.get(symbol.filePath)!.overloads?.[symbol.id]) : members;
  }

  private overloadsOf(symbol: SymbolNode, size: number): Overload[] {
    return (this.facts.get(symbol.filePath)!.overloads?.[symbol.id] ?? []).filter(([least, most]) => least <= size && size <= most);
  }

  private takes(symbol: SymbolNode, size: number | undefined): boolean {
    return size === undefined || !this.facts.get(symbol.filePath)!.overloads?.[symbol.id] || this.overloadsOf(symbol, size).length > 0;
  }

  /** The function that runs can be the one of a parent, when the class has another one with the same name. */
  private chosen(members: SymbolNode[], known: Class, name: string, size: number | undefined, isUse = false): SymbolNode[] {
    if (size === undefined || !this.language.overloads || !members.some(isFunction)) return members;
    const fit = members.filter(symbol => this.takes(symbol, size));
    if (fit.length && !isUse) return fit;
    const types = new Set(fit.flatMap(symbol => this.overloadsOf(symbol, size).map(item => item[2])));
    let inherited: SymbolNode[] = [];
    const seen = new Set<Class>();
    const waiting = [known];
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      if (seen.has(next)) continue;
      seen.add(next);
      waiting.push(...this.bases(next).classes);
      const other = (next.members.get(name) ?? []).filter(symbol => isFunction(symbol) && !members.includes(symbol) && this.takes(symbol, size));
      if (!other.length) continue;
      if (!fit.length) { inherited = other; break; }
      // Both take this many values, and the types tell them apart.
      for (const symbol of other) if (this.overloadsOf(symbol, size).some(item => !types.has(item[2]))) this.addPossible(symbol.id, this.place.source, this.place.line);
    }
    if (!fit.length && !inherited.length && /^(?:GetType|ToString|Equals|GetHashCode|toString|equals|hashCode)$/.test(name)) return [];
    return fit.length ? fit : inherited.length ? inherited : members;
  }

  private addDerived(known: Class, name: string, result: Set<string>, size?: number): void {
    if (!this.derived.get(known)?.size) return;
    const key = size === undefined ? name : `${name} ${size}`;
    let all = this.derivedMembers.get(known);
    if (!all) this.derivedMembers.set(known, all = new Map());
    let found = this.isPlaced && !this.finding ? all.get(key) : undefined;
    if (!found) { found = new Set(); this.findDerived(known, name, found, size, new Set()); all.set(key, found); }
    for (const id of found) result.add(id);
  }
  private readonly derivedMembers = new Map<Class, Map<string, Set<string>>>();

  private findDerived(known: Class, name: string, result: Set<string>, size: number | undefined, seen: Set<Class>): void {
    if (seen.has(known)) return;
    seen.add(known);
    for (const child of this.derived.get(known) ?? []) {
      for (const symbol of child.members.get(name) ?? []) if (this.takes(symbol, size)) result.add(symbol.id);
      // A Swift type can get what one protocol asks for from another base.
      if (this.is('swift') && !child.members.has(name)) for (const base of this.bases(child).classes) if (base !== known && !this.isKindOf(known, base)) for (const symbol of this.membersOf(base, name)) result.add(symbol.id);
      this.findDerived(child, name, result, size, seen);
    }
  }

  // ── Links ────────────────────────────────────────────────

  /** The symbols that a use refers to, or undefined when that is not known. */
  private targets(file: string, chain: Chain, isCalled: boolean, size?: number): Set<string> | undefined {
    const result = new Set<string>();
    if (chain[0] === 'maybe') {
      const name = chain[1][1] as string;
      for (const id of this.known.has(name) ? this.targets(file, chain[1], isCalled, size) ?? [] : []) this.addPossible(id, this.place.source, this.place.line);
      return result;
    }
    if (chain[0] === 'parent' || chain[0] === 'self') {
      // `new Shape() {...}` and `object : Shape {...}`
      if (chain[0] === 'self' && !isCalled && this.symbols.get(chain[1])?.name.startsWith('<anonymous:')) result.add(chain[1]);
      // `super(...)` and `this(...)` in a constructor run another one.
      const own = isCalled ? this.around(chain[1]) : undefined;
      for (const known of !own ? [] : chain[0] === 'self' ? [own] : this.bases(own).classes) {
        for (const name of [known.name, ...this.language.constructors]) for (const symbol of (this.is('php', 'ruby', 'swift', 'r') ? this.membersOf(known, name) : known.members.get(name)) ?? []) if (isFunction(symbol)) result.add(symbol.id);
      }
      return result;
    }
    if (chain[0] === 'name') {
      const name = chain[1];
      for (const block of chain[3] ?? []) for (const object of this.value(file, block)) {
        if (object.kind !== 'object') continue;
        this.addMember(object.of, name, result, true, isCalled, size);
        if (result.size || this.fieldsOf(object.of, name).length) return result;
      }
      if (chain[2]) {
        for (const known of this.classesAround(chain[2])) {
          if (isCalled && this.isOnlyAdded(known, name, size, true)) continue;
          const members = this.isConstructor(known, name) ? [] : this.chosen(this.fitting(this.membersOf(known, name, this.isOnClass(chain[2])), known, name, isCalled), known, name, size, true);
          for (const symbol of members) result.add(symbol.id);
          if (members.length) { this.addDerived(known, this.isOnClass(chain[2]) ? `self.${name}` : name, result, size); return result; }
          if (this.fieldsOf(known, name).length) return result;
        }
      }
      if (this.fixtures.size && this.isInFixture(file, chain[2] ?? this.place.source, name)) return undefined;
      const found = this.find(file, name);
      if (found === 'outside') return result;
      const usable = this.is('kotlin') && isCalled && found.some(symbol => this.isAdded(symbol)) ? this.fittingHere(found, chain[2] ?? this.place.source, size, (chain[3] ?? []).flatMap(block => this.value(file, block)).flatMap(value => value.kind === 'object' ? [value.of] : [])) : found;
      for (const symbol of usable) result.add(symbol.id);
      if (found.length) return result;
      return this.nameValue(file, name, chain[2], chain[3]).length || !this.known.has(lastOf(name)) ? result : undefined;
    }
    if (chain[0] === 'label' && this.is('go')) {
      // `Names{first: 1}` has a field of a struct, or a constant as the key of a map.
      const found = this.known.has(chain[2]) ? this.find(file, chain[2]) : [];
      if (found === 'outside' || !found.length) return result;
      const types = this.value(file, chain[1]).flatMap(value => value.kind === 'class' ? value.of.symbols : []);
      if (!types.length) return undefined;
      if (types.some(symbol => symbol.kind === 'type_alias')) for (const symbol of found) result.add(symbol.id);
      return result;
    }
    if (chain[0] === 'label') {
      for (const value of this.known.has(chain[2]) ? this.value(file, chain[1]) : []) if (value.kind === 'class' && !this.membersOf(value.of, 'init').length) this.addMember(value.of, chain[2], result, false, false);
      return result;
    }
    if (chain[0] !== 'member') return result;
    const name = chain[2];
    if (!this.known.has(name) && !(this.is('ruby') && (this.known.has(`@${name}`) || this.known.has(name.replace(/=$/, ''))))) return result;
    const objects = this.value(file, chain[1]);
    let isUnsure = !objects.length;
    for (const object of objects) {
      if (object.kind === 'outside') { this.addToOutside(name); continue; }
      if (object.kind === 'path') {
        const symbols = this.inPath(file, object, name);
        for (const symbol of symbols) result.add(symbol.id);
        if (!symbols.length) isUnsure = true;
        continue;
      }
      if (object.kind === 'holder') {
        const inner = this.isPointer(object) ? this.type(object.file, object.parts.at(-1)!) : [];
        for (const value of inner) if (value.kind === 'object') this.addMember(value.of, name, result, false, isCalled, size);
        for (const extended of this.addedTo(object.name)) this.addMember(extended, name, result, false, isCalled, size);
        if (!result.size) this.addToOutside(name);
        continue;
      }
      if (object.kind !== 'object' && object.kind !== 'class') { isUnsure = true; continue; }
      if (isCalled && this.isOnlyAdded(object.of, name, size)) { isUnsure = true; continue; }
      if (!this.addMember(object.of, name, result, chain[1][0] !== 'parent' && !(this.is('cpp') && object.kind === 'class'), isCalled, size, object.kind === 'class')) isUnsure = true;
    }
    if (this.is('csharp', 'kotlin')) {
      if ((isCalled || this.is('kotlin')) && !result.size) {
        const added = this.addedTargets(file, objects, name, size);
        if (added) return added;
      }
      // In `WriteState == WriteState.Start` the second name is a property, and the type with the same name.
      for (const object of objects) if (object.kind === 'object' && result.size && chain[1][0] === 'name' && chain[1][1] === object.of.name && object.of.symbols[0]?.kind === 'enum') result.add(object.of.symbols[0].id);
    }
    return !result.size && isUnsure ? undefined : result;
  }

  /** `convert { ... }` in a function of RawArgument means the `convert` of that type. */
  private fittingHere(found: SymbolNode[], source: string, size: number | undefined, blocks: Class[]): SymbolNode[] {
    const objects = [...blocks, ...this.classesAround(source)];
    const receivers = this.receiversOf(source);
    const fit = found.filter(symbol => this.takes(symbol, size) && this.receiversOf(symbol.id).every(name => {
      const target = this.receiverOf(symbol, name);
      return target ? objects.some(known => this.isKindOf(known, target)) : /^(?:[A-Z]|T\w*|Any)$/.test(name) || receivers.includes(name);
    }));
    const plain = fit.filter(symbol => !this.isAdded(symbol));
    if (fit.length) return plain.length && plain.length < fit.length ? fit.filter(symbol => this.isAdded(symbol)) : fit;
    // A block such as `apply { ... }` has an object of its own.
    for (const symbol of found) this.addPossible(symbol.id, this.place.source, this.place.line);
    return [];
  }

  /** Whether Kotlin's `path.resolve()` means `fun Path.resolve()`, because every `resolve` of the class itself takes other values. */
  private isOnlyAdded(known: Class, name: string, size: number | undefined, isInside = false, seen = new Set<Class>()): boolean {
    if (!this.is('kotlin') || size === undefined || !this.added.has(name)) return false;
    if (seen.has(known)) return true;
    seen.add(known);
    if (known.members.get(name)?.some(symbol => (isInside || !this.isAdded(symbol)) && (!isFunction(symbol) || this.takes(symbol, size)))) return false;
    return [...this.companionsOf(known), ...this.bases(known).classes].every(base => this.isOnlyAdded(base, name, size, isInside, seen));
  }

  /** What `value.Name()` runs when no class of the value has it. */
  private addedTargets(file: string, objects: Value[], name: string, size: number | undefined): Set<string> | undefined {
    if (!this.added.has(name) || objects.some(object => object.kind === 'class' || object.kind === 'path')) return undefined;
    const known = objects.filter(object => object.kind === 'object' || object.kind === 'outside' || object.kind === 'holder');
    const found = new Set((known.length ? known : [undefined]).flatMap(object => this.addedMethods(file, object, name, size)).map(symbol => symbol.id));
    // .NET has methods with these names on its own types, and those come first.
    if (known.length && (found.size === 1 || known.every(object => object.kind === 'object')) && !((this.is('kotlin') ? KOTLIN_NAMES : DOTNET_NAMES).has(name) && known.some(object => object.kind !== 'object'))) return found.size ? found : undefined;
    for (const id of found) this.addPossible(id, this.place.source, this.place.line);
    return undefined;
  }

  private addMember(known: Class, name: string, result: Set<string>, withDerived: boolean, isCalled: boolean, size?: number, isOnClass = false): boolean {
    const all = this.membersOf(known, name, isOnClass);
    // `user.name = x` where name comes from `attr_accessor`.
    if (!all.length && name.endsWith('=') && this.is('ruby')) return this.addMember(known, name.slice(0, -1), result, withDerived, isCalled, size, isOnClass);
    for (const inner of all.length ? [] : this.behindArrow(known)) {
      for (const symbol of this.membersOf(known, 'operator->')) result.add(symbol.id);
      if (inner.kind === 'object' && inner.of !== known) return this.addMember(inner.of, name, result, withDerived, isCalled, size);
    }
    const members = this.chosen(this.fitting(all, known, name, isCalled), known, name, size, true);
    if (all.length && !members.length) return true;
    for (const symbol of members) result.add(symbol.id);
    if (withDerived && (members.length || !this.is('csharp', 'kotlin'))) {
      this.addDerived(known, isOnClass && this.is('ruby') ? `self.${name}` : name, result, size);
      for (const type of this.maybeDerived.get(known) ?? []) for (const symbol of type.members.get(name) ?? []) this.addPossible(symbol.id, known.symbols[0].id, symbol.startLine);
    }
    return members.length > 0 || this.fieldsOf(known, name).length > 0 || (!known.symbols.length);
  }

  /** The class before the dot in `fun User.greet()`, which can have another name in a `typealias`. */
  private receiverClasses(file: string, name: string): Class[] {
    const given = this.type(file, [name]).flatMap(value => value.kind === 'object' ? [value.of] : []);
    return given.length ? given : this.classesNamed(file, name.split('.'));
  }

  private classesAround(source: string): Class[] {
    const known = this.classesIn.get(source);
    if (known) return known;
    const result = new Set<Class>();
    // What `fun User.greet()` is added to can ask for the classes around it again.
    this.classesIn.set(source, []);
    for (let at = source; ; at = at.slice(0, at.lastIndexOf('.'))) {
      const symbol = this.is('kotlin') ? this.symbols.get(at) : undefined;
      if (symbol) for (const name of this.receiversOf(at)) for (const item of this.from(at, () => this.receiverClasses(symbol.filePath, name))) result.add(item);
      const own = this.classOfSymbol.get(at) ?? this.memberOf.get(at);
      if (own) result.add(own);
      for (const other of this.alsoAround(at)) result.add(other);
      if (at.lastIndexOf('.') < at.indexOf('::')) break;
    }
    const list = [...result];
    // This is not complete before every member has its class, or while a name is looked up that can be the one in `fun User.greet()`.
    if (this.isPlaced && !this.finding) this.classesIn.set(source, list); else this.classesIn.delete(source);
    return list;
  }
  private isPlaced = false;
  private finding = 0;
  private readonly classesIn = new Map<string, Class[]>();

  run(): { added: number; possible: number; failed: number } {
    this.placeMembers();
    this.found.clear();
    this.receiverClass.clear();
    this.isPlaced = true;
    this.indexDerived();
    let added = 0;
    for (const file of this.files) {
      const facts = this.facts.get(file.filePath)!;
      for (const [id, line] of facts.open) this.addPossible(id, `${file.filePath}::__file__`, line);
      const links: SymbolEdge[] = [];
      for (const [source, line, chain, isCalled, size] of facts.uses) {
        this.place = { file: file.filePath, line, source };
        if (chain[0] === 'joined') { this.addJoined(chain[1], source, line); continue; }
        if (chain[0] === 'member' && chain[2][0] === '*') { this.addAny(file.filePath, chain[1], chain[2].slice(1), source, line); continue; }
        const targets = this.orUnknown(() => this.targets(file.filePath, chain, isCalled, size), undefined);
        if (!targets) {
          this.addPossible(`name ${chain[0] === 'member' || chain[0] === 'label' ? chain[2] : lastOf(chain[1] as string)}`, source, line);
          continue;
        }
        const found = this.withConstructors(targets, isCalled);
        if (this.is('cpp') && found.size) {
          const far = [...found].filter(id => !this.isInSight(id, file.filePath));
          for (const id of far) { found.delete(id); this.addPossible(id, source, line); }
        }
        if (this.partial.size) for (const id of [...found]) {
          if (this.is('cpp') && this.partial.has(id)) this.addBodies(id, found, source, line);
          // `list.total()` uses the extension that has `total`.
          const own = this.is('dart') ? this.memberOf.get(id)?.symbols[0] : undefined;
          if (own && this.partial.has(own.id)) found.add(own.id);
        }
        for (const target of found) {
          if (this.is('rust')) for (const twin of this.twinsOf(target)) if (!found.has(twin)) this.addPossible(twin, source, line);
          if (target === source || (this.is('go') && this.memberOf.has(source) && this.memberOf.get(source) === this.classOfSymbol.get(target))) continue;
          const kind = this.symbols.get(target)!.kind;
          links.push({ source, target, kind: isCalled ? 'calls' : CLASSES.has(kind) ? 'references-type' : 'references', filePath: file.filePath, line });
        }
      }
      for (const [id] of Object.entries(facts.classes)) this.addBaseLinks(id, links);
      if (this.is('rust')) {
        // `use shape::Kind::*` uses Kind.
        for (const item of facts.imports) {
          const place = item.path.length > 1 ? this.module(file.filePath, item.all ? item.path : item.path.slice(0, -1)) : undefined;
          const found = place && place !== 'outside' && place.rest.length === 1 ? this.findInModule(place.file, place.rest[0]) : [];
          for (const { id, kind } of found === 'outside' ? [] : found) if (CLASSES.has(kind)) links.push({ source: `${file.filePath}::__file__`, target: id, kind: 'references-type', filePath: file.filePath, line: item.line });
        }
      }
      if (this.is('kotlin', 'java')) {
        // `import shop.Names.first` uses Names.
        for (const item of facts.imports) for (let size = item.all ? item.path.length : item.path.length - 1; size > 1 && this.classes.has(item.path[size - 1]); size--) {
          const path = item.path.slice(0, size);
          const found = this.is('kotlin') ? this.findKotlinPath(file.filePath, path) : this.findPath(file.filePath, path);
          for (const { id, kind } of found) if (this.classOfSymbol.has(id)) links.push({ source: `${file.filePath}::__file__`, target: id, kind: CLASSES.has(kind) ? 'references-type' : 'references', filePath: file.filePath, line: item.line });
        }
      }
      // These were made from a name alone.
      file.edges = file.edges.filter(edge => !['calls', 'references'].includes(edge.kind));
      const pairs = new Set(file.edges.map(edge => `${edge.source}\n${edge.target}`));
      for (const link of links.sort((a, b) => rank(a) - rank(b) || a.line - b.line)) {
        const key = `${link.source}\n${link.target}`;
        if (pairs.has(key)) continue;
        pairs.add(key);
        file.edges.push(link);
        added++;
      }
    }
    for (const list of this.classes.values()) for (const known of list) { this.openMembers(known); this.openInherited(known); }
    for (const known of this.outsideClasses.values()) this.openInherited(known);
    if (this.is('go')) this.openTested();
    return { added, possible: this.markPossible(), failed: this.failed };
  }

  /** A function that a header declares has its body in a C file, or in one C file for each system. */
  private addBodies(id: string, found: Set<string>, source: string, line: number): void {
    const symbol = this.symbols.get(id)!;
    const path = pathOf(symbol).join('.');
    const bodies = (this.byName.get(symbol.name) ?? []).filter(other => other.id !== id && isFunction(other) && other.exported && !this.partial.has(other.id) && !this.macros.has(other.id) && C_SOURCE.test(other.filePath) && pathOf(other).join('.') === path);
    const near = bodies.length > 1 ? bodies.filter(other => this.includedBy(other.filePath).has(symbol.filePath)) : bodies;
    if (near.length === 1) found.add(near[0].id);
    else for (const other of near.length ? near : bodies) this.addPossible(other.id, source, line);
  }
  private readonly partial = new Set<string>();
  private readonly fixtures = new Map<string, string[]>();

  /** In Rust, the same class or method in a file next to this one, such as `trace_mock.rs`: each kind of build can have its own. */
  private twinsOf(id: string): string[] {
    const known = this.twins.get(id);
    if (known) return known;
    const symbol = this.symbols.get(id)!;
    const path = pathOf(symbol).join('.');
    const folder = folderOf(symbol.filePath);
    const files = this.standIns.get(symbol.filePath);
    const isLoose = !path.includes('.') && !CLASSES.has(symbol.kind);
    const result = isLoose && !files ? [] : (this.byName.get(symbol.name) ?? []).filter(other => {
      if (other.filePath === symbol.filePath || pathOf(other).join('.') !== path) return false;
      if (files?.includes(other.filePath)) return true;
      if (isLoose || other.kind !== symbol.kind) return false;
      const there = folderOf(other.filePath);
      return there === folder || there.startsWith(`${folder}/`) || folder.startsWith(`${there}/`);
    }).map(other => other.id);
    this.twins.set(id, result);
    return result;
  }
  private readonly byName = new Map<string, SymbolNode[]>();
  private readonly twins = new Map<string, string[]>();

  /** `X(...)` and `new X` run the constructor of X as well. */
  private withConstructors(targets: Set<string>, isCalled: boolean): Set<string> {
    if (!this.language.constructors.size && !this.is('java', 'cpp', 'csharp', 'dart', 'kotlin')) return targets;
    for (const id of [...targets]) {
      const known = this.classOfSymbol.get(id);
      if (!known) continue;
      for (const name of [known.name, ...this.language.constructors]) for (const symbol of (this.is('php', 'ruby', 'swift', 'r') ? this.membersOf(known, name) : known.members.get(name)) ?? []) if (!this.classOfSymbol.has(symbol.id)) { if (isCalled) targets.add(symbol.id); else this.addPossible(symbol.id, id, symbol.startLine); }
    }
    return targets;
  }

  private addBaseLinks(id: string, links: SymbolEdge[]): void {
    const symbol = this.symbols.get(id);
    const known = this.classOfSymbol.get(id);
    if (!symbol || !known || known.symbols[0]?.id !== id) return;
    for (const base of this.bases(known).classes) for (const target of base.symbols.slice(0, 1)) {
      if (target.id !== id) links.push({ source: id, target: target.id, kind: 'inherits', filePath: symbol.filePath, line: symbol.startLine });
    }
  }

  /** A base from outside the project may call any method it knows of. */
  private openMembers(known: Class): void {
    if (!this.hasOutsideBase(known)) return;
    for (const list of known.members.values()) for (const symbol of list) this.addPossible(symbol.id, known.symbols[0].id, symbol.startLine);
  }

  /** A method that another class has its own version of can't go without that one. */
  private openInherited(known: Class): void {
    for (const base of this.bases(known).classes) for (const [name, symbols] of base.members) {
      const own = base === known ? undefined : known.members.get(name)?.find(isFunction);
      if (own) for (const symbol of symbols) if (isFunction(symbol)) {
        this.addPossible(symbol.id, own.id, own.startLine);
        // Without its own version the class may not fit its base any more.
        this.addPossible(own.id, symbol.id, symbol.startLine);
      }
    }
  }

  /** Depwire doesn't read Go's test files, and they can use what their package keeps to itself. */
  private openTested(): void {
    const folders = new Map<string, ParsedFile[]>();
    for (const file of this.files) { const list = folders.get(folderOf(file.filePath)); if (list) list.push(file); else folders.set(folderOf(file.filePath), [file]); }
    for (const [folder, files] of folders) {
      let tests: string[] = [];
      try { tests = readdirSync(join(this.projectRoot, folder)).filter(name => name.endsWith('_test.go')).sort(); } catch { continue; }
      for (const test of tests) {
        let text = '';
        try { text = readFileSync(join(this.projectRoot, folder, test), 'utf8'); } catch { continue; }
        const seen = new Map<string, number>();
        text.split('\n').forEach((line, index) => { for (const [word] of line.replace(/\/\/.*/, '').matchAll(/[A-Za-z_]\w*/g)) if (this.known.has(word) && !seen.has(word)) seen.set(word, index + 1); });
        for (const file of files) for (const symbol of file.symbols) { const line = seen.get(pathOf(symbol).at(-1)!); if (line) this.addPossible(symbol.id, `${folder ? `${folder}/` : ''}${test}::__file__`, line); }
      }
    }
  }

  /** `uv_##name` in a macro can mean each name that is made of `uv_` and a word in the code. */
  private addJoined(parts: string[], source: string, line: number): void {
    const key = parts.join('##');
    let names = this.joined.get(key);
    if (!names) {
      if (!this.words) {
        this.words = new Set(['', ...this.language.keywords, ...this.language.plain]);
        for (const facts of this.facts.values()) for (const [, , chain] of facts.uses) if (chain[0] === 'name') this.words.add(chain[1]);
      }
      const words = this.words;
      const fits = (name: string, at: number): boolean => {
        if (at === parts.length) return !name;
        if (parts[at]) return name.startsWith(parts[at]) && fits(name.slice(parts[at].length), at + 1);
        const isPiece = (text: string): boolean => words.has(text) || /^\d+$/.test(text);
        if (at === parts.length - 1) return isPiece(name);
        for (let size = 0; size <= name.length; size++) if ((!parts[at + 1] || name.startsWith(parts[at + 1], size)) && isPiece(name.slice(0, size)) && fits(name.slice(size), at + 1)) return true;
        return false;
      };
      // A name that stands in the code by itself is no news.
      this.joined.set(key, names = [...this.known].filter(name => fits(name, 0) && (parts.some(Boolean) || !words.has(name))));
    }
    for (const name of names) this.addPossible(`name ${name}`, source, line);
  }
  private words: Set<string> | undefined;
  private readonly joined = new Map<string, string[]>();

  /** Any method of this object, or of a class above or below it, when the name is only known later. */
  private addAny(file: string, object: Chain, start: string, source: string, line: number): void {
    const objects = this.value(file, object).flatMap(value => value.kind === 'object' || value.kind === 'class' ? [value.of] : []);
    if (!objects.length && start.length > 2) for (const name of this.known) if (name.startsWith(start)) this.addPossible(`name ${name}`, source, line);
    const waiting = new Set(objects);
    for (const known of waiting) {
      for (const [name, symbols] of known.members) if (name.replace(/^self\./, '').startsWith(start)) for (const symbol of symbols) if (isFunction(symbol)) this.addPossible(symbol.id, source, line);
      for (const next of this.bases(known).classes) waiting.add(next);
    }
    const below = [...objects];
    const seen = new Set(waiting);
    for (const known of below) for (const next of this.derived.get(known) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      below.push(next);
      for (const [name, symbols] of next.members) if (name.replace(/^self\./, '').startsWith(start)) for (const symbol of symbols) if (isFunction(symbol)) this.addPossible(symbol.id, source, line);
    }
  }

  private addPossible(key: string, source: string, line: number): void {
    const list = this.possible.get(key);
    if (list) list.push({ source, line }); else this.possible.set(key, [{ source, line }]);
  }

  private markPossible(): number {
    let count = 0;
    // A possible use of `total` in `extension Sums on List<int>` is one of Sums too.
    if (this.is('dart')) for (const id of this.partial) for (const [name, members] of this.classOfSymbol.get(id)?.members ?? []) {
      for (const use of [...this.possible.get(`name ${name}`) ?? [], ...members.flatMap(member => this.possible.get(member.id) ?? [])].slice(0, MAX_POSSIBLE_USES)) this.addPossible(id, use.source, use.line);
    }
    for (const file of this.files) {
      for (const symbol of file.symbols) {
        const name = pathOf(symbol).at(-1)!.replace(/^(?:@|self\.)/, '');
        const uses = [...this.possible.get(`name ${name}`) ?? [], ...symbol.kind === 'property' ? this.possible.get(`name ${name}=`) ?? [] : [], ...this.possible.get(symbol.id) ?? []].filter(use => use.source !== symbol.id);
        if (!uses.length) continue;
        symbol.metadata = { ...symbol.metadata, possibleUses: uses.length, possibleUseSites: uses.slice(0, MAX_POSSIBLE_USES) };
        count++;
      }
    }
    return count;
  }
}

/** `Outer.Inner.name` from the id of a symbol. */
const paths = new WeakMap<SymbolNode, string[]>();
/** Headers of the C library, which a project can also have a copy of. */
const C_SOURCE = /\.(?:c|cc|cpp|cxx|c\+\+)$/i;
const C_HEADERS = /^(?:assert|complex|ctype|errno|fenv|float|inttypes|iso646|limits|locale|math|setjmp|signal|stdalign|stdarg|stdatomic|stdbool|stddef|stdint|stdio|stdlib|stdnoreturn|string|strings|tgmath|threads|time|uchar|unistd|wchar|wctype|windows|winsock2|fcntl|poll|sys\/\w+|arpa\/\w+|netinet\/\w+)\.h$|^\w+$/;

function pathOf(symbol: SymbolNode): string[] {
  let path = paths.get(symbol);
  if (!path) paths.set(symbol, path = readPath(symbol));
  return path;
}

function readPath(symbol: SymbolNode): string[] {
  const path = symbol.id.slice(symbol.id.indexOf('::') + 2);
  // Dart's `App.constructor` is named App, and Kotlin has `App.constructor:12`.
  if (!path.endsWith(symbol.name) || (symbol.scope && symbol.name.startsWith(`${symbol.scope}.`))) return path.replace(/:(?:\d+|field)$/, '').split('.');
  return path.slice(0, path.length - symbol.name.length).split('.').filter(Boolean).concat(symbol.name);
}

/** `C` in PHP's `\\A\\B\\C`. */
function lastOf(name: string): string { return name.slice(name.lastIndexOf('\\') + 1); }

/** When one symbol uses another in several ways, the first of these is its link. */
function rank(link: SymbolEdge): number { return link.kind === 'inherits' ? 0 : link.kind === 'calls' ? 1 : 2; }

function isFunction(symbol: SymbolNode): boolean { return symbol.kind === 'function' || symbol.kind === 'method'; }

function folderOf(file: string): string {
  const slash = file.lastIndexOf('/');
  return slash < 0 ? '' : file.slice(0, slash);
}

function unique(values: Value[]): Value[] {
  if (values.length < 2) return values;
  const seen = new Set<unknown>();
  return values.filter(value => {
    const key = value.kind === 'object' || value.kind === 'class' ? `${value.kind} ${value.of.symbols[0]?.id ?? value.of.name}` : value.kind === 'outside' ? 'outside' : value;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
