import { findMacroWords, hideCppWraps } from './c-macros.js';
import type { SymbolNode } from './types.js';
import type { Chain, ClassFacts, NamedType, Overload, TokenFacts } from './token-model.js';
import type { TokenLanguage } from './token-languages.js';
import { readPhpDoc, type PhpDoc } from './php-doc.js';
import { hideDirectives } from './csharp-directives.js';
import { tokenize, type Token } from './tokens.js';

const UNKNOWN: Chain = ['unknown'];
const BASIC: Chain = ['basic'];
const PLAIN_TYPES: Record<string, string[]> = { csharp: ['string', 'int', 'double'], dart: ['String', 'int', 'double'], kotlin: ['String', 'Int', 'Double'], swift: ['String', 'Int', 'Double'] };
/** A value that took more steps than this is not followed. */
const OPERATORS = /^(?:<<=?|>>=?|[=!<>+\-*/%|&^]=|\+\+|--|[=<>+\-*/%|&^](?![&|]))/;
const DART_NAMES = new Set(['get', 'set', 'show', 'hide', 'part', 'library', 'of', 'import', 'export', 'external', 'required']);
const MAX_STEPS = 12;
/** PHP types that leave open what is meant. A comment often says it. */
const LOOSE = new Set(['', '[]', 'array', 'iterable', 'mixed', 'object', 'callable', 'self', '.Closure', 'Closure', '.Traversable', '.Generator', '.Iterator']);
const CLASSES = new Set(['class', 'interface', 'enum', 'type_alias', 'module']);
const OWNERS = new Set(['function', 'method', ...CLASSES]);
/** Words before a type that say nothing about it. */
const TYPE_PREFIXES = new Set(['mut', 'dyn', 'impl', 'const', 'final', 'in', 'out', 'inout', 'ref', 'some', 'any', 'borrowed', 'owned', 'struct', 'enum',
  'class', 'union', 'typename', 'volatile', 'readonly', 'required', 'covariant', 'late', 'params', 'scoped', 'suspend', 'vararg', 'noinline', 'crossinline',
  'unowned', 'weak', 'indirect', 'restrict', 'lent', 'consuming', 'borrowing', 'sending', 'static', 'extern', 'inline', 'register']);
/** What can stand before the type or the name in a declaration. */
/** Attributes that Rust itself has. */
const RUST_ATTRIBUTES = new Set(['allow', 'automatically_derived', 'bench', 'cfg', 'cold', 'default', 'deny', 'deprecated', 'doc', 'expect', 'export_name', 'feature', 'forbid', 'global_allocator', 'ignore', 'inline', 'link', 'link_name', 'link_section', 'macro_export', 'macro_use', 'must_use', 'no_main', 'no_mangle', 'no_std', 'non_exhaustive', 'panic_handler', 'path', 'proc_macro', 'proc_macro_attribute', 'proc_macro_derive', 'recursion_limit', 'repr', 'rustfmt', 'clippy', 'should_panic', 'target_feature', 'test', 'track_caller', 'used', 'warn']);
const MODIFIERS = new Set([...TYPE_PREFIXES, 'public', 'private', 'protected', 'internal', 'static', 'abstract', 'virtual', 'override', 'sealed', 'async', 'extern',
  'partial', 'unsafe', 'new', 'default', 'synchronized', 'native', 'transient', 'strictfp', 'explicit', 'friend', 'constexpr', 'consteval', 'constinit', 'mutable',
  'external', 'factory', 'var', 'val', 'let', 'open', 'lateinit', 'inline', 'pub', 'fileprivate', 'lazy', 'event', 'fixed', 'thread_local', 'operator', 'implicit']);
/** Annotations that do not hand the symbol to anyone. */
const QUIET_MARKS = new Set(`Override Deprecated SuppressWarnings SafeVarargs FunctionalInterface Nullable NonNull NotNull Nonnull CheckReturnValue
  CanIgnoreReturnValue VisibleForTesting GuardedBy Suppress JvmStatic JvmField JvmOverloads JvmName JvmSuppressWildcards Throws PublishedApi OptIn Volatile
  Synchronized Transient override deprecated immutable protected visibleForTesting optionalTypeArgs pragma mustCallSuper nonVirtual internal sealed
  discardableResult available inlinable usableFromInline inline escaping autoclosure MainActor Sendable frozen dynamicMemberLookup derive allow warn deny
  expect must_use cfg cfg_attr doc cold track_caller non_exhaustive repr automatically_derived Obsolete MethodImpl Conditional DebuggerDisplay
  DebuggerStepThrough EditorBrowsable SuppressMessage Pure ReturnTypeWillChange Attribute AllowDynamicProperties SensitiveParameter always_inline nodebug
  staticmethod value fieldwise_init register_passable parameter NotThreadSafe ThreadSafe Immutable Serializable Flags StructLayout`.trim().split(/\s+/));
/** Members that give what an outside wrapper or list holds. */
const ENDINGS = new Set([';', ',', ')', ']', '}', '?', '??', '?:', '{', 'else', '||', ':']);

interface Owner { symbol: SymbolNode; name: number; start: number; end: number; body: number; marks: string[] }
interface Stream { tokens: Token[]; pairs: Int32Array; opens: Int32Array }
interface Step { chain: Chain; end: number }

/** Reads what a file says about its names. `symbols` are the ones that the parser of the language found. */
export function collectTokenFacts(source: string, filePath: string, symbols: SymbolNode[], language: TokenLanguage): TokenFacts {
  return new Collector(source, filePath, symbols, language).run();
}

/** Kotlin's words that are names where no other word follows. */
const SOFT = new Set('out abstract annotation companion const crossinline data enum expect external final infix inline inner internal lateinit noinline open operator override private protected public reified sealed suspend tailrec vararg actual'.split(' '));
/** Functions of Kotlin's library whose block has no `this` of its own. */
const GIVES_IT = new Set(`let also takeIf takeUnless use forEach map mapNotNull flatMap filter filterNot filterNotNull any all none count first firstOrNull last lastOrNull find findLast single
  singleOrNull sortedBy sortedByDescending sortBy minBy maxBy minByOrNull maxByOrNull sumBy sumOf associate associateBy associateWith groupBy partition joinToString onEach takeWhile dropWhile
  removeAll removeIf retainAll indexOfFirst indexOfLast forEachIndexed mapIndexed fold reduce lazy repeat synchronized require check requireNotNull checkNotNull distinctBy getOrPut getOrElse ifEmpty`.split(/\s+/));

class Collector {
  private readonly facts: TokenFacts;
  private tokens: Token[];
  private pairs: Int32Array;
  private opens: Int32Array = new Int32Array();
  private readonly owners: Owner[] = [];
  /** Owners around the current place, the innermost last. */
  private readonly around: Owner[] = [];
  private names = new Map<string, Chain>();
  /** What a name was before the current block changed it. */
  private undo: Array<[string, Chain | undefined]> = [];
  /** Names that a token declares, found before the token is reached. */
  private declared = new Map<number, Chain | (() => Chain)>();
  /** Where a name that is declared from the first index on is gone: after the second. */
  private scopes = new Map<number, number>();
  /** In Kotlin, by the brace that opens a block: the call that the block is given to. */
  private calls = new Map<number, { callee: Chain; size?: number; first?: Chain }>();
  /** The blocks that name what they are given. */
  private named = new Set<number>();
  private receivers: Array<{ end: number; chain: Chain }> = [];
  /** The braces of a class or function. */
  private bodies = new Set<number>();
  private active: Array<{ end: number; mark: number }> = [];
  /** From which token on a declared name can be used: in `let user = user.next()` the second one is the old one. */
  private startsAt = new Map<number, number>();
  private waiting: Array<{ at: number; name: string; value: Chain }> = [];
  /** Tokens that were read as part of something before them. */
  private done = new Set<number>();
  private readonly fileId: string;
  private inBlock = false;
  /** Words that only the preprocessor understands. They are uses, and nothing else. */
  private hidden: Token[] = [];

  constructor(source: string, filePath: string, private readonly symbols: SymbolNode[], private readonly language: TokenLanguage) {
    this.fileId = `${filePath}::__file__`;
    if (language.name === 'csharp') source = hideDirectives(source, true);
    if (language.name === 'swift') source = hideDirectives(source, true, 'swift');
    if (language.name === 'c') source = hideCppWraps(source);
    let tokens = tokenize(source, language);
    const spaces: string[] = [];
    const includes: string[] = [];
    const macros: string[] = [];
    if (language.family === 'c') {
      const made = new Map(symbols.map(symbol => [`${symbol.startLine} ${symbol.name}`, symbol.id]));
      source.split('\n').forEach((line, index) => {
        const match = /^[ \t]*#[ \t]*(?:include[ \t]*(["<][^">\n]+)|define[ \t]+(\w+))/.exec(line);
        const id = match?.[2] && made.get(`${index + 1} ${match[2]}`);
        if (match?.[1]) includes.push(match[1]); else if (id) macros.push(id);
      });
      // `#define LIBRARY_BEGIN namespace library { namespace detail {`
      for (const [line] of source.matchAll(/^[ \t]*#[ \t]*define\b.*\bnamespace\b.*$/gm)) for (const match of line.matchAll(/\bnamespace\s+(\w+)/g)) spaces.push(match[1]);
      const words = new Set(findMacroWords(source).map(([start]) => start));
      if (words.size) {
        this.hidden = tokens.filter(token => words.has(token.at));
        tokens = tokens.filter(token => !words.has(token.at));
      }
    }
    const modules = language.name === 'rust' ? [...source.matchAll(/\bpath\s*=\s*"([^"\n]+)"\s*\)?\s*\]\s*(?:#\[[^\]\n]*\]\s*)*(?:pub(?:\([^)\n]*\))?\s+)?mod\s+(\w+)\s*;/g)].map(([, path, name]): [string, string] => [name, path]) : [];
    ({ tokens: this.tokens, pairs: this.pairs, opens: this.opens } = pair(tokens));
    if (language.name === 'csharp') this.findAttributes();
    if (language.name === 'rust') this.tokens.forEach((token, index) => { if (token.text === '#' && token.kind === 'mark') this.readRustAttribute(this.text(index + 1) === '!' ? index + 2 : index + 1); });
    this.facts = { language: language.family ?? language.name, imports: [], packages: spaces, classes: {}, results: {}, extensions: [], uses: [], open: [], ...macros.length && { macros }, ...includes.length && { includes }, ...modules.length && { modules } };
    // Nothing can use it, and it still does its work.
    for (const symbol of symbols) if (symbol.name === 'static_assert') this.facts.open.push([symbol.id, symbol.startLine]);
  }

  run(): TokenFacts {
    this.findBounds();
    this.findOwners();
    this.visitAll();
    return this.facts;
  }

  // ── Tokens ───────────────────────────────────────────────

  private text(index: number): string {
    const token = this.tokens[index];
    return token && token.kind !== 'text' && token.kind !== 'symbol' ? token.text : '';
  }

  private is(a: string, b?: string, c?: string, d?: string, e?: string, f?: string, g?: string, h?: string): boolean {
    const { name } = this.language;
    return name === a || name === b || name === c || name === d || name === e || name === f || name === g || name === h;
  }

  /** A word that can be a name. */
  private isName(index: number): boolean {
    const token = this.tokens[index];
    if (token?.kind !== 'word') return false;
    // Dart's `get(url)` is a call, and `get url` is not.
    // Kotlin's `data class` and `private set` are words of the language, and `data.size` and `set = 1` are names.
    if (this.is('kotlin') && SOFT.has(token.text)) return !this.isWord(index + 1) || this.tokens[index + 1].line > token.line;
    if (this.is('kotlin') && (token.text === 'get' || token.text === 'set')) {
      if (this.text(index + 1) !== '(') return !SOFT.has(this.text(index - 1));
      // `get() = 1` and `set(value) { }` belong to a property, and `get(key)` and `set(key, 1)` are calls.
      return token.text === 'get' ? this.text(index + 2) !== ')' : !['{', '='].includes(this.text(this.after(index + 1)));
    }
    if (this.is('kotlin') && ['init', 'where', 'import'].includes(token.text)) return this.text(index + 1) === '(';
    return !this.language.keywords.has(token.text) || (DART_NAMES.has(token.text) && this.is('dart') && this.text(index + 1) === '(');
  }

  private isWord(index: number): boolean { return this.tokens[index]?.kind === 'word'; }

  /** The index after the bracket that closes the one here. */
  private after(index: number): number { return this.pairs[index] > index ? this.pairs[index] + 1 : index + 1; }

  /** Whether a statement ends before this token because a new line starts. */
  private isNewLine(index: number): boolean {
    return !!this.language.lines && index > 0 && this.tokens[index]?.line > this.tokens[index - 1].line;
  }

  /** The index after `<...>` or, in Go and Mojo, `[...]`, when what is between them can only be types. */
  private afterGeneric(index: number): number {
    const text = this.text(index);
    if (text === '[' && this.is('go', 'mojo')) return this.after(index);
    if (text !== '<') return index;
    for (let at = index + 1, depth = 1; at < this.tokens.length && at < index + 120; at++) {
      const token = this.tokens[at];
      const mark = this.text(at);
      if (mark === '<') depth++;
      else if (mark === '>') { if (--depth === 0) return at + 1; }
      else if (mark === '(' || mark === '[') at = this.after(at) - 1;
      else if (!(token.kind === 'word' || token.kind === 'number' || [',', '.', '::', '?', '&', '*', ':', "'", '->', '=>', '\\', '+', '=', '...', '|'].includes(mark))) return index;
    }
    return index;
  }

  // ── Types ────────────────────────────────────────────────

  private type(index: number): { type: NamedType; end: number } | undefined {
    const text = this.text(index);
    if (!text || (text[0] === '$' && this.is('php'))) return undefined;
    const { name } = this.language;
    if (["*", '&', '&&', '?', '\\', '...', '@'].includes(text)) {
      let next = index + 1;
      if (text === '@') next = this.text(next + 1) === '(' ? this.after(next + 1) : next + 1;
      if (this.text(next) === "'") next += 2;
      const inner = this.type(next);
      // `names ...string` is a list inside the function.
      return inner && text === '...' ? { type: ['[]', inner.type], end: inner.end } : inner;
    }
    if (text === "'" && name === 'rust') return this.type(index + 2);
    if (text === '[') {
      const end = this.after(index);
      if (name === 'go') {
        const item = this.type(end);
        return item && { type: ['[]', item.type], end: item.end };
      }
      const first = this.type(index + 1);
      if (!first) return undefined;
      const value = this.text(first.end) === ':' ? this.type(first.end + 1) : undefined;
      return { type: value ? ['{}', value.type] : ['[]', first.type], end: this.afterTypeMarks(end) };
    }
    if (text === '(') {
      const end = this.after(index);
      const parts: NamedType[] = [];
      for (let at = index + 1; at < end - 1;) {
        // `(name: Type)` and Go's `(name Type)`.
        if (this.isWord(at) && (this.text(at + 1) === ':' || (name === 'go' && this.isName(at) && (this.isWord(at + 1) || ['*', '[', '('].includes(this.text(at + 1)))))) at += this.text(at + 1) === ':' ? 2 : 1;
        const part = this.type(at);
        parts.push(part?.type ?? ['']);
        at = this.nextPiece(part?.end ?? at, end - 1);
      }
      if (this.text(end) === '->' || this.text(end) === '=>') {
        const result = this.type(end + 1);
        return { type: ['=>', result?.type ?? ['']], end: result?.end ?? end + 1 };
      }
      return { type: parts.length === 1 ? parts[0] : ['()', ...parts], end: this.afterTypeMarks(end) };
    }
    if (!this.isWord(index)) return undefined;
    if (name === 'go') {
      if (text === 'map' && this.text(index + 1) === '[') {
        const value = this.type(this.after(index + 1));
        return value && { type: ['{}', value.type], end: value.end };
      }
      if (text === 'chan') {
        const item = this.type(this.text(index + 1) === '<-' ? index + 2 : index + 1);
        return item && { type: ['[]', item.type], end: item.end };
      }
      if (text === 'func') {
        const end = this.after(index + 1);
        const result = this.isNewLine(end) || ['{', ',', ')'].includes(this.text(end)) ? undefined : this.type(end);
        return { type: ['=>', result?.type ?? ['']], end: result?.end ?? end };
      }
      if (text === 'struct' || text === 'interface') return { type: [''], end: this.after(index + 1) };
    }
    if ((text === 'fn' || /^Fn(?:Mut|Once)?$/.test(text)) && this.text(index + 1) === '(') {
      const end = this.after(index + 1);
      const result = this.text(end) === '->' ? this.type(end + 1) : undefined;
      return { type: ['=>', result?.type ?? ['']], end: result?.end ?? end };
    }
    if (text === 'dynamic' && this.is('csharp', 'dart') || (text === 'mixed' || text === 'object') && this.is('php')) return { type: ['?'], end: this.afterTypeMarks(index + 1) };
    if (TYPE_PREFIXES.has(text) && this.language.keywords.has(text) && !(text === 'static' && name === 'php')) return this.type(index + 1);
    if (this.language.keywords.has(text) && !this.language.plain.has(text) && !this.language.self.has(text)
      && !['unsigned', 'signed', 'decimal', 'ulong', 'ushort', 'sbyte', 'nint', 'nuint', 'dynamic'].includes(text)) return undefined;
    let end = index + 1;
    while (['unsigned', 'signed', 'long', 'short'].includes(this.text(end - 1)) && ['int', 'long', 'char', 'short', 'double'].includes(this.text(end))) end++;
    const path = [text];
    while (['.', '::', '\\'].includes(this.text(end)) && this.isWord(end + 1) && this.language.keywords.has(this.text(end + 1)) === false) {
      path.push(this.text(end + 1));
      end += 2;
    }
    // `Outer.@Nullable Inner`
    while (this.is('java') && this.text(end) === '.' && this.text(end + 1) === '@' && this.isWord(end + 3)) { path.push(this.text(end + 3)); end += 4; }
    const bound = path.length === 1 && this.bounds.get(text)?.find(item => item.start <= index && index <= item.end);
    if (bound) return { type: ['?', bound.type], end: this.afterTypeMarks(end) };
    // PHP's `\\A\\B` begins with nothing before the first dot.
    if (name === 'swift' && path.length > 1 && ['Type', 'Protocol'].includes(path.at(-1)!)) path.pop();
    const type: NamedType = [name === 'php' ? path[0].replace(/\\/g, '.') : path.join('.')];
    const generic = this.afterGeneric(end);
    if (generic > end) {
      for (let at = end + 1; at < generic - 1;) {
        let part = this.type(at);
        // `Iterator<Item = User>` holds users.
        if (part && this.text(part.end) === '=') part = this.type(part.end + 1);
        if (part) type.push(part.type);
        at = this.nextPiece(part?.end ?? at, generic - 1);
      }
      end = generic;
    }
    if (this.text(end) === '|' && name === 'php') {
      const other = this.type(end + 1);
      if (other) return { type: this.language.plain.has(text) ? other.type : type, end: other.end };
    }
    if (this.text(end) === '->' && name === 'swift') {
      const result = this.type(end + 1);
      if (result) return { type: ['=>', result.type], end: result.end };
    }
    let result = type;
    const marked = this.afterTypeMarks(end);
    for (let at = end; at < marked; at++) if (this.text(at) === '[' || this.text(at) === '...') result = ['[]', result];
    return { type: result, end: marked };
  }

  /** The index after `?`, `*`, `&`, `[]` and the like, which follow a type. */
  private afterTypeMarks(index: number): number {
    const isBefore = this.language.typed === 'before';
    for (let at = index; ; at++) {
      const text = this.text(at);
      if (text === '[' && isBefore && (this.text(at + 1) === ']' || this.text(at + 1) === ',')) at = this.after(at) - 1;
      else if (!(((text === '?' || text === '!') && !this.is('c', 'cpp', 'java', 'php')) || text === '...' || (isBefore && ((text === '*' && !this.is('dart', 'java', 'php')) || (text === '&' && this.is('c', 'cpp', 'php')) || (text === '&&' && this.language.family === 'c')))
        || (text === 'const' && this.language.family === 'c'))) return at;
    }
  }

  /** The index after the next comma at this level, or the end. */
  private nextPiece(index: number, end: number): number {
    for (let at = index; at < end; at++) {
      const text = this.text(at);
      if (text === ',') return at + 1;
      if (text === '(' || text === '[' || text === '{') at = this.after(at) - 1;
      else if (text === '<') at = Math.max(at, this.afterGeneric(at) - 1);
    }
    return end;
  }

  // ── Values ───────────────────────────────────────────────

  /** The value that starts here, when nothing else is done with it. */
  private value(index: number): Chain {
    let at = index;
    while ((this.text(at) === 'clone' && this.is('php')) || ['&', '*', 'await', 'try', 'mut', 'move', 'ref', 'const', 'owned', '^', 'return', '@'].includes(this.text(at)) || (this.is('swift') && this.text(at) === '!')) {
      at++;
      if (this.text(at - 1) === 'try' && ['!', '?'].includes(this.text(at))) at++;
    }
    if (this.is('rust') && this.text(at) === 'if' && this.text(at + 1) === 'let') return this.branchValue(at + 2);
    const step = this.chain(at);
    if (!step) {
      const token = this.tokens[at];
      if (token?.text === '[' || token?.text === '{') return this.listValue(at);
      return token && (token.kind === 'number' || token.text === 'true' || token.text === 'false') ? BASIC : UNKNOWN;
    }
    const next = this.text(step.end);
    const other = this.otherValue(step.end);
    if (other) return other.length === 2 ? ['any', other] : ['any', [step.chain, ...other]];
    if ((next === 'as' && !this.is('php')) || next === 'as!') {
      const type = this.type(['?', '!'].includes(this.text(step.end + 1)) ? step.end + 2 : step.end + 1);
      return type ? ['typed', type.type] : UNKNOWN;
    }
    if (!next || ENDINGS.has(next) || this.isNewLine(step.end) || this.isWord(step.end)) return step.chain;
    return ['==', '!=', '<', '>', '<=', '&&', '!'].includes(next) ? BASIC : UNKNOWN;
  }

  /** Rust: `if let Some(user) = value { user } else { return }` */
  private branchValue(at: number): Chain {
    const close = this.after(at + 1);
    if (!/^(?:Some|Ok|Err)$/.test(this.text(at)) || this.text(at + 1) !== '(' || this.text(close) !== '=') return UNKNOWN;
    const names = this.patternNames(at + 2, close - 1);
    let open = close + 1;
    while (open < close + 60 && !['{', ';', ''].includes(this.text(open))) open = ['(', '['].includes(this.text(open)) ? this.after(open) : open + 1;
    const isSame = names.length === 1 && this.text(open) === '{' && this.text(open + 1) === this.text(names[0]) && this.text(open + 2) === '}';
    return isSame ? ['item', this.value(close + 1)] : UNKNOWN;
  }

  /** What comes after `condition ?`, or after `value ||`. */
  private otherValue(mark: number): Chain[] | undefined {
    const text = this.text(mark);
    if (text === '||' && this.is('ruby')) return [this.value(mark + 1)];
    if (text !== '?' || !this.is('ruby', 'java', 'csharp', 'cpp', 'php', 'dart', 'swift')) return undefined;
    let depth = 0;
    for (let at = mark + 1; at < this.tokens.length && at < mark + 400; at++) {
      const part = this.text(at);
      if (part === '(' || part === '[' || part === '{') at = this.after(at) - 1;
      else if (part === ')' || part === ']' || part === '}' || part === ';') return undefined;
      else if (part === '?') depth++;
      else if (part === ':' && depth-- === 0) return [this.value(mark + 1), this.value(at + 1)];
    }
    return undefined;
  }

  private listValue(index: number): Chain {
    const end = this.after(index) - 1;
    const items: Chain[] = [];
    if (this.language.typed === 'after') {
      const type = this.type(index);
      return type ? ['typed', type.type] : UNKNOWN;
    }
    for (let at = index + 1; at < end && items.length < 8; at = this.nextPiece(at, end)) {
      // `'key' => value`
      const arrow = this.is('php') && this.text(at + 1) === '=>' ? at + 2 : at;
      items.push(this.value(arrow));
    }
    const known = items.filter(item => item[0] !== 'unknown' && item[0] !== 'basic');
    return known.length ? ['list', known] : items.length ? ['typed', ['[]']] : UNKNOWN;
  }

  /** Follows `a.b(c).d` from its first token. With a symbol, each name in it is a use there. */
  private chain(index: number, source?: string): Step | undefined {
    const token = this.tokens[index];
    if (!token) return undefined;
    const { self, parent, member } = this.language;
    const text = this.text(index);
    let chain: Chain;
    let end = index + 1;
    let isOpen = true;
    let cascade: Chain | undefined;
    if (token.kind === 'text') chain = this.plainValue('text');
    else if (token.kind === 'symbol') chain = BASIC;
    else if (token.kind === 'number') chain = this.plainValue(/^\d+\.\d/.test(token.text) ? 'fraction' : 'number');
    else if (this.is('cpp') && /^(?:static|dynamic|const|reinterpret)_cast$/.test(text) && this.text(index + 1) === '<') {
      const type = this.type(index + 2);
      end = this.after(Math.max(index + 2, this.afterGeneric(index + 1)));
      chain = type ? ['typed', type.type] : UNKNOWN;
    } else if (text === '(') {
      end = this.after(index);
      const cast = this.language.typed === 'before' ? this.type(index + 1) : undefined;
      if (cast && cast.end === end - 1 && (this.isName(end) || this.text(end) === '(' || self.has(this.text(end))) && !member.has(this.text(end))) {
        const given = this.chain(end);
        return { chain: ['typed', cast.type], end: given?.end ?? end };
      }
      chain = this.value(index + 1);
    } else if (text === '[' && this.is('swift')) {
      // `[User]()` and `[a, b].first`
      const type = this.type(index);
      end = this.after(index);
      chain = type && this.text(type.end) === '(' ? ['typed', type.type] : this.listValue(index);
      if (type && this.text(type.end) === '(') end = this.after(type.end);
    } else if (text === 'new' && this.language.keywords.has('new')) {
      const type = this.type(index + 1);
      if (!type) return undefined;
      end = type.end;
      if (source && this.is('php') && self.has(type.type[0])) this.use(source, token, ['self', this.around.at(-1)?.symbol.id ?? ''], true);
      while (this.text(end) === '(' || this.text(end) === '[' || (this.text(end) === '{' && this.is('csharp', 'java'))) end = this.after(end);
      chain = ['typed', this.is('php') && self.has(type.type[0]) ? [this.ownClassName()] : type.type];
    } else if (self.has(text)) {
      chain = text === 'private' || !this.around.length ? UNKNOWN : ['self', this.around.at(-1)!.symbol.id];
      if (this.is('kotlin') && this.around.length) {
        // `this@Server.close()`
        if (this.text(end) === '@' && this.isWord(end + 1)) { if (/^[A-Z]/.test(this.text(end + 1)) && this.ownerClass(this.text(end + 1))) chain = ['typed', [this.text(end + 1)]]; end += 2; }
        else chain = this.withBlocks(['self', this.around.at(-1)!.symbol.id]);
      }
      // `this(...)` runs another constructor of the class.
      if (source && this.text(end) === '(' && this.is('java', 'csharp', 'dart', 'kotlin')) this.use(source, token, chain, true);
    } else if (parent.has(text)) {
      chain = this.around.length ? ['parent', this.around.at(-1)!.symbol.id] : UNKNOWN;
      // Ruby's and Kotlin's `super(...)` runs the same method of the parent.
      if (this.is('ruby')) chain = ['member', chain, this.around.at(-1)?.symbol.name ?? ''];
      // Dart's `A(super.name)` gives the name to the constructor of the parent.
      const isGiven = this.is('dart') && ['(', ',', '{', '[', 'required'].includes(this.text(index - 1)) && [',', ')', '}', ']', '='].includes(this.text(end + 2));
      if (source) this.use(source, token, chain, this.is('ruby') || isGiven || this.text(end) === '(');
    } else if (this.isName(index)) {
      const bound = this.bounds.get(text)?.find(item => item.start <= index && index <= item.end);
      // In Java a variable and a method can share a name, and brackets mean the method.
      const isFunction = this.text(end) === '(' && (this.is('java') || (this.is('kotlin') && this.names.get(text)?.[0] === 'typed' && !['=>', '', 'suspend'].includes((this.names.get(text) as [string, NamedType])[1][0])));
      // `headers::read()` means the module, also where a variable has that name.
      const known: Chain | undefined = isFunction ? undefined : (this.text(end) === '::' && this.is('rust', 'cpp') || this.text(end) === '(' && this.is('ruby') && !this.isNewLine(end) ? undefined : this.names.get(text)) ?? (bound ? ['typed', bound.type] : undefined);
      const owner = this.is('ruby') && text === 'new' ? this.around.at(-1) : undefined;
      // Ruby's `new` in a method of the class itself.
      if (owner && !known) { if (source) this.use(source, token, ['self', owner.symbol.id], true); return { chain: ['make', ['self', owner.symbol.id]], end: this.text(end) === '(' ? this.after(end) : end }; }
      // The function with the same name is meant where the variable can't be called, or is out of sight.
      if (source && known && this.names.has(text) && this.text(end) === '(' && !this.isNewLine(end)) this.use(source, token, ['maybe', this.bare(text)], true, end);
      if (source && !known && this.is('ruby') && this.around.length) this.useAny(source, token, ['self', this.around.at(-1)!.symbol.id], end);
      chain = known ?? this.bare(text);
      const attribute = this.settings.get(index);
      if (attribute) { if (source) this.use(source, token, ['member', typeof attribute === 'string' ? ['typed', [attribute]] : attribute, text], false); return { chain: UNKNOWN, end }; }
      if (!known && this.is('csharp') && this.isTypePlace(index)) chain = ['name', text];
      // `new X` without brackets runs the constructor too.
      if (source && !known) this.use(source, token, chain, this.isCalled(end) || (this.is('csharp') && this.attributes.has(index)) || (this.text(index - 1) === 'new' && this.is('php', 'cpp', 'csharp')), end);
      isOpen = !known;
    } else if (this.language.plain.has(text)) chain = BASIC;
    else return undefined;
    for (let steps = 0; ; steps++) {
      if (end >= this.stopAt) break;
      const mark = this.text(end);
      // `a..b()..c()` is a, after b and c.
      if (this.is('dart') && (mark === '..' || mark === '?..')) { cascade ??= chain; chain = cascade; }
      if (steps > MAX_STEPS) { chain = UNKNOWN; steps = 0; }
      if (member.has(mark)) {
        if (mark === '::' && this.isBareReference(end)) break;
        let next = end + 1;
        // Go's `x.(Type)`, C++'s `a.template b`, and Rust's `Vec::<X>::new`.
        if (mark === '.' && this.text(next) === '(') {
          const type = this.type(next + 1);
          chain = type ? ['typed', type.type] : UNKNOWN;
          end = this.after(next);
          continue;
        }
        if (this.text(next) === 'template') next++;
        if (this.text(next) === '<' && mark === '::') { end = Math.max(next + 1, this.afterGeneric(next)); continue; }
        if (this.text(next) === '[' && mark === '?.') { end = next; continue; }
        const name = this.tokens[next];
        if (!name || name.kind === 'text' || name.kind === 'mark') break;
        if (source) this.done.add(next);
        end = next + 1;
        if (name.kind === 'number') { chain = ['part', chain, Number(name.text) || 0]; continue; }
        if (name.text === 'await') continue;
        if ((name.text === 'class' && this.is('java', 'kotlin', 'php')) || (name.text === 'new' && this.is('java', 'ruby', 'dart'))) {
          // Java's `X::new`, PHP's `X::class`, and Ruby's `X.new`.
          // Ruby's `Class.new(Base)` gives another class below Base.
          if (name.text === 'new' && this.is('ruby') && chain[0] === 'name' && chain[1] === 'Class' && this.text(end) === '(') { chain = this.value(end + 1); end = this.after(end); continue; }
          if (name.text === 'new') {
            if (source && this.is('ruby') && ['name', 'self', 'member'].includes(chain[0])) this.use(source, name, chain, true);
            chain = ['make', chain]; if (this.text(end) === '(') end = this.after(end);
          }
          continue;
        }
        // Ruby's `user.name = x` runs the method `name=`.
        const isSet = this.is('ruby') && this.text(end) === '=' && !this.isNewLine(end);
        const isChanged = this.is('ruby') && /^(?:[-+*/%|&^]|\|\||&&|<<|>>|\*\*)=?$/.test(this.text(end)) && (this.text(end).length > 1 && this.text(end).endsWith('=') || (this.text(end + 1) === '=' && this.tokens[end + 1].at === this.tokens[end].at + this.text(end).length));
        if (source && (isSet || isChanged || (this.is('ruby') && this.isSetWithOthers(end)))) this.use(source, name, ['member', chain, `${name.text}=`], true);
        // PHP's `self::$cache` is the property `cache`.
        const isStatic = mark === '::' && name.text[0] === '$' && this.text(end) !== '(' && this.is('php');
        if (source && !isStatic) this.useAny(source, name, chain, end);
        chain = ['member', chain, isStatic ? name.text.slice(1) : name.text];
        isOpen = true;
        if (source && !isSet) this.use(source, name, chain, this.isCalled(end), end);
        continue;
      }
      if (this.isNewLine(end) && !(mark === '{' && this.is('kotlin'))) break;
      if (mark === '(') {
        const size = this.givenAt(end);
        const block = this.after(end);
        if (source && this.is('kotlin') && this.text(block) === '{' && (chain[0] === 'name' || chain[0] === 'member') && this.isBlock(block)) this.calls.set(block, { callee: chain, size, first: chain[1] === 'with' || (chain[0] === 'member' && chain[2] === 'with') ? this.value(end + 1) : undefined });
        chain = size === undefined ? ['call', chain] : ['call', chain, size];
        end = this.after(end);
        if (this.text(end) === '{' && this.is('kotlin', 'swift') && !this.isNewLine(end) && this.isLambda(end)) end = this.after(end);
        continue;
      }
      if (mark === '[') {
        if (this.is('go', 'mojo') && isOpen && chain[0] !== 'member' && ['(', '{', ...this.is('mojo') ? ['.'] : []].includes(this.text(this.after(end))) && this.type(end + 1)?.end === this.pairs[end]) { end = this.after(end); continue; }
        // `item[]` in Mojo is what a pointer points to.
        if (this.is('mojo') && this.text(end + 1) === ']') { end += 2; continue; }
        if (source && this.is('cpp')) this.use(source, this.tokens[end], ['member', chain, 'operator[]'], true);
        chain = ['item', chain];
        end = this.after(end);
        continue;
      }
      if (mark === '<' && isOpen) {
        const generic = this.afterGeneric(end);
        if (generic > end && ['(', '::', '.', '{', '>', ')', ','].includes(this.text(generic))) {
          if (this.is('csharp') && this.text(generic) === '(') {
            // `provider.Get<User>()`
            const given = this.type(end + 1);
            const size = this.givenAt(generic);
            chain = given && size !== undefined && given.end === generic - 1 ? ['call', chain, size, given.type] : ['call', chain];
            end = this.after(generic);
            continue;
          }
          const type = this.type(index);
          if (type && type.end === generic && type.type.length > 1 && this.text(generic) === '(') { chain = ['typed', type.type]; end = this.after(generic); } else end = generic;
          continue;
        }
      }
      if (mark === '{' && isOpen) {
        if (this.is('go', 'rust') && /^[A-Z]/.test(this.text(end - 1)) || (this.is('go') && this.isComposite(end))) {
          chain = ['make', chain];
          end = this.after(end);
          continue;
        }
        if (this.is('kotlin', 'swift', 'ruby') && (chain[0] === 'member' || (chain[0] === 'name' && this.is('kotlin', 'swift'))) && (this.is('kotlin') ? this.isBlock(end) : this.isLambda(end))) { if (source && this.is('kotlin', 'swift')) this.calls.set(end, { callee: chain, size: 1 }); chain = this.is('kotlin') ? ['call', chain, 1] : ['call', chain]; end = this.after(end); continue; }
      }
      if (mark === '!!' || (mark === '!' && this.is('swift', 'dart', 'csharp', 'rust') && !this.isNewLine(end + 1))) { end++; continue; }
      if (mark === '?' && this.is('rust', 'swift') && (this.is('rust') || member.has(this.text(end + 1)))) { chain = this.is('rust') ? ['item', chain] : chain; end++; continue; }
      break;
    }
    if (source && this.is('cpp')) this.readOperators(index, end, chain, source);
    return { chain: cascade ?? chain, end };
  }

  /** `a == b` runs `operator==` of a, when a is all that stands before the mark. */
  private readOperators(index: number, end: number, chain: Chain, source: string): void {
    const before = this.text(index - 1);
    const first = this.text(index - 2);
    if (before === '!' || (before === '*' && ['(', ',', ';', '{', '}', '=', 'return', '&&', '||', '!'].includes(first))) this.use(source, this.tokens[index - 1], ['member', chain, `operator${before}`], true);
    const isStart = before === '*' ? first : before;
    const isFirst = isStart === '' || ['(', ',', ';', '{', '}', '=', '&&', '||', '?', ':', '['].includes(isStart) || this.language.keywords.has(isStart);
    if (!isFirst || this.tokens[end]?.kind !== 'mark') return;
    let text = this.text(end);
    for (let at = end + 1; at < end + 3 && this.tokens[at]?.kind === 'mark' && this.tokens[at].at === this.tokens[at - 1].at + this.tokens[at - 1].text.length; at++) text += this.text(at);
    const mark = OPERATORS.exec(text)?.[0];
    if (mark) this.use(source, this.tokens[end], ['member', chain, `operator${mark}`], true);
  }

  /** Kotlin's `::name` and C++'s `::name` have nothing in front of them. */
  private isBareReference(index: number): boolean {
    if (this.text(index) !== '::' || !this.is('kotlin', 'cpp')) return false;
    const before = this.tokens[index - 1];
    return !before || (before.kind !== 'text' && before.at + before.text.length !== this.tokens[index].at) || (before.kind === 'mark' && ![')', ']', '>', '?', '!!'].includes(before.text));
  }

  private bare(name: string): Chain {
    const owner = this.around.at(-1);
    return this.language.implicitThis && owner && (CLASSES.has(owner.symbol.kind) || this.is('kotlin') || this.classOf(owner)) ? this.withBlocks(['name', name, owner.symbol.id]) : ['name', name];
  }

  private withBlocks(chain: ['name', string, string] | ['self', string]): Chain {
    const blocks = this.receivers.slice(-3).reverse().map(item => item.chain);
    return blocks.length ? [...chain, blocks] as Chain : chain;
  }

  /** Inside the block after a call, `this` or `it` can be what the function gives to it. */
  private openBlock(index: number): void {
    const call = this.calls.get(index);
    const end = this.after(index) - 1;
    if (!call && this.text(index - 1) === '=') {
      // `val convert: Converter = { ... }`
      let at = index - 2;
      while (at > index - 30 && ![':', '=', '{', '}', ';', ')', '('].includes(this.text(at))) at--;
      const type = this.text(at) === ':' ? this.type(at + 1) : undefined;
      if (type && type.end === index - 1 && type.type[0] !== '=>') {
        if (!this.named.has(index)) this.set('it', ['given', ['typed', type.type], 'it']);
        this.receivers.push({ end, chain: ['given', ['typed', type.type], 'this'] });
        return;
      }
    }
    if (!call) { if (['(', ',', '='].includes(this.text(index - 1)) && !this.named.has(index) && this.names.has('it')) this.set('it', UNKNOWN); return; }
    if (!this.named.has(index)) this.set('it', ['given', call.callee, 'it', call.size]);
    const name = call.callee[0] === 'member' ? call.callee[2] : call.callee[1] as string;
    if (!GIVES_IT.has(name)) this.receivers.push({ end, chain: call.first ? ['given', call.callee, 'this', call.size, call.first] : ['given', call.callee, 'this', call.size] });
  }

  /** What a Swift function takes: `func add(_ item: Item, to list: List)`. */
  private readTakes(id: string, open: number): void {
    const end = this.after(open) - 1;
    const list = (this.facts.takes ??= {})[id] ??= [];
    for (let at = open + 1; at < end; at = this.nextPiece(at, end)) {
      const next = this.nextPiece(at, end);
      let colon = at;
      while (colon < next && this.text(colon) !== ':') colon++;
      let from = colon + 1;
      while (this.text(from) === '@') from += 2;
      const type = colon < next ? this.type(from) : undefined;
      let first = at;
      while (this.text(first) === '@') first += 2;
      const words: string[] = [];
      for (let part = from; part < next && this.text(part) !== '='; part++) words.push(this.text(part));
      if (words.at(-1) === ',') words.pop();
      list.push([this.text(first) === '_' ? '' : this.text(first), type?.type ?? [''], ...words.includes('->') ? [words.join(' ').replace(/^\( (.*->.*) \) \?$/, '$1')] as [string] : [] as unknown as [string]]);
    }
  }

  /** The value that ends here, read from its first word. */
  private valueBefore(end: number): Chain {
    let at = end;
    for (;;) {
      if (this.text(at) === '?' || this.text(at) === '!') { at--; continue; }
      const open = this.pairs[at];
      if (open >= 0 && open < at) {
        if (this.text(open) === '(' && !this.isWord(open - 1)) { at = open; break; }
        at = open - 1;
        continue;
      }
      if (at > 1 && this.isWord(at) && this.language.member.has(this.text(at - 1))) { at -= 2; continue; }
      break;
    }
    const before = this.stopAt;
    this.stopAt = end + 1;
    try { return this.chain(at)?.chain ?? UNKNOWN; } finally { this.stopAt = before; }
  }
  private stopAt = Infinity;

  /** In Swift, `.small` belongs to the type that is expected where it stands. */
  private expected(dot: number, depth = 0): Chain {
    const before = this.text(dot - 1);
    if (depth > 4 || dot < 1) return UNKNOWN;
    if (before === ']' || before === ')' || this.tokens[dot - 1].kind === 'text') return this.isNewLine(dot - 1) ? UNKNOWN : this.valueBefore(dot - 1);
    if (before === '==' || before === '!=' || before === '~=') return ['implied', this.valueBefore(dot - 2)];
    if (before === '=') {
      const type = this.typeBeforeEquals(dot - 1);
      return ['implied', type ?? this.valueBefore(dot - 2)];
    }
    if (before === 'return' || before === '{' || before === 'in') return this.expectedResult(dot - 1);
    // `case .small, .large:`
    let at = dot - 1;
    for (; at >= 0 && dot - at < 60; at--) {
      const open = this.pairs[at];
      if (open >= 0 && open < at) { at = open; continue; }
      if (['case', '(', '[', '{', '=', 'return', ';', '}', 'if', 'guard', 'while', 'switch'].includes(this.text(at))) break;
    }
    const start = this.text(at);
    if (start === 'case') {
      const equals = ['if', 'guard', 'while', 'for', ','].includes(this.text(at - 1)) ? this.findEquals(at) : undefined;
      if (equals !== undefined) return ['implied', this.value(equals + 1)];
      for (let open = at - 1; open >= 0; open--) {
        const other = this.pairs[open];
        if (other >= 0 && other < open) { open = other; continue; }
        if (this.text(open) !== '{') continue;
        for (let word = open - 1; word >= 0 && open - word < 60; word--) if (this.text(word) === 'switch') return ['implied', this.value(word + 1)];
        return UNKNOWN;
      }
      return UNKNOWN;
    }
    if (start === '[' && (before === '[' || before === ',')) return this.itemExpected(at, depth);
    if (start === '(' && this.isWord(at - 1) || (start === '(' && this.text(at - 1) === '>')) {
      let piece = at + 1, position = 0;
      for (let next = this.nextPiece(piece, dot); next < dot; next = this.nextPiece(piece, dot)) { piece = next; position++; }
      const label = this.text(piece + 1) === ':' ? this.text(piece) : '';
      const first = label ? piece + 2 : piece;
      if (first === dot || ['?', ':', '??'].includes(before)) return ['argument', this.valueBefore(at - 1), label, position];
      return UNKNOWN;
    }
    if (['?', ':', '??'].includes(before) && ['=', 'return', '{'].includes(start)) return this.expected(at + 1, depth + 1);
    return UNKNOWN;
  }

  /** The bracket that this stands in. */
  /** The bracket that a token stands in, or -1. */
  private openAround(index: number): number { return this.opens[index] ?? -1; }

  private itemExpected(open: number, depth: number): Chain {
    const list = this.expected(open, depth + 1);
    return list[0] === 'implied' ? ['implied', ['item', list[1]]] : list[0] === 'argument' ? ['implied', ['item', list]] : UNKNOWN;
  }

  /** `name: Type =` */
  private typeBeforeEquals(equals: number): Chain | undefined {
    for (let at = equals - 1; at > 0 && equals - at < 30; at--) {
      const text = this.text(at);
      if (['=', '{', '}', ';', '(', ','].includes(text)) return undefined;
      if (text === ':') { const type = this.type(at + 1); return type && type.end === equals ? ['typed', type.type] : undefined; }
    }
    return undefined;
  }

  /** What `return` gives here: the type in front of the braces around it. */
  private expectedResult(from: number): Chain {
    for (let open = this.text(from) === '{' ? from : from - 1; open >= 0; open--) {
      const other = this.pairs[open];
      if (other >= 0 && other < open) { open = other; continue; }
      if (this.text(open) !== '{') continue;
      for (let at = open - 1; at >= 0 && open - at < 40 && !['{', '}', ';', '='].includes(this.text(at)); at--) {
        if (this.text(at) !== '->' && this.text(at) !== ':') continue;
        const type = this.type(['some', 'any'].includes(this.text(at + 1)) ? at + 2 : at + 1);
        if (type && type.end === open) return ['implied', ['typed', type.type]];
        if (this.text(at) === '->') break;
      }
      if (this.calls.has(open)) return UNKNOWN;
    }
    return UNKNOWN;
  }

  /** `if (x is User) { ... }`, `x is User && x.isNew` and `when (x) { is User -> ... }`. */
  private visitIs(index: number): void {
    const isNot = this.text(index - 1) === '!' || this.text(index) === '!is';
    const type = this.type(index + 1);
    if (!type) return;
    let name = index - (this.text(index - 1) === '!' ? 2 : 1);
    let end = -1;
    if (this.isName(name) && !this.isNewLine(index) && !['->', '{', '}', ','].includes(this.text(index - 1))) {
      if (this.language.member.has(this.text(name - 1))) return;
      let open = name - 1;
      for (; open >= 0 && name - open < 60; open--) {
        const text = this.text(open);
        if (text === '||' || text === '{' || text === ';' || text === '}' || text === 'return' || text === '=') break;
        if (text === ')' || text === ']') { open = this.pairs[open]; continue; }
        if (text === '(') break;
      }
      if (this.text(open) === '||' && !isNot) return;
      const isIf = this.text(open) === '(' && ['if', 'while'].includes(this.text(open - 1));
      let at = type.end;
      while (at < this.tokens.length && !['||', ')', '}', ';', ',', '->', 'else'].includes(this.text(at)) && !(this.isNewLine(at) && !['&&', '.', '?.'].includes(this.text(at)) && this.text(at - 1) !== '&&')) at = ['(', '[', '{'].includes(this.text(at)) ? this.after(at) : at + 1;
      if (isNot) {
        // `if (x !is User) return`
        if (!isIf || this.text(at) !== ')' || this.pairs[at] !== open) { if (this.text(at) === '||') this.narrow(name, type.type, isIf ? this.pairs[open] : at); return; }
        const first = this.text(at + 1) === '{' ? this.blockExit(at + 1) : at + 1;
        if (['return', 'throw', 'continue', 'break'].includes(this.text(first))) this.waiting.push({ at: this.text(at + 1) === '{' ? this.after(at + 1) : this.valueEnd(first), name: this.text(name), value: ['typed', type.type] });
        return;
      }
      end = at;
      if (isIf && this.text(at) === ')' && this.pairs[at] === open) end = this.text(at + 1) === '{' ? this.after(at + 1) - 1 : this.valueEnd(at + 1) - 1;
    } else if (!isNot) {
      let open = index - 1;
      while (open >= 0 && this.text(open) !== '{') { if (this.text(open) === ',' ) return; open = [')', '}', ']'].includes(this.text(open)) ? this.pairs[open] - 1 : open - 1; }
      if (this.text(open - 1) !== ')' || this.text(this.pairs[open - 1] - 1) !== 'when') return;
      const from = this.pairs[open - 1] + 1;
      name = this.text(from) === 'val' ? from + 1 : from;
      if (!this.isName(name) || (name === from && this.text(from + 1) !== ')') || this.text(type.end) !== '->') return;
      const body = type.end + 1;
      end = this.text(body) === '{' ? this.after(body) - 1 : this.valueEnd(body) - 1;
    }
    this.narrow(name, type.type, end);
  }

  private ownerClass(name: string): boolean { return this.around.some(owner => CLASSES.has(owner.symbol.kind) && owner.symbol.name === name); }

  private narrow(name: number, type: NamedType, end: number): void {
    if (end < 0) return;
    this.active.push({ end, mark: this.undo.length });
    this.set(this.text(name), ['typed', type]);
  }

  /** The last statement of a small block. */
  private blockExit(open: number): number {
    const close = this.after(open) - 1;
    let at = close - 1;
    while (at > open + 1 && !this.isNewLine(at)) at--;
    return at;
  }

  /** `x {` where x is a small Go type: what follows is `key: value` or values, and not statements. */
  private isComposite(index: number): boolean {
    return this.pairs[index] === index + 1 || (this.text(index + 2) === ':' && this.text(index + 3) !== '=') || this.text(index - 2) === '&';
  }

  /** In `if x { ... }` the braces are not an argument. */
  private isLambda(index: number): boolean {
    for (let at = index - 1; at >= 0 && this.tokens[at].line === this.tokens[index].line; at--) {
      const text = this.text(at);
      if (text === ')' || text === ']' || text === '}') { at = Math.min(at, this.pairs[at]); continue; }
      if (text === '(' || text === '{' || text === '=' || text === ';') return true;
      if (['if', 'while', 'for', 'switch', 'guard', 'when', 'class', 'fun', 'func', 'catch', 'else', 'unless', 'until', 'case'].includes(text)) return false;
    }
    return true;
  }

  private isCalled(index: number): boolean {
    const text = this.text(index);
    if (text === '(') return !this.isNewLine(index);
    // `Reader reader;` runs the constructor too.
    const owner = this.around.at(-1);
    if (this.is('cpp') && this.isName(index) && owner && owner.name < index - 1 && ['function', 'method'].includes(owner.symbol.kind)) return [';', '(', '{', '['].includes(this.text(index + 1));
    if (text === '<' || text === '::') { const generic = this.afterGeneric(text === '::' ? index + 1 : index); return generic > index + 1 && this.text(generic) === '('; }
    if (text === '{' && this.is('kotlin')) return this.isBlock(index);
    if (text === '{' && this.is('swift')) return /^[a-z_]/.test(this.text(index - 1)) && !this.isNewLine(index) && this.isLambda(index) && ![':', '->', 'some', 'any'].includes(this.text(index - 2));
    return text === '!' && this.is('rust');
  }

  /** Whether the braces after a Kotlin name are a value for it, as in `convert { ... }`. */
  private isBlock(index: number): boolean { return !this.bodies.has(index) && !this.isNewLine(index) && this.isLambda(index); }

  private use(source: string, token: Token, chain: Chain, isCalled: boolean, at?: number): void {
    const size = isCalled && at !== undefined ? this.givenAt(this.text(at) === '<' ? this.afterGeneric(at) : at) : undefined;
    this.facts.uses.push(size === undefined ? [source, token.line, chain, isCalled] : [source, token.line, chain, isCalled, size]);
  }

  /**
   * Ruby's `send(name)` and PHP's `$x->$name()` can run any method of the object, or any whose name
   * begins with what is written: `send("visit_#{type}")`.
   */
  private useAny(source: string, token: Token, object: Chain, open: number): void {
    if (this.is('php') && token.text[0] === '$') { this.use(source, token, ['member', object, '*'], true); return; }
    if (!this.is('ruby') || !/^(?:send|public_send|__send__|method|public_method)$/.test(token.text)) return;
    const first = this.tokens[this.text(open) === '(' ? open + 1 : open];
    if (first && first.line === token.line && first.kind !== 'symbol' && !(first.kind === 'text' && !first.code)) this.use(source, token, ['member', object, `*${first.head ?? ''}`], true);
  }

  /** `a.x, b.y = 1, 2` in Ruby. */
  private isSetWithOthers(index: number): boolean {
    let at = index;
    while (!this.isNewLine(at) && (this.text(at) === ',' || this.language.member.has(this.text(at)) || this.isName(at) || this.language.self.has(this.text(at)))) at++;
    return at < this.tokens.length && this.text(at) === '=' && !this.isNewLine(at);
  }

  /** Where `names(x)$a[1]` begins, from its last mark. */
  private startOfR(end: number): number {
    let at = end;
    for (;;) {
      if (this.pairs[at] >= 0 && this.pairs[at] < at) { at = this.pairs[at] - 1; continue; }
      if (at > 1 && this.isWord(at) && this.language.member.has(this.text(at - 1))) { at -= 2; continue; }
      return at;
    }
  }

  /** In R, `part(x, 1) <- value` runs the function `part<-`. */
  private useReplacing(end: number): void {
    for (let at = end; at > 0;) {
      const open = this.pairs[at];
      if (this.text(at) === ')' && open >= 0 && open < at && this.isWord(open - 1)) {
        this.use(this.ownerAt(this.tokens[open - 1].at), this.tokens[open - 1], ['name', `${this.text(open - 1)}<-`], true);
        at = this.nextPiece(open + 1, at) - 1;
        if (this.text(at) === ',') at--;
      } else if (this.text(at) === ']' && open >= 0 && open < at) at = open - 1;
      else if (this.isWord(at) && ['$', '@'].includes(this.text(at - 1))) at -= 2;
      else return;
    }
  }

  /** How many values a call gives, in a language where that can decide which function runs. */
  private givenAt(open: number): number | undefined {
    if (this.is('kotlin') && this.text(open) === '{') return 1;
    if (!this.language.overloads || this.text(open) !== '(') return undefined;
    return this.sizeOf(open) + (this.is('kotlin') && this.text(this.after(open)) === '{' ? 1 : 0);
  }

  /** `RawArgument` in `fun <T> RawArgument.convert(...)`. */
  private receiverBefore(name: number): string {
    if (this.text(name - 1) !== '.' && this.text(name - 1) !== '?.') return '';
    let at = name - 1;
    while (at > 0 && !['fun', 'val', 'var'].includes(this.text(at)) && this.text(at) !== ';' && name - at < 60) at--;
    at = Math.max(at + 1, this.afterGeneric(at + 1));
    while (this.text(at) === '@') at = this.text(at + 2) === '(' ? this.after(at + 2) : at + 2;
    if (this.text(at) === '(') return this.pairs[at] === name - 2 || this.pairs[at] === name - 3 ? this.type(at + 1)?.type[0] ?? '=>' : '=>';
    const from = at;
    const words: string[] = [];
    while (at < name - 1) {
      const text = this.text(at);
      if (text === '<') { at = Math.max(at + 1, this.afterGeneric(at)); continue; }
      if (this.isWord(at)) words.push(text);
      at++;
    }
    // `fun <T : Shape> T.draw()`
    const bound = words.length === 1 && this.bounds.get(words[0])?.find(item => item.start <= from && from <= item.end);
    return bound ? bound.type[0] : words.join('.');
  }

  private overloadAt(open: number, result: Chain | undefined, name?: number): Overload {
    const end = this.after(open) - 1;
    const types: string[] = [];
    let least = 0;
    let isList = false;
    for (let at = open + 1; at < end;) {
      const next = this.nextPiece(at, end);
      const words: string[] = [];
      let isOptional = false;
      for (let part = at; part < next; part++) {
        if (this.text(part) === '=') { isOptional = true; break; }
        if (this.text(part) === '@') { part++; continue; }
        if (['...', 'params', 'vararg'].includes(this.text(part))) { isList = true; isOptional = true; }
        if (this.text(part) !== ',' && this.text(part) !== 'final') words.push(this.text(part));
      }
      if (this.is('kotlin')) words.splice(0, words.indexOf(':') + 1); else words.pop();
      types.push(words.join(' '));
      if (!isOptional) least++;
      at = next;
    }
    const most = isList ? 255 : types.length;
    const receiver = this.is('kotlin') && name !== undefined ? this.receiverBefore(name) : '';
    if (receiver) types.unshift(`this ${receiver}`);
    return result ? [least, most, types.join(','), result] : [least, most, types.join(',')];
  }

  // ── Symbols and where they begin and end ─────────────────

  private findOwners(): void {
    const byLine = new Map<number, number[]>();
    const defines = new Set(this.tokens.flatMap(token => token.define ? [`${token.line} ${token.define.name}`] : []));
    const macros = new Set(this.tokens.flatMap(token => token.define ? [token.define.name] : []));
    this.tokens.forEach((token, index) => {
      if (token.kind !== 'word' && token.kind !== 'symbol') return;
      const list = byLine.get(token.line);
      if (list) list.push(index); else byLine.set(token.line, [index]);
    });
    const taken = new Set<number>();
    const found: Owner[] = [];
    for (const symbol of [...this.symbols].sort((a, b) => a.startLine - b.startLine)) {
      if (symbol.kind === 'import' || symbol.kind === 'export') continue;
      if (this.is('java', 'kotlin') && symbol.name.startsWith('<anonymous:')) { this.findAnonymous(symbol, byLine.get(symbol.startLine) ?? [], taken); continue; }
      // `#define RUN(x)` has its own place, and the next RUN is a use.
      if (defines.has(`${symbol.startLine} ${symbol.name}`)) continue;
      // `RUN(a) RUN(b) if (c) {` in a function reads like a function with the name RUN.
      if (macros.has(symbol.name) && this.symbols.some(item => item.kind === 'function' && item.name !== symbol.name && item.startLine < symbol.startLine && item.endLine >= symbol.endLine)) continue;
      const name = this.findName(symbol, byLine, taken);
      if (name === undefined) continue;
      taken.add(name);
      if (!symbol.name.endsWith('+ext')) this.done.add(name);
      const head = this.headOf(name);
      found.push({ symbol, name, start: head.start, marks: head.marks, ...this.extent(symbol, name) });
      if (!OWNERS.has(symbol.kind)) continue;
      this.owners.push(found.at(-1)!);
    }
    const names = new Set(found.map(owner => owner.name));
    this.tokens.forEach((token, index) => {
      // What a `#define` stands for belongs to it.
      if (!token.define || names.has(index)) return;
      const symbol = this.symbols.find(item => item.name === token.define!.name && item.startLine === token.line);
      if (!symbol) return;
      let end = index;
      while (end + 1 < this.tokens.length && this.tokens[end + 1].at < token.define.end) end++;
      this.owners.push({ symbol, name: index, start: index, end, body: index, marks: [] });
      this.readJoined(symbol.id, index, end, new Set(token.define.params));
    });
    this.owners.sort((a, b) => a.start - b.start || b.end - a.end);
    for (const token of this.hidden) this.use(this.ownerAt(token.at), token, ['name', token.text], false);
    for (const owner of found) this.readHead(owner);
  }

  /** `fs__##name(req)`: a macro that makes a name out of pieces. */
  private readJoined(source: string, start: number, end: number, params: Set<string>): void {
    for (let at = start + 1; at <= end; at++) {
      const first = this.tokens[at];
      const parts = [this.text(at)];
      while (this.isWord(at) && this.text(at + 1) === '#' && this.text(at + 2) === '#' && at + 3 <= end) { at += 3; parts.push(this.text(at)); }
      if (parts.length > 1) this.use(source, first, ['joined', parts.map(part => params.has(part) ? '' : part)], false);
    }
  }

  /** A class without a name is used where it stands. */
  private useAnonymous(symbol: SymbolNode, index: number): void {
    this.later.push(() => { const source = this.ownerAt(this.tokens[index].at); this.use(source, this.tokens[index], ['self', symbol.id], false); });
  }

  /** `new Shape() {...}`, or `ROUND(1) {...}` in an enum. What it is made from is its base, and its arguments are read outside of it. */
  private findAnonymous(symbol: SymbolNode, line: number[], taken: Set<number>): void {
    const base = symbol.name.slice('<anonymous:'.length, -1);
    for (const index of line) {
      if (this.is('kotlin')) {
        if (this.text(index) !== 'object' || taken.has(-index) || !['{', ':'].includes(this.text(index + 1))) continue;
        let body = index + 1;
        const bases: NamedType[] = [];
        while (body < index + 400 && body < this.tokens.length && this.text(body) !== '{') {
          const type = this.isWord(body) ? this.type(body) : undefined;
          if (type) bases.push(type.type);
          body = type?.end ?? body + 1;
          while (this.text(body) === '(') body = this.after(body);
        }
        taken.add(-index);
        this.useAnonymous(symbol, index);
        this.facts.classes[symbol.id] = { bases, fields: {} };
        this.owners.push({ symbol, name: index, start: body, end: this.after(body) - 1, body, marks: [] });
        return;
      }
      const isNew = this.text(index) === 'new';
      const type = isNew ? this.type(index + 1) : undefined;
      if (taken.has(-index) || (isNew ? type?.type[0].split('.').at(-1) !== base : !this.isName(index) || this.text(index - 1) === 'new' || this.text(index - 1) === '.')) continue;
      let body = type?.end ?? index + 1;
      if (this.text(body) === '(') body = this.after(body);
      if (this.text(body) !== '{' || (!isNew && ['class', 'interface', 'enum', 'record'].includes(this.text(index - 1)))) continue;
      taken.add(-index);
      this.useAnonymous(symbol, index);
      this.facts.classes[symbol.id] = { bases: [type?.type ?? [base]], fields: {} };
      this.owners.push({ symbol, name: index, start: body, end: this.after(body) - 1, body, marks: [] });
      return;
    }
  }

  /** `<T: Shape>` and `where T: Shape`: what is known of a type that can be any. */
  private readonly bounds = new Map<string, Array<{ start: number; end: number; type: NamedType }>>();

  /** C++'s `template <typename Handler>`: a Handler can be any type. */
  private findTemplates(): void {
    for (let index = 0; index < this.tokens.length; index++) {
      if (this.text(index) !== 'template' || this.text(index + 1) !== '<') continue;
      const close = this.afterGeneric(index + 1);
      if (close <= index + 2) continue;
      let end = close;
      while (end < close + 300 && end < this.tokens.length && !['{', ';'].includes(this.text(end))) end = this.text(end) === '(' ? this.after(end) : end + 1;
      // `Box(T a) : a{a}, b{1} { ... }`
      while (this.text(end) === '{' && ['{', ','].includes(this.text(this.after(end)))) { end = this.after(end); while (end < this.tokens.length && !['{', ';'].includes(this.text(end))) end++; }
      end = this.after(end) - 1;
      for (let at = index + 2; at < close - 1; at = this.nextPiece(at, close - 1)) {
        if (!['typename', 'class'].includes(this.text(at))) continue;
        const name = this.text(at + 1) === '...' ? at + 2 : at + 1;
        if (!this.isName(name) || ![',', '>', '='].includes(this.text(name + 1))) continue;
        this.bounds.set(this.text(name), [{ start: index, end, type: ['?'] }, ...this.bounds.get(this.text(name)) ?? []]);
      }
    }
  }

  private findBounds(): void {
    if (this.is('cpp')) { this.findTemplates(); return; }
    if (!this.is('rust', 'java', 'kotlin', 'swift', 'csharp', 'dart', 'go', 'mojo')) return;
    const found: Array<[string, { start: number; end: number; type: NamedType }]> = [];
    const readList = (from: number, to: number, start: number, end: number): void => {
      for (let at = from; at < to; at = this.nextPiece(at, to)) {
        const word = this.text(at) === 'const' ? at + 1 : at;
        const isBound = this.is('go') ? this.isWord(word + 1) || this.text(word + 1) === '*' : this.text(word + 1) === ':' || this.text(word + 1) === 'extends';
        if (!this.isName(word) || !isBound) continue;
        const type = this.type(word + (this.is('go') ? 1 : 2));
        if (type && type.type[0]) found.push([this.text(word), { start, end, type: type.type }]);
      }
    };
    for (let index = 0; index < this.tokens.length; index++) {
      const text = this.text(index);
      if (text === 'where') {
        let end = index + 1;
        while (end < index + 200 && !['{', ';', '=>'].includes(this.text(end)) && end < this.tokens.length) end++;
        readList(index + 1, end, this.headStart(index), this.after(end) - 1);
        continue;
      }
      const isHead = text === 'impl' || (this.isWord(index) && ['fn', 'struct', 'enum', 'trait', 'class', 'interface', 'record', 'fun', 'func', 'protocol', 'mixin', 'extension', 'type', 'object', 'def'].includes(this.text(index - 1)))
        || (this.is('java', 'kotlin') && this.text(index + 1) === '<' && ['public', 'private', 'protected', 'static', 'final', 'fun', 'default', 'abstract', 'inline', ';', '}', '{'].includes(text))
        || (this.is('dart') && this.isWord(index) && this.text(index + 1) === '<');
      if (!isHead || this.text(index + 1) !== (this.is('go', 'mojo') ? '[' : '<')) continue;
      const close = this.afterGeneric(index + 1);
      if (close <= index + 1) continue;
      if (this.is('mojo')) {
        const line = this.tokens[index].line;
        const last = this.symbols.find(symbol => symbol.startLine === line)?.endLine ?? line;
        let end = close;
        while (end + 1 < this.tokens.length && this.tokens[end + 1].line <= last) end++;
        readList(index + 2, close - 1, index, end);
        continue;
      }
      let end = close;
      while (end < close + 300 && end < this.tokens.length && !['{', ';', '=>', '='].includes(this.text(end))) end = this.text(end) === '(' ? this.after(end) : end + 1;
      if (this.text(end) === '=' || this.text(end) === '=>') while (end < this.tokens.length && this.text(end) !== ';' && !this.isNewLine(end)) end++;
      else end = this.after(end) - 1;
      readList(index + 2, close - 1, index, end);
    }
    for (const [name, item] of found) this.bounds.set(name, [item, ...this.bounds.get(name) ?? []]);
  }

  /** The start of the declaration that a `where` belongs to. */
  private headStart(index: number): number {
    let at = index - 1;
    while (at > 0 && ![';', '{', '}'].includes(this.text(at))) at--;
    return at + 1;
  }

  private ownerAt(at: number): string {
    let found = this.fileId;
    for (const owner of this.owners) {
      if (this.tokens[owner.start].at > at) break;
      if (this.tokens[owner.end].at >= at) found = owner.symbol.id;
    }
    return found;
  }

  /** A text or a number, which a project can give methods of its own in some languages. */
  private plainValue(kind: 'text' | 'number' | 'fraction'): Chain {
    const names = PLAIN_TYPES[this.language.name];
    return names ? ['typed', [names[['text', 'number', 'fraction'].indexOf(kind)]]] : BASIC;
  }

  private findName(symbol: SymbolNode, byLine: Map<number, number[]>, taken: Set<number>): number | undefined {
    if (this.is('ruby') && (symbol.kind === 'method' || symbol.kind === 'function')) {
      // `def self.name`, `def name=`, and `def []`.
      for (const index of byLine.get(symbol.startLine) ?? []) {
        if (this.text(index) !== 'def') continue;
        const name = ['.', '::'].includes(this.text(index + 2)) ? index + 3 : index + 1;
        if (!taken.has(name)) return name;
      }
    }
    if (symbol.name.endsWith('+ext')) {
      for (const index of byLine.get(symbol.startLine) ?? []) if (this.text(index) === 'extension' && !taken.has(index + 1)) return index + 1;
      return undefined;
    }
    // Dart's `App.named` is a constructor, and so is `App.factory` without a name.
    const wanted = (this.is('dart') ? symbol.name.replace(/\.factory$/, '').split('.').at(-1)! : symbol.name).replace(/^[$`]|`$/g, '');
    let spare: number | undefined;
    for (let line = symbol.startLine; line <= symbol.endLine && line < symbol.startLine + 60; line++) {
      for (const index of byLine.get(line) ?? []) {
        if (this.is('cpp') && /^(?:operator\b|~)/.test(wanted)) {
          if (!taken.has(index) && (wanted[0] === '~' ? this.text(index - 1) === '~' && this.text(index) === wanted.slice(1) : this.text(index) === 'operator')) return index;
          continue;
        }
        if (wanted === 'Companion' && this.text(index) === 'companion' && this.text(index + 1) === 'object' && this.text(index + 2) !== wanted && !taken.has(index)) return index;
        if (this.tokens[index].text.replace(/^\$/, '') !== wanted || taken.has(index)) continue;
        // In `Engine Engine;` the first is the type.
        if (this.language.typed === 'before' && !CLASSES.has(symbol.kind) && this.isWord(index + 1) && !this.language.keywords.has(this.text(index + 1))) { spare ??= index; continue; }
        return index;
      }
    }
    return spare;
  }

  /** Where the declaration of a name begins, and the annotations on it. */
  private headOf(name: number): { start: number; marks: string[] } {
    const marks: string[] = [];
    let start = name;
    for (let at = name - 1; at >= 0; at--) {
      const text = this.text(at);
      if (this.isNewLine(at + 1) && !this.isAnnotation(at)) break;
      if (text === ')' || text === ']') {
        const open = this.pairs[at];
        if (open < 0 || open > at) break;
        if (text === ']' && (this.text(open - 1) === '#' || (this.is('csharp') && !this.isWord(open - 1) && this.text(open - 1) !== '>'))) {
          for (let item = open + 1; item < at; item = this.nextPiece(item, at)) marks.push(this.pathAt(item).replace(/(?<=.)Attribute$/, ''));
          start = this.text(open - 1) === '#' ? open - 1 : open;
          at = start;
          continue;
        }
        at = open;
        start = at;
        continue;
      }
      if (text === ';' || text === '{' || text === '}' || text === '' || text === ',' || text === '(' || text === '=') break;
      if (text === ':' && this.language.typed !== 'colon' && !this.is('dart')) break;
      if (text === '@' && !this.is('php', 'r')) marks.push(this.pathAt(at + 1));
      start = at;
    }
    return { start, marks };
  }

  private isAnnotation(index: number): boolean {
    for (let at = index, steps = 0; at >= 0 && steps < 8; at--, steps++) {
      if (this.text(at) === '@') return !this.is('ruby', 'php', 'r');
      if (this.text(at) === ')' ) { at = this.pairs[at]; if (at < 0) return false; continue; }
      if (!this.isWord(at) && this.text(at) !== '.') return MODIFIERS.has(this.text(index));
    }
    return MODIFIERS.has(this.text(index));
  }

  /** `[JsonProperty("name", Order = 1)]` in C# makes a JsonPropertyAttribute and sets its Order. */
  private findAttributes(): void {
    for (let open = 0; open < this.tokens.length; open++) {
      if (this.text(open) !== '[' || this.pairs[open] < 0) continue;
      const before = this.text(open - 1), close = this.pairs[open];
      const isFirst = open === 0 || ['{', '}', ';', '(', ',', '<'].includes(before) || (before === ']' && this.attributeEnds.has(open - 1));
      if (!isFirst || !(this.isWord(close + 1) || this.text(close + 1) === '[' || this.text(close + 1) === '(') || ['is', 'as', 'switch', 'with'].includes(this.text(close + 1))) continue;
      const names: number[] = [];
      for (let item = open + 1; item < close; item = this.nextPiece(item, close)) {
        let at = this.text(item + 1) === ':' ? item + 2 : item;
        while (this.isWord(at) && ['.', '::'].includes(this.text(at + 1))) at += 2;
        if (!this.isName(at)) { names.length = 0; break; }
        names.push(at);
      }
      if (!names.length) continue;
      this.attributeEnds.add(close);
      for (const at of names) {
        const token = this.tokens[at];
        if (!token.text.endsWith('Attribute')) this.tokens[at] = { ...token, text: `${token.text}Attribute` };
        this.attributes.add(at);
        const from = Math.max(at + 1, this.afterGeneric(at + 1));
        if (this.text(from) !== '(') continue;
        const end = this.pairs[from];
        for (let item = from + 1; item < end; item = this.nextPiece(item, end)) if (this.isName(item) && this.text(item + 1) === '=') this.settings.set(item, this.tokens[at].text);
      }
    }
  }
  /** `#[arg(default_value = "a", value_parser = check)]` uses `check` and nothing else. */
  private readRustAttribute(open: number): void {
    if (this.text(open) !== '[' || this.pairs[open] < 0) return;
    const head = this.text(open + 1);
    if (head === 'derive') { this.done.add(open + 1); return; }
    const isPlain = RUST_ATTRIBUTES.has(head) && this.text(open + 2) !== '::';
    const read = (from: number, end: number): void => {
      for (let at = from; at < end; at = this.nextPiece(at, end)) {
        let last = at;
        while (this.text(last + 1) === '::') last += 2;
        const next = this.text(last + 1);
        if (at === open + 1 ? isPlain : isPlain || next === '=') for (let name = at; name <= last; name++) this.done.add(name);
        else if (at !== open + 1 && this.isName(last) && [',', ')', '('].includes(next)) this.loose.add(last);
        if (next === '(' && this.pairs[last + 1] > 0) read(last + 2, this.pairs[last + 1]);
      }
    };
    read(open + 1, this.pairs[open]);
  }
  /** `__attribute__((constructor))`, also when a macro writes it. */
  private isRunByItself(name: number): boolean {
    for (let at = name - 1; at >= 0 && at > name - 20 && ![';', '}', '{'].includes(this.text(at)); at--) if (['constructor', 'destructor', '__constructor__', '__destructor__'].includes(this.text(at)) && this.text(at - 1) === '(') return true;
    return false;
  }

  /** Names that only the macro of an attribute understands. */
  private loose = new Set<number>();
  private attributes = new Set<number>();
  private readonly attributeEnds = new Set<number>();
  /** The names before `=` in an attribute, with the name of the attribute. */
  private settings = new Map<number, string | Chain>();

  /** Whether a name in C# stands where only a type can: `Formatting? format`, `new Formatting`, `List<Formatting>`. */
  private isTypePlace(index: number): boolean {
    const before = this.text(index - 1);
    if (['new', 'as', 'is', 'typeof'].includes(before) || (before === '(' && this.text(index - 2) === 'typeof')) return true;
    let at = this.afterGeneric(index + 1);
    if (at < index + 1) at = index + 1;
    if (before === '<' && ['>', ','].includes(this.text(at))) return true;
    const isMaybe = this.text(at) === '?';
    if (isMaybe) at++;
    while (this.text(at) === '[' && [']', ','].includes(this.text(at + 1)) && this.pairs[at] > at) at = this.pairs[at] + 1;
    return this.isName(at) && (!isMaybe || ['=', ';', ',', ')', '{', '=>', '('].includes(this.text(at + 1)));
  }

  private pathAt(index: number): string {
    let at = index;
    while (['.', '::', '\\', ':'].includes(this.text(at + 1)) && this.isWord(at + 2)) at += 2;
    return this.text(at);
  }

  private extent(symbol: SymbolNode, name: number): { end: number; body: number } {
    let last = name;
    while (last + 1 < this.tokens.length && this.tokens[last + 1].line <= symbol.endLine) last++;
    if (this.language.noBraces) return { end: last, body: name };
    for (let at = name + 1; at <= last; at++) {
      const text = this.text(at);
      if (text === '(' || text === '[') { at = this.after(at) - 1; continue; }
      if (text === '{') return { end: Math.min(last, this.after(at) - 1), body: at };
      if (text === ';' || (text === '}' && this.pairs[at] < name)) return { end: at - 1, body: at };
    }
    return { end: last, body: last };
  }

  /** What the line that declares a symbol says: parameters, result, and bases. */
  private readHead(owner: Owner): void {
    const { symbol, name } = owner;
    const { language, facts } = this;
    const isMember = symbol.id.slice(symbol.id.indexOf('::') + 2).includes('.');
    // .NET runs `static User() {...}` by itself.
    if (this.is('csharp') && this.text(name - 1) === 'static') facts.open.push([symbol.id, symbol.startLine]);
    if (language.family === 'c' && (symbol.kind === 'function' || symbol.kind === 'method' && !symbol.scope) && this.text(name + 1) === '(' && this.text(this.after(name + 1)) !== '{' && this.text(owner.body) !== '{') (facts.partial ??= []).push(symbol.id);
    if (this.is('cpp') && symbol.kind === 'function' && this.text(name + 1) === '(' && this.isWord(name + 2) && this.text(name + 3) === ',' && this.isWord(name + 4) && this.text(name + 5) === ')' && this.text(name + 6) === '{') {
      const known = (facts.fixtures ??= {})[symbol.id] ??= [];
      if (!known.includes(this.text(name + 2))) known.push(this.text(name + 2));
    }
    if (this.is('dart') && this.text(name - 1) === 'extension') {
      (facts.partial ??= []).push(symbol.id);
      // `a - b` can use the operator of an extension, and doesn't say so.
      if (this.tokens.slice(owner.body, this.after(owner.body)).some(token => token.text === 'operator')) facts.open.push([symbol.id, symbol.startLine]);
    }
    if (language.family === 'c' && symbol.kind === 'function' && this.isRunByItself(name)) facts.open.push([symbol.id, symbol.startLine]);
    const isRun = owner.marks.some(mark => mark && !QUIET_MARKS.has(mark)) || language.entries.test(symbol.name);
    // Who runs `static void main` or an `@Test` method uses its class too.
    if ((isRun || /^main$/i.test(symbol.name)) && isMember && ['java', 'kotlin', 'csharp'].includes(language.name) && symbol.kind === 'method') for (let id = symbol.id.slice(0, symbol.id.lastIndexOf('.')); id.includes('::'); id = id.includes('.', id.indexOf('::')) ? id.slice(0, id.lastIndexOf('.')) : '') facts.open.push([id, symbol.startLine]);
    if (isRun || (isMember && language.called.test(symbol.name.replace(/^self\./, '')))) facts.open.push([symbol.id, symbol.startLine]);
    if (symbol.kind === 'type_alias' && this.is('swift')) {
      // `typealias Spec = Shape & Named` has what both have.
      const facts: ClassFacts = this.facts.classes[symbol.id] ??= { bases: [], fields: {} };
      let at = owner.name + 1;
      while (at <= owner.end && this.text(at) !== '=') at++;
      for (at++; at <= owner.end; at++) { const type = this.type(at); if (!type || type.type[0] === '=>') break; facts.bases.push(type.type); at = type.end; if (this.text(at) !== '&') break; }
      if (facts.bases.length > 1) return;
    }
    if (symbol.kind === 'type_alias') {
      const given = this.text(name + 1) === '=' ? this.type(name + 2) : this.is('go') ? this.type(name + 1) : language.family === 'c' ? this.type(owner.start + 1) : undefined;
      if (given) facts.results[symbol.id] = ['typed', given.type];
      if (this.is('kotlin')) {
        // `typealias Converter = User.(String) -> Unit`
        const words: string[] = [];
        for (let at = name + 1; at <= owner.end && !(this.isNewLine(at) && this.text(at - 1) !== '='); at++) words.push(this.text(at));
        (facts.overloads ??= {})[symbol.id] = [[0, 0, words.slice(words.indexOf('=') + 1).filter(word => word !== ',').join(' ')]];
      }
      return;
    }
    if (CLASSES.has(symbol.kind)) { this.readBases(owner); return; }
    if (symbol.kind !== 'function' && symbol.kind !== 'method') {
      const doc = this.docAt(owner.start);
      const given = this.orDoc(this.declaredType(name), doc?.vars.get('') ?? doc?.vars.get(this.text(name)));
      if (!given && this.is('java') && symbol.kind === 'constant' && isMember) {
        // `RED(255)` in an enum runs its constructor.
        const around = symbol.id.slice(0, symbol.id.lastIndexOf('.'));
        facts.results[symbol.id] ??= ['self', around];
        if (this.text(name + 1) === '(') this.use(symbol.id, this.tokens[name], ['self', around], true, name + 1);
        return;
      }
      if (given && doc) this.setDocField(symbol.id, this.fieldName(name), given);
      // `val User.isNew: Boolean`
      const receiver = this.is('kotlin') && this.receiverBefore(name);
      if (receiver) ((facts.overloads ??= {})[symbol.id] ??= []).push([0, 0, `this ${receiver}`]);
      if (given) facts.results[symbol.id] ??= given;
      else if (['=', ':=', ...this.is('dart') ? ['=>'] : []].includes(this.text(name + 1))) facts.results[symbol.id] ??= this.value(name + 2);
      return;
    }
    let open = Math.max(name + 1, this.afterGeneric(name + 1));
    // `def name=(value)`
    if (this.is('ruby') && /[^\w?!]$/.test(symbol.name)) while (this.text(open) !== '(' && open < owner.end && this.tokens[open + 1]?.line === this.tokens[name].line) open++;
    if (this.text(open) === '<-' || (this.is('r') && this.text(open) === '=')) open += 2;
    const hasParameters = this.text(open) === '(';
    const end = hasParameters ? this.after(open) : open;
    if (hasParameters) this.readParameters(open, owner);
    if (this.is('go') && hasParameters) {
      if (isMember) (facts.sizes ??= {})[symbol.id] = this.sizeOf(open);
      // `(user *User, err error)` declares its results.
      if (this.text(end) === '(') this.readParameters(end);
    }
    else if (this.is('ruby') && !this.isNewLine(open)) this.readParameters(open - 1, owner, this.lineEnd(open));
    const result = this.resultType(name, end);
    const given = this.orDoc(result && ['typed', result], this.docAt(owner.start)?.result);
    if (this.is('swift') && hasParameters) this.readTakes(symbol.id, open);
    if (this.language.overloads && hasParameters && !(this.is('csharp') && this.text(name - 1) === '.')) ((facts.overloads ??= {})[symbol.id] ??= []).push(this.overloadAt(open, given, name));
    if (given) facts.results[symbol.id] ??= given;
    else if (this.text(end) === '=' && this.is('kotlin')) {
      this.resultsAt.set(end + 1, undefined);
      this.later.push(() => { const value = this.resultsAt.get(end + 1); if (value && value[0] !== 'unknown') facts.results[symbol.id] ??= value; });
    }
    else if (this.text(end) === '=>') facts.results[symbol.id] ??= this.value(end + 1);
    else if (this.is('ruby', 'r', 'php', 'dart', 'mojo')) this.readResults(owner);
  }

  private setDocField(id: string, name: string, value: Chain): void {
    const dot = id.lastIndexOf('.');
    if (dot > id.indexOf('::')) (this.facts.classes[id.slice(0, dot)] ??= { bases: [], fields: {} }).fields[name] = value;
  }

  /** How many parameters there are between these brackets. */
  private sizeOf(open: number): number {
    const end = this.after(open) - 1;
    let size = 0;
    for (let at = open + 1; at < end; at = this.nextPiece(at, end)) size++;
    return size;
  }

  private lineEnd(index: number): number {
    let at = index;
    while (at < this.tokens.length && this.tokens[at].line === this.tokens[index].line) at++;
    return at;
  }

  private resultType(name: number, end: number): NamedType | undefined {
    const { typed } = this.language;
    if (this.is('go')) return this.isNewLine(end) || this.text(end) === '{' ? undefined : this.type(end)?.type;
    let at = end;
    while (['throws', 'rethrows', 'async', 'const', 'noexcept', 'override', 'final', 'raises', 'mutating'].includes(this.text(at))) at++;
    if (this.text(at) === '->' || (this.text(at) === ':' && (this.is('kotlin', 'php')))) return this.type(at + 1)?.type;
    return typed === 'before' ? this.typeBefore(name)?.type : undefined;
  }

  /** The type written before a name, as in `final List<User> all`. */
  private typeBefore(name: number): { type: NamedType; start: number } | undefined {
    let target = name;
    while (['::', '.'].includes(this.text(target - 1)) && this.isWord(target - 2)) target -= 2;
    let start = this.headOf(target).start;
    if (this.is('dart') && this.text(target - 1) === 'get') target--;
    for (; start < target; start++) {
      const text = this.text(start);
      if (text === '@') { start = (this.text(start + 2) === '(' ? this.after(start + 2) : start + 2) - 1; continue; }
      if (text === '#' || text === '[') { start = this.after(text === '#' ? start + 1 : start) - 1; continue; }
      if (text === '<') { start = Math.max(start, this.afterGeneric(start) - 1); continue; }
      if (text === 'template') continue;
      if (!MODIFIERS.has(text)) break;
    }
    const type = start < target ? this.type(start) : undefined;
    return type && type.end === target ? { type: type.type, start } : undefined;
  }

  private declaredType(name: number): Chain | undefined {
    const { typed } = this.language;
    if (typed === 'colon' && this.text(name + 1) === ':') {
      const type = this.type(name + 2);
      return type && ['typed', type.type];
    }
    if (typed === 'after') {
      const type = this.type(name + 1);
      return type && !this.isNewLine(name + 1) ? ['typed', type.type] : undefined;
    }
    if (typed === 'before') {
      const type = this.typeBefore(name);
      return type && !this.language.lets.has(type.type[0]) ? ['typed', type.type] : undefined;
    }
    return undefined;
  }

  private readBases({ symbol, name, body, end }: Owner): void {
    const facts: ClassFacts = this.facts.classes[symbol.id] ??= { bases: [], fields: {} };
    let at = Math.max(name + 1, this.afterGeneric(name + 1));
    // `class Cache internal constructor(...)`
    if (this.is('kotlin')) { let open = at; while (this.isWord(open) || this.text(open) === '@') open++; if (this.text(open) === '(' && this.text(open - 1) === 'constructor') at = open; }
    if (this.text(at) === '(' && !this.is('mojo')) {
      for (const [index, value] of this.parameters(at)) {
        facts.fields[this.fieldName(index)] = value;
        this.declared.set(index, value);
      }
      at = this.after(at);
    }
    const stop = this.language.noBraces ? Math.min(end + 1, this.is('mojo') ? this.after(at) : this.lineEnd(name)) : Math.min(body, end + 1);
    while (at < stop) {
      const text = this.text(at);
      if (text === 'where' && this.is('swift')) this.readWhere(symbol, name, at, stop, end, facts);
      if (text === 'where' || text === '=') break;
      if (this.isNewLine(at) && this.language.noBraces && !this.is('mojo')) break;
      if (text === 'permits') { at = this.nextPiece(at, stop); while (at < stop) at = this.nextPiece(at, stop); break; }
      if (!this.isWord(at) || (this.language.keywords.has(text) && !this.language.plain.has(text))) { at++; continue; }
      const type = this.type(at);
      if (!type) { at++; continue; }
      facts.bases.push(type.type);
      at = Math.max(at + 1, type.end);
      while (this.text(at) === '(') at = this.after(at);
    }
  }

  /** `where Self: Named` */
  private readWhere(symbol: SymbolNode, name: number, where: number, stop: number, end: number, facts: ClassFacts): void {
    const types: NamedType[] = [];
    for (let at = where + 1; at < stop; at++) {
      if (this.text(at) !== 'Self' || ![':', '=='].includes(this.text(at + 1))) continue;
      for (at += 2; at < stop; at++) { const type = this.type(at); if (!type) break; types.push(type.type); at = type.end; if (this.text(at) !== '&') break; }
    }
    if (!types.length) return;
    if (!symbol.name.endsWith('+ext')) { facts.bases.push(...types); return; }
    for (const owner of this.owners) if (owner.name >= name && owner.name <= end) (this.facts.also ??= {})[owner.symbol.id] = types;
  }

  private fieldName(index: number): string { return this.text(index).replace(/^\$/, ''); }

  /** The names between brackets that hold something, with what they hold. */
  private parameters(open: number, end = this.after(open) - 1): Array<[number, Chain]> {
    const { typed } = this.language;
    const result: Array<[number, Chain]> = [];
    if (typed === 'after') {
      let waiting: number[] = [];
      const alone: number[] = [];
      for (let at = open + 1; at < end; at = this.nextPiece(at, end)) {
        if (this.isName(at) && at + 1 < end && this.text(at + 1) !== ',' && this.text(at + 1) !== '.' && !(this.text(at + 1) === '[' && this.type(at)?.end === this.nextPiece(at, end))) {
          const type = this.type(at + 1);
          for (const index of [...waiting, at]) result.push([index, type ? ['typed', type.type] : UNKNOWN]);
          waiting = [];
        } else if (this.isName(at) && (this.text(at + 1) === ',' || at + 1 === end)) { waiting.push(at); alone.push(at); }
      }
      return result;
    }
    for (let at = open + 1; at < end;) {
      const next = this.nextPiece(at, end);
      const stop = this.text(next - 1) === ',' ? next - 1 : next;
      const found = this.parameter(at, stop);
      if (found) result.push(found);
      at = Math.max(next, at + 1);
    }
    return result;
  }

  private parameter(start: number, end: number): [number, Chain] | undefined {
    const { typed } = this.language;
    if (typed === 'colon') {
      for (let at = start; at < end; at++) {
        if (this.text(at) !== ':' || !this.isWord(at - 1)) continue;
        // `@get:JvmName("name") val name: String`
        if (this.text(at - 2) === '@') { at = this.text(at + 2) === '(' ? this.after(at + 2) - 1 : at + 1; continue; }
        const type = this.type(at + 1);
        return [at - 1, type ? ['typed', type.type] : UNKNOWN];
      }
      const last = this.isName(start) ? start : start + 1;
      return this.isName(last) && /^[a-z_]/.test(this.text(last)) && last === end - 1 ? [last, UNKNOWN] : undefined;
    }
    if (typed === 'none') {
      const at = this.isName(start) ? start : start + 1;
      return this.isName(at) ? [at, UNKNOWN] : undefined;
    }
    let stop = start;
    while (stop < end && this.text(stop) !== '=' && !(this.is('dart') && this.text(stop) === ':')) stop = ['(', '<'].includes(this.text(stop)) ? Math.max(stop + 1, this.text(stop) === '(' ? this.after(stop) : this.afterGeneric(stop)) : stop + 1;
    // Dart's `[...]` and `{...}` around parameters that can be left out.
    if (this.is('dart') && ['[', '{'].includes(this.text(start))) {
      for (const [index, value] of this.parameters(start)) this.declared.set(index, value);
      return undefined;
    }
    while (this.text(stop - 1) === ']' && this.pairs[stop - 1] > start) stop = this.pairs[stop - 1];
    let name = stop - 1;
    if (this.text(name) === ')' && this.language.family === 'c') {
      // `int (*step)(int)`
      for (let at = start; at < stop; at++) if (this.text(at) === '*' && this.text(at - 1) === '(' && this.isName(at + 1)) return [at + 1, ['typed', ['=>', ['']]]];
      return undefined;
    }
    if (!this.isName(name)) return undefined;
    if (this.text(name - 1) === '.' && this.is('dart')) return undefined;
    if (name === start) return this.is('php') || !this.language.keywords.has(this.text(name)) && /^[a-z_$]/.test(this.text(name)) ? [name, UNKNOWN] : undefined;
    let from = start;
    while (from < name && (MODIFIERS.has(this.text(from)) || this.text(from) === '@' || this.text(from - 1) === '@' || this.text(from) === '#' || this.text(from) === '[' || this.text(from) === '(' || this.text(from) === 'this')) {
      from = ['[', '('].includes(this.text(from)) ? this.after(from) : from + 1;
    }
    const type = from < name ? this.type(from) : undefined;
    return [name, type && type.end === name && !(this.is('cpp') && type.type[0] === 'auto') ? ['typed', type.type] : UNKNOWN];
  }

  /** The last index of a block, or the index after a value. */
  private valueStop(body: number): number {
    if (this.text(body) === '{') return this.after(body) - 1;
    let end = body;
    for (; end < this.tokens.length && ![',', ';', ')', ']', '}'].includes(this.text(end)); end++) if (['(', '[', '{'].includes(this.text(end))) end = this.after(end) - 1;
    return end;
  }

  /** Names declared from `start` on are gone after the block or the value that follows `at`. */
  private addScope(start: number, at: number): void {
    let body = at;
    while (body < at + 20 && !['{', '=>', '->', ';', ',', ')', ''].includes(this.text(body))) body = ['(', '['].includes(this.text(body)) ? this.after(body) : body + 1;
    if (this.text(body) === '->' && this.text(body + 1) !== '{') while (this.is('cpp') && body < at + 20 && this.text(body) !== '{') body++;
    if (this.text(body) === '=>' || (this.text(body) === '->' && !this.is('cpp'))) body++;
    else if (this.text(body) !== '{') return;
    let end = this.valueStop(body);
    while (this.text(end + 1) === 'else' && !this.is('rust')) { let next = end + 2; while (next < end + 40 && this.text(next) !== '{') next++; if (this.text(next) !== '{') break; end = this.after(next) - 1; }
    this.scopes.set(start, Math.max(end, this.scopes.get(start) ?? 0));
  }

  /** What the PHP comment before a token says. */
  private docAt(index: number): PhpDoc | undefined {
    const text = this.tokens[index]?.doc;
    return text === undefined ? undefined : readPhpDoc(text);
  }

  private orDoc(value: Chain | undefined, doc: Chain | undefined): Chain | undefined {
    return doc && (!value || value[0] === 'unknown' || (value[0] === 'typed' && LOOSE.has(value[1][0])) || (doc[0] === 'typed' && this.language.self.has(doc[1][0]))) ? doc : value;
  }

  private readParameters(open: number, owner?: Owner, end?: number): void {
    if (!owner && end === undefined) this.addScope(open, this.after(open));
    const doc = owner && this.docAt(owner.start);
    for (const [index, given] of this.parameters(open, end)) {
      const value = this.orDoc(given, this.docAt(index)?.vars.values().next().value ?? doc?.params.get(this.text(index)))!;
      this.declared.set(index, value);
      if (end === undefined) this.startsAt.set(index, this.after(open) - 1);
      // PHP's `__construct(private Engine $engine)` makes a field too.
      if (this.is('php') && owner && ['private', 'public', 'protected', 'readonly'].some(word => this.wordsBefore(index).includes(word))) {
        const type = this.classOf(owner);
        if (type) (this.facts.classes[type] ??= { bases: [], fields: {} }).fields[this.fieldName(index)] = value;
      }
    }
  }

  private wordsBefore(index: number): string[] {
    const found: string[] = [];
    for (let at = index - 1; at >= 0 && !['(', ',', ')'].includes(this.text(at)); at--) found.push(this.text(at));
    return found;
  }

  /** The symbol of the class that a member belongs to, when it is in this file. */
  private classOf(owner: Owner): string | undefined {
    const id = owner.symbol.id;
    if (CLASSES.has(owner.symbol.kind)) return id;
    const dot = id.lastIndexOf('.');
    return dot > id.indexOf('::') ? id.slice(0, dot) : undefined;
  }

  private ownClassName(): string {
    const id = this.around.length ? this.classOf(this.around.at(-1)!) : undefined;
    return id ? id.slice(id.indexOf('::') + 2).replace(/\+ext$/, '') : '';
  }

  /** What a function without a written result type gives. */
  private readResults(owner: Owner): void {
    const results: number[] = [];
    for (let at = owner.name + 1; at <= owner.end; at++) if (this.text(at) === 'return' && !this.isNewLine(at + 1)) results.push(at + (this.is('r') ? 2 : 1));
    if (this.is('ruby', 'r')) {
      // The last line is what it gives.
      let at = owner.end - 1;
      while (at > owner.name && !this.isNewLine(at)) at--;
      if (at > owner.name) results.push(at);
    }
    if (results.length) this.later.push(() => {
      const values = results.slice(0, 6).map(at => this.resultsAt.get(at) ?? UNKNOWN).filter(value => value[0] !== 'unknown');
      if (values.length) this.facts.results[owner.symbol.id] ??= values.length === 1 ? values[0] : ['any', values];
    });
    for (const at of results) this.resultsAt.set(at, undefined);
  }
  private readonly later: Array<() => void> = [];
  /** Values that are read when the code around them is, so that its names are known. */
  private readonly resultsAt = new Map<number, Chain | undefined>();

  // ── Names that the code declares ─────────────────────────

  private findDeclarations(): void {
    const { tokens, language } = this;
    for (let index = 0; index < tokens.length; index++) {
      const text = this.text(index);
      if (!text) continue;
      if (['if', 'while', 'for', 'switch', 'match', 'guard'].includes(text)) this.conditions.add(tokens[index].line);
      switch (text) {
        case 'for': case 'foreach':
          this.findLoop(index);
          if (!language.noBraces) this.addLoopScope(index);
          break;
        case 'if': case 'switch': if (this.is('go', 'rust')) this.addLoopScope(index); break;
        case 'catch':
          if (this.text(index + 1) === '(' && language.typed === 'colon') this.readParameters(index + 1);
          break;
        case '=>': case '->': if (language.family !== 'c') this.findLambda(index); break;
        case '<-': case '=': if (this.is('r') && (text === '<-' || this.isNewLine(this.startOfR(index - 1)))) this.useReplacing(index - 1); break;
        case 'in': if (this.is('swift')) this.findBlockParameters(index); break;
        case 'func':
          if (this.is('go') && this.text(index + 1) === '(') {
            this.readParameters(index + 1);
            // `func (a *App) Go(x int)`: the receiver comes first.
            if (this.isWord(index + 1 + 0) === false && this.isName(this.after(index + 1)) && this.text(this.after(index + 1) + 1) === '(') this.readParameters(this.after(index + 1) + 1);
          }
          break;
        case 'function': case 'fn': {
          // PHP's functions without a name.
          const open = this.text(index + 1) === '&' ? index + 2 : index + 1;
          if (this.is('php') && this.text(open) === '(') this.readParameters(open);
          break;
        }
        case '|': if (this.is('rust', 'ruby')) index = this.findBarParameters(index); break;
        case ']':
          if (language.family === 'c' && this.text(index + 1) === '(' && ['{', '->', 'mutable'].includes(this.text(this.after(index + 1))) && !this.isWord(this.pairs[index] - 1)) this.readParameters(index + 1);
          break;
        case '(':
          // A method in a class without a name: `void run(Task task) {`.
          if (this.is('java', 'csharp', 'cpp') && this.isName(index - 1) && (this.isName(index - 2) || language.plain.has(this.text(index - 2)) || ['>', ']', '*', '&'].includes(this.text(index - 2))) && ['{', 'throws'].includes(this.text(this.after(index)))) this.readParameters(index);
          if (this.is('dart') && !this.isWord(index - 1) && this.text(index - 1) !== '>' && this.text(this.after(index)) === '{') this.readParameters(index);
          break;
        case 'as': case 'rescue':
          if (this.is('mojo') && this.isName(index + 1)) this.declared.set(index + 1, UNKNOWN);
          break;
        default: break;
      }
    }
  }

  private addLoopScope(index: number): void {
    let at = this.text(index + 1) === '(' ? this.after(index + 1) : index + 1;
    // The first brace that is not part of a value such as `User{}`.
    while (at < index + 80 && at < this.tokens.length && this.text(at) !== ';' && !(this.text(at) === '{' && (!this.is('go') || this.tokens[at + 1]?.line !== this.tokens[at].line || this.text(at + 1) === '}' || !['{', ',', ';', '.', ')', '[', '('].includes(this.text(this.after(at))) || this.text(this.after(at)) === ';' && this.text(index) === 'for'))) at = ['(', '['].includes(this.text(at)) ? this.after(at) : at + 1;
    if (this.text(at) === ';' && this.is('go')) { while (at < index + 120 && !(this.text(at) === '{' && this.tokens[at + 1]?.line !== this.tokens[at].line)) at++; }
    if (this.text(at) === '{') this.addScope(index, at);
  }

  private findLoop(index: number): void {
    const open = this.text(index + 1) === '(' ? index + 1 : index;
    const end = open > index ? this.after(open) - 1 : Math.min(this.tokens.length, index + 40);
    const isC = this.language.typed === 'before';
    for (let at = open + 1; at < end; at++) {
      const text = this.text(at);
      if (text === ';' || text === '{') return;
      if (this.is('go') && (text === ':=' || text === '=') && this.text(at + 1) === 'range') {
        const names = this.namesIn(open + 1, at);
        names.forEach((name, position) => this.declared.set(name, position === 1 ? () => ['item', this.value(at + 2)] : UNKNOWN));
        return;
      }
      if (this.is('php') && text === 'as') {
        for (const name of this.namesIn(at + 1, end)) this.declared.set(name, this.text(name + 1) === '=>' ? UNKNOWN : () => ['item', this.value(open + 1)]);
        return;
      }
      if (text !== 'in' && !(text === ':' && isC)) continue;
      const names = this.namesIn(open + 1, at);
      const name = names.at(-1);
      if (name === undefined) return;
      const typed = isC && names.length > 1 ? this.declaredType(name) : undefined;
      if (isC) { this.declared.set(name, typed ?? (() => ['item', this.value(at + 1)])); return; }
      names.forEach((item, position) => this.declared.set(item, names.length > 1 ? () => ['part', ['item', this.value(at + 1)], position] : () => ['item', this.value(at + 1)]));
      return;
    }
  }

  private namesIn(start: number, end: number): number[] {
    const found: number[] = [];
    for (let at = start; at < end; at++) if (this.isName(at) && !this.language.member.has(this.text(at - 1)) && !(this.text(at - 1) === ':' && this.language.typed === 'colon')) found.push(at);
    return found;
  }

  private findLambda(index: number): void {
    const before = this.text(index - 1);
    if (this.is('rust')) {
      if (this.text(index) === '=>') this.findPattern(index);
      return;
    }
    if (this.is('php', 'go', 'r', 'ruby', 'mojo')) return;
    if (this.is('kotlin', 'swift')) { if (this.is('kotlin')) this.findBlockParameters(index); return; }
    if (before === ')') {
      const open = this.pairs[index - 1];
      if (open >= 0 && (!this.isWord(open - 1) || this.text(open - 1) === 'async' || this.text(open - 1) === 'return')) this.readParameters(open);
    } else if (this.isName(index - 1) && !['case', ',', '.', '::'].includes(this.text(index - 2)) && !this.done.has(index - 1)) { this.declared.set(index - 1, UNKNOWN); this.addScope(index - 1, index); }
  }

  /** `{ a, b -> ... }` and Swift's `{ a, b in ... }`. */
  private findBlockParameters(index: number): void {
    const found: number[] = [];
    for (let at = index - 1; at >= 0 && at > index - 40; at--) {
      const text = this.text(at);
      if (text === '{') {
        if (this.is('kotlin') && this.text(at - 1) === ')' && this.text(this.pairs[at - 1] - 1) === 'when') return;
        if (this.is('kotlin') && this.text(at - 1) === 'when') return;
        for (const name of found) {
          const type = this.text(name + 1) === ':' ? this.type(name + 2) : undefined;
          const isFirst = this.is('kotlin', 'swift') && name === found.at(-1) && this.text(name - 1) === '{';
          this.declared.set(name, type ? ['typed', type.type] : isFirst ? () => { const call = this.calls.get(at); return call ? ['given', call.callee, 'it', call.size] : UNKNOWN; } : UNKNOWN);
        }
        this.named.add(at);
        return;
      }
      if (['for', 'is', '}', ';', '=', '.'].includes(text)) return;
      if (this.isName(at) && ['{', ',', '('].includes(this.text(at - 1))) found.push(at);
    }
  }

  /** The names that an arm of a Rust `match` takes out of the value. */
  private findPattern(index: number): void {
    let guard = index;
    const names: number[] = [];
    for (let at = index - 1; at >= 0 && at > index - 60; at--) {
      const text = this.text(at);
      if (text === '}' || text === ')' || text === ']') {
        const open = this.pairs[at];
        if (text === '}' && !this.isWord(open - 1)) break;
        names.push(...this.patternNames(open + 1, at));
        at = open;
        continue;
      }
      if (text === 'if') { guard = at; names.length = 0; continue; }
      if (text === ',' || text === '{' || text === ';' || text === '') break;
      names.push(...this.patternNames(at, at + 1));
    }
    for (const name of names) if (name < guard) this.declared.set(name, UNKNOWN);
    if (names.length) this.addScope(Math.min(...names), index);
  }

  private patternNames(start: number, end: number): number[] {
    return this.namesIn(start, end).filter(at => /^[a-z_]/.test(this.text(at)) && !['(', '::', '!', '{', ':'].includes(this.text(at + 1)));
  }

  private findBarParameters(index: number): number {
    const before = this.text(index - 1);
    const starts = this.is('ruby') ? ['{', 'do'] : ['(', ',', '=', 'move', '{', ';', 'return', '=>', '&', '['];
    if (!starts.includes(before)) return index;
    let end = index + 1;
    while (end < this.tokens.length && this.text(end) !== '|') {
      // `A { .. } | B { .. } => value` is a choice of patterns.
      if ([';', '=>', '}', ')', ']'].includes(this.text(end))) return index;
      end = ['(', '[', '{'].includes(this.text(end)) ? this.after(end) : end + 1;
    }
    this.readParameters(index, undefined, end);
    if (this.is('rust')) this.scopes.set(index, this.valueStop(this.text(end + 1) === '->' ? this.type(end + 2)?.end ?? end + 1 : end + 1));
    for (let at = index + 1; at < end; at++) if (this.text(at) === '(') for (const name of this.patternNames(at + 1, this.after(at) - 1)) this.declared.set(name, UNKNOWN);
    return end;
  }

  // ── Reading the code ─────────────────────────────────────

  private visitAll(): void {
    for (const owner of this.is('kotlin') ? this.owners : []) if (!this.isGivenTo(owner)) this.bodies.add(owner.body);
    if (this.is('ruby')) this.findRubyBlocks();
    this.findDeclarations();
    this.visit();
    for (const run of this.later) run();
  }

  /** Whether the first brace is in the value, as in `fun name() = apply { ... }`. */
  private isGivenTo({ symbol, name, body }: Owner): boolean {
    if (CLASSES.has(symbol.kind)) return false;
    for (let at = name + 1; at < body; at = ['(', '['].includes(this.text(at)) ? this.after(at) : at + 1) if (this.text(at) === '=' || this.text(at) === 'by') return true;
    return false;
  }

  private get owner(): string { return this.around.at(-1)?.symbol.id ?? this.fileId; }

  private set(name: string, value: Chain): void {
    this.undo.push([name, this.names.get(name)]);
    this.names.set(name, steps(value) > MAX_STEPS ? UNKNOWN : value);
  }

  private back(mark: number): void {
    while (this.undo.length > mark) {
      const [name, value] = this.undo.pop()!;
      if (value) this.names.set(name, value); else this.names.delete(name);
    }
  }

  /** What a block sets is gone after it. In Ruby a name from before the block keeps its new value. */
  private leave(mark: number): void {
    if (!this.is('ruby')) { this.back(mark); return; }
    const seen = new Set<string>();
    for (const [name, value] of this.undo.slice(mark)) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (!value) this.hide(name);
    }
  }

  private hide(name: string): void {
    this.undo.push([name, this.names.get(name)]);
    this.names.delete(name);
  }

  /** Ruby's `do ... end`, as the scope of the names that it sets. */
  private findRubyBlocks(): void {
    const open: number[] = [];
    let loop = -1;
    for (let index = 0; index < this.tokens.length; index++) {
      const token = this.tokens[index];
      const before = this.tokens[index - 1];
      const next = this.tokens[index + 1];
      if (token.kind !== 'word' || (next?.text === ':' && next.at === token.at + token.text.length) || (before && ['.', '&.', '::', 'def'].includes(before.text))) continue;
      const isFirst = !before || this.isNewLine(index) || ['then', 'else', 'do', 'begin', 'ensure', 'and', 'or', 'not'].includes(before.text) || (before.kind === 'mark' && ![')', ']', '}', '?', '!'].includes(before.text));
      switch (token.text) {
        case 'end': { const at = open.pop(); if (at !== undefined && this.text(at) === 'do') this.scopes.set(at, index); break; }
        case 'while': case 'until': case 'for': if (isFirst) { open.push(index); loop = token.line; } break;
        case 'do': if (loop === token.line) loop = -1; else open.push(index); break;
        case 'if': case 'unless': if (isFirst) open.push(index); break;
        case 'case': case 'begin': case 'class': case 'module': open.push(index); break;
        case 'def': {
          // `def name(x) = value` has no end.
          let at = index + 2;
          while (this.text(at) === '.') at += 2;
          const isSetter = this.text(at) === '=' && this.tokens[at].at === this.tokens[at - 1].at + this.tokens[at - 1].text.length;
          if (this.text(at) === '(') at = this.after(at);
          if (isSetter || this.text(at) !== '=' || this.tokens[at].line !== token.line) open.push(index);
          break;
        }
        default: break;
      }
    }
  }

  /** A PHP name lives on after the block it was set in. Then it holds the value from there or the one from before. */
  private join(mark: number): void {
    const before = new Map<string, Chain | undefined>();
    for (const [name, value] of this.undo.slice(mark)) if (!before.has(name)) before.set(name, value);
    for (const [name, value] of before) {
      const now = this.names.get(name);
      if (!value || !now || value === now) continue;
      const all = [...value[0] === 'any' ? value[1] : [value], ...now[0] === 'any' ? now[1] : [now]];
      this.set(name, ['any', [...new Set(all)].slice(-6)]);
    }
  }

  private visit(): void {
    const { tokens } = this;
    const isMain = tokens.length > 0 && !this.around.length;
    const blocks: number[] = [];
    const ends: Array<{ end: number; mark: number }> = [];
    let next = 0;
    for (let index = 0; index < tokens.length; index++) {
      if (isMain) {
        while (ends.length && ends.at(-1)!.end < index) { this.around.pop(); this.back(ends.pop()!.mark); }
        this.leaveScopes(index);
        if (this.is('ruby')) this.setWaiting(index);
        while (next < this.owners.length && this.owners[next].start <= index) {
          const owner = this.owners[next++];
          ends.push({ end: owner.end, mark: this.undo.length });
          this.around.push(owner);
          // A Ruby method does not see the variables around it.
          if (this.is('ruby') && ['def', 'class', 'module'].some(word => word === this.text(owner.start) || word === this.text(owner.name - 1) || word === this.text(owner.name - 3))) for (const name of [...this.names.keys()]) this.hide(name);
          for (const name of tokens[owner.name].define?.params ?? []) this.set(name, UNKNOWN);
        }
      }
      this.leaveScopes(index);
      this.setWaiting(index);
      if (this.resultsAt.has(index)) this.resultsAt.set(index, this.value(index));
      index = this.visitToken(index, blocks);
    }
    if (isMain) this.around.length = 0;
  }

  /** Before a new variable gets its value: `a = b(x => x)` sets `a` after the scope of `x`. */
  private leaveScopes(index: number): void {
    while (this.active.length && this.active.at(-1)!.end < index) this.leave(this.active.pop()!.mark);
  }

  /** A name has its new value from the end of the assignment on. */
  private setWaiting(index: number): void {
    if (!this.waiting.length) return;
    for (const { at, name, value } of this.waiting) if (at <= index) this.set(name, value);
    this.waiting = this.waiting.filter(item => item.at > index);
  }

  /** Reads one token, and returns the last index that it took. */
  private visitToken(index: number, blocks: number[]): number {
    const token = this.tokens[index];
    this.leaveScopes(index);
    this.setWaiting(index);
    const end = this.scopes.get(index);
    if (end !== undefined) this.active.push({ end, mark: this.undo.length });
    if (token.code && !(this.is('rust') && this.text(this.openAround(index) - 1) !== '!')) for (const code of token.code) this.visitInside(code);
    const text = this.text(index);
    // `/** @var User $user */` can stand before any statement.
    if (token.doc) for (const [name, value] of this.docAt(index)!.vars) if (name && name !== text) this.set(name, value);
    if (text === '{') blocks.push(this.undo.length);
    else if (text === '}') { while (this.receivers.length && this.receivers.at(-1)!.end <= index) this.receivers.pop(); const mark = blocks.pop(); if (mark !== undefined) { if (this.is('php')) this.join(mark); else this.leave(mark); } }
    if (text === '{' && this.is('kotlin')) this.openBlock(index);
    if (text === '{' && this.is('swift') && this.calls.has(index) && !this.named.has(index)) this.set('$0', ['given', this.calls.get(index)!.callee, 'it', 1]);
    if ((text === 'is' || text === '!is') && this.is('kotlin')) this.visitIs(index);
    this.inBlock = blocks.length > 0;
    if (token.kind === 'mark' && text !== '(') return index;
    if (token.kind === 'symbol') { this.visitSymbol(index); return index; }
    if (token.kind === 'text' && this.is('php')) this.visitPhpText(index);
    if (text === 'import' || text === 'use' || text === 'using' || text === 'from' || text === 'export') {
      const end = this.visitImport(index);
      if (end > index) return end;
    }
    if ((text === 'package' || text === 'namespace' || (text === 'module' && this.is('ruby'))) && this.isWord(index + 1)) {
      const path: string[] = [];
      let at = index + 1;
      while (this.isWord(at)) { path.push(...this.text(at).split('\\')); if (!['.', '::'].includes(this.text(at + 1))) break; at += 2; }
      this.facts.packages.push(path.join('.'));
      return text === 'module' ? index : at;
    }
    if (text === 'this' && this.is('csharp') && this.text(index + 1) === '[' && this.around.length) {
      // `public User this[string name]`
      const owner = this.around.at(-1)!.symbol;
      const type = CLASSES.has(owner.kind) ? this.typeBefore(index)?.type : undefined;
      if (type) { (this.facts.classes[owner.id] ??= { bases: [], fields: {} }).fields['[]'] ??= ['typed', type]; return index; }
    }
    if (text === 'subscript' && this.is('swift') && this.text(index + 1) === '(' && this.around.length) {
      const owner = this.around.at(-1)!.symbol;
      const end = this.after(index + 1);
      const type = CLASSES.has(owner.kind) && this.text(end) === '->' ? this.type(end + 1)?.type : undefined;
      if (type) (this.facts.classes[owner.id] ??= { bases: [], fields: {} }).fields['[]'] ??= ['typed', type];
    }
    if (text === 'instanceof' && this.is('php')) this.visitInstanceOf(index);
    if (text === 'impl' && this.is('rust')) this.visitImpl(index);
    if (text === 'extension' && this.is('swift', 'dart')) this.visitExtension(index);
    const given = this.declared.get(index);
    if (given) { this.declare(index, typeof given === 'function' ? given() : given); return index; }
    if (this.language.lets.has(text) && !(this.is('dart') && !this.isDartLet(index))) { this.visitLet(index); return index; }
    if (this.is('csharp') && (text === 'new' || text === 'with' && this.text(index + 1) === '{')) this.visitInitializer(index);
    const isPart = this.language.member.has(this.text(index - 1)) && !this.isBareReference(index - 1);
    // `write!(out, ...)` runs the method `write_fmt` of `out`.
    if ((text === 'write' || text === 'writeln') && this.is('rust') && this.text(index + 1) === '!') this.use(this.owner, token, ['member', UNKNOWN, 'write_fmt'], false);
    if (this.done.has(index)) return index;
    if (this.loose.has(index)) { this.use(this.owner, token, ['member', UNKNOWN, text], false); return index; }
    if (isPart && !this.follows(index)) {
      // `..name` in Dart, `.name` in Swift, and a member of something that is not a name.
      if (token.kind === 'word' && (!this.language.keywords.has(text) || (this.is('swift') && !['init', 'self', 'Type', 'Protocol'].includes(text)))) this.use(this.owner, token, ['member', this.is('swift') ? this.expected(index - 1) : UNKNOWN, text], this.isCalled(index + 1));
      return index;
    }
    if (isPart) return index;
    if (this.is('rust') && this.around.at(-1)?.symbol.kind === 'enum' && this.isVariant(index)) return index;
    if (this.visitDeclaration(index)) return index;
    if (this.isLabel(index)) {
      // `User(name: "a")` sets a field of a struct that has no `init` of its own.
      const open = this.is('swift') && ['(', ','].includes(this.text(index - 1)) ? this.openAround(index) : -1;
      if (this.is('go') && this.text(this.openAround(index)) === '{' && !this.names.has(text)) this.use(this.owner, token, ['label', this.goKeyOf(index) as Chain ?? UNKNOWN, text], false);
      if (open > 0 && this.text(open) === '(' && /^[A-Z]/.test(this.text(open - 1)) && !this.language.keywords.has(this.text(open - 2))) this.use(this.owner, token, ['label', this.valueBefore(open - 1), text], false);
      return index;
    }
    const isCast = this.is('cpp') && text.endsWith('_cast');
    const needsMember = token.kind === 'text' || token.kind === 'number' || text === '(';
    const following = this.text(token.kind === 'mark' ? this.after(index) : index + 1);
    // In `a.b(1).c()` the brackets belong to `a.b`, and all of it is read.
    if (needsMember && this.language.member.has(following) && this.done.has((token.kind === 'mark' ? this.after(index) : index + 1) + 1)) return index;
    if (needsMember && !this.language.member.has(following) && !(following === '[' && this.is('cpp'))) return index;
    if (!this.isName(index) && !isCast && this.language.keywords.has(text) && !this.language.self.has(text) && !this.language.parent.has(text) && text !== 'new') return index;
    const step = this.chain(index, this.owner);
    if (step && text !== '(') this.visitAssignment(index, step);
    return index;
  }

  /** C#'s `new User { Name = "a" }` sets a property of the new object, and never one of the class around it. */
  private visitInitializer(index: number): void {
    const type = this.isName(index + 1) ? this.type(index + 1) : undefined;
    let open = type?.end ?? index + 1;
    while (this.text(open) === '(') open = this.after(open);
    if (this.text(open) !== '{') return;
    const isAnonymous = open === index + 1 && this.text(index) === 'new';
    const visit = (from: number, value: Chain): void => {
      const end = this.after(from) - 1;
      for (let at = from + 1; at < end; at = this.nextPiece(at, end)) {
        if (!this.isWord(at) || this.text(at + 1) !== '=') continue;
        if (isAnonymous) { this.done.add(at); continue; }
        this.settings.set(at, value);
        if (this.text(at + 2) === '{') visit(at + 2, ['member', value, this.text(at)]);
      }
    };
    visit(open, type ? ['typed', type.type] : UNKNOWN);
  }

  /** Whether the member here was read, or will be, with what stands before it. */
  private follows(index: number): boolean { return this.done.has(index); }

  private isDartLet(index: number): boolean { return this.text(index + 2) === '=' || this.text(index) === 'var'; }

  private visitInside(code: Token[]): void {
    const before = { tokens: this.tokens, pairs: this.pairs, declared: this.declared, done: this.done, loose: this.loose, scopes: this.scopes, active: this.active, startsAt: this.startsAt, waiting: this.waiting, attributes: this.attributes, settings: this.settings, calls: this.calls, named: this.named, receivers: this.receivers, bodies: this.bodies };
    ({ tokens: this.tokens, pairs: this.pairs } = pair(code));
    this.declared = new Map();
    this.done = new Set();
    this.loose = new Set();
    this.scopes = new Map();
    this.active = [];
    this.startsAt = new Map();
    this.waiting = [];
    this.attributes = new Set();
    this.settings = new Map();
    this.calls = new Map();
    this.named = new Set();
    this.receivers = this.receivers.map(item => ({ end: Infinity, chain: item.chain }));
    this.bodies = new Set();
    this.findDeclarations();
    const mark = this.undo.length;
    const blocks: number[] = [];
    for (let index = 0; index < this.tokens.length; index++) index = this.visitToken(index, blocks);
    this.back(mark);
    Object.assign(this, before);
  }

  private declare(index: number, value: Chain): void {
    const name = this.text(index);
    const owner = this.around.at(-1);
    if (owner && CLASSES.has(owner.symbol.kind) && index > owner.name && this.isInBody(index, owner.body)) {
      const facts = this.facts.classes[owner.symbol.id] ??= { bases: [], fields: {} };
      facts.fields[this.fieldName(index)] ??= value;
      if (this.language.implicitThis) return;
    }
    if (!owner && !this.active.length && !(this.inBlock && this.language.family === 'c') && !this.language.noBraces && !this.is('php', 'r')) return;
    // What a Mojo file declares outside everything is a symbol, and the same one in every function.
    if (this.is('mojo') && (owner ? owner.name === index : this.done.has(index))) return;
    const at = this.startsAt.get(index) ?? (this.text(index + 1) === '=' || this.text(index + 1) === ':=' || this.text(index + 1) === ',' || this.text(index + 1) === ':' ? this.valueEnd(index) : index);
    if (at > index) this.waiting.push({ at, name, value }); else this.set(name, value);
  }

  /** Whether this stands directly in the braces of a class, and not in those of a getter or a method. */
  private isInBody(index: number, body: number): boolean {
    if (this.language.noBraces || this.is('go', 'php') || this.text(body) !== '{' || index < body) return true;
    for (let at = index - 1; at > body; at--) {
      if (this.pairs[at] >= 0 && this.pairs[at] < at) at = this.pairs[at]; else if (this.text(at) === '{') return false;
    }
    return true;
  }

  /** The index after a value that is given to a name. */
  private valueEnd(index: number): number {
    // `let a = if b { 1 } else { 2 };` is one value, and `if let a = b {` ends before the brace.
    const isBranch = this.text(index + 1) === '=' && ['if', 'match'].includes(this.text(index + 2)) && this.is('rust');
    const isCondition = !isBranch && this.conditions.has(this.tokens[index].line);
    let at = index + 1;
    for (; at < this.tokens.length; at++) {
      const text = this.text(at);
      if (text === ';' || text === ')' || text === ']' || text === '}' || (text === 'else' && !this.is('kotlin') && !isBranch)) break;
      if (at > index + 2 && this.isNewLine(at) && !this.language.member.has(text) && !['=', ':=', ',', '+', '-', '&&', '||', '?:', '??'].includes(this.text(at - 1))) break;
      if (text === '{' && isCondition) break;
      if (text === '(' || text === '[' || text === '{') at = this.after(at) - 1;
    }
    return at;
  }
  /** Lines with an `if`, `while` or `for`, where a brace starts a block. */
  private readonly conditions = new Set<number>();

  /** `let x = value`, `val x: Type`, `var (a, b) = value`. */
  private visitLet(index: number): void {
    let at = index + 1;
    // `val factory = make()`: a word of the language can be the name.
    while (MODIFIERS.has(this.text(at)) && !this.declared.has(at) && (this.isWord(at + 1) || this.text(at) === 'const')) at++;
    if (this.language.family === 'c') {
      // `auto* first = ...` and `const auto& first : all`
      let name = at;
      while (['*', '&', '&&', 'const'].includes(this.text(name))) name++;
      if (['=', ';', ':', ')'].includes(this.text(name + 1))) at = name;
    }
    if (this.is('rust')) {
      const end = this.findEquals(at);
      if (end !== undefined && !(this.isName(at) && [':', '='].includes(this.text(at + 1)))) {
        const names = this.patternNames(at, end);
        const isWrapped = /^(?:Some|Ok|Err)$/.test(this.text(at)) && names.length === 1;
        const value = names.length ? this.value(end + 1) : UNKNOWN;
        names.forEach((name, position) => { this.declared.set(name, isWrapped ? ['item', value] : this.text(at) === '(' ? ['part', value, position] : UNKNOWN); this.startsAt.set(name, this.valueEnd(end)); });
        return;
      }
    }
    if (this.is('go') && this.text(at) === '(') {
      for (const close = this.after(at) - 1; at < close; at++) if (this.isNewLineAny(at) && this.isName(at)) { this.visitGoLet(at); at = this.lineEnd(at) - 1; }
      return;
    }
    if (this.text(at) === '(' || this.text(at) === '[') {
      const close = this.after(at);
      const value = this.text(close) === '=' ? this.value(close + 1) : UNKNOWN;
      this.namesIn(at + 1, close - 1).forEach((name, position) => { this.declared.set(name, ['part', value, position]); this.startsAt.set(name, this.text(close) === '=' ? this.valueEnd(close) : name); });
      return;
    }
    if (!this.isName(at) || this.declared.has(at)) return;
    if (this.is('go')) { this.visitGoLet(at); return; }
    // `var x`, with the type before the name in some languages, is read as a declaration there.
    if (this.language.typed === 'before' && this.isName(at + 1)) return;
    const typed = this.language.typed === 'colon' ? this.declaredType(at) : undefined;
    let value = typed;
    if (!value) {
      const equals = this.text(at + 1) === '=' || this.text(at + 1) === ':=' ? at + 1 : undefined;
      value = equals ? this.value(equals + 1) : this.is('swift') && !this.text(at + 1).match(/^[:=]$/) ? this.names.get(this.text(at)) ?? UNKNOWN : UNKNOWN;
    }
    this.declared.set(at, value);
    if (this.language.family === 'c') this.declareMore(at, UNKNOWN);
  }

  /** `a, b Type = value` */
  private visitGoLet(at: number): void {
    const names = [at];
    while (this.text(names.at(-1)! + 1) === ',' && this.isName(names.at(-1)! + 2)) names.push(names.at(-1)! + 2);
    const last = names.at(-1)!;
    const type = this.text(last + 1) === '=' ? undefined : this.type(last + 1);
    const value: Chain = type ? ['typed', type.type] : this.text(last + 1) === '=' ? this.value(last + 2) : UNKNOWN;
    names.forEach((name, position) => this.declared.set(name, type || names.length === 1 ? value : ['part', value, position]));
  }

  private findEquals(index: number): number | undefined {
    for (let at = index; at < this.tokens.length && at < index + 60; at++) {
      const text = this.text(at);
      if (text === '=') return at;
      if (text === ';') return undefined;
      if (text === '(' || text === '{' || text === '[') at = this.after(at) - 1;
    }
    return undefined;
  }

  /** A name directly in the body of a Rust enum is one of its values. */
  private isVariant(index: number): boolean {
    const owner = this.around.at(-1)!;
    if (!this.isName(index) || index < owner.body || !['{', ',', ']'].includes(this.text(index - 1))) return false;
    for (let at = index - 1; at > owner.body; at--) {
      if ([')', '}', ']'].includes(this.text(at))) at = this.pairs[at]; else if (['(', '{', '['].includes(this.text(at))) return false;
      if (at < 0) return false;
    }
    (this.facts.classes[owner.symbol.id] ??= { bases: [], fields: {} }).fields[this.text(index)] ??= ['typed', [owner.symbol.name]];
    return true;
  }

  /** `Type name`, and a first assignment in a language without declarations. */
  private visitDeclaration(index: number): boolean {
    const { language } = this;
    const before = this.text(index - 1);
    const inClass = this.around.length > 0 && CLASSES.has(this.around.at(-1)!.symbol.kind) && this.around.at(-1)!.name < index;
    if (before === '*' && language.family === 'c' && this.text(index - 2) === '(') {
      // `void (*done)(int)` makes a name, and `return (*done)(1)` uses one.
      const end = this.text(index + 1) === '[' ? this.after(index + 1) : index + 1;
      const type = this.text(index - 3);
      if (this.text(end) === ')' && this.text(end + 1) === '(' && (type === '*' ? this.isWord(index - 4) : this.isWord(index - 3) && !['return', 'else', 'do', 'case', 'sizeof', 'throw', 'co_return', 'co_yield', 'co_await', 'not', 'and', 'or'].includes(type))) {
        this.declare(index, UNKNOWN);
        return true;
      }
    }
    if (this.is('go')) {
      if (this.isName(index) && (this.text(index + 1) === ':=' || this.text(index + 1) === ',') && !inClass) return this.visitShort(index);
      if (inClass && this.isNewLineAny(index) && this.isName(index)) return this.visitGoField(index);
      return false;
    }
    if (language.typed === 'colon' && inClass && this.isName(index) && this.text(index + 1) === ':' && !this.is('kotlin')) {
      const type = this.type(index + 2);
      this.declare(index, type ? ['typed', type.type] : UNKNOWN);
      return true;
    }
    if (this.is('ruby') && inClass && ['include', 'prepend', 'extend'].includes(this.text(index)) && this.isNewLine(index) && !this.isNewLine(index + 1)) {
      const owner = this.around.at(-1)!;
      const facts = this.facts.classes[owner.symbol.id] ??= { bases: [], fields: {} };
      const end = this.lineEnd(index);
      for (let at = index + (this.text(index + 1) === '(' ? 2 : 1); at < end; at = this.nextPiece(at, end)) {
        const type = this.text(at) === 'self' ? [owner.symbol.name] as NamedType : this.type(this.text(at) === '::' ? at + 1 : at)?.type;
        if (type) (this.text(index) === 'extend' ? facts.extended ??= [] : facts.bases).push(type);
      }
      return false;
    }
    if (this.is('ruby', 'php', 'r', 'mojo') && this.isName(index)) {
      const mark = this.text(index + 1);
      const isVariable = !this.is('php') || this.text(index).startsWith('$');
      if (isVariable && (mark === '=' || (this.is('r') && mark === '<-') || (this.is('ruby') && mark === '||' && this.text(index + 2) === '=')) && !(['(', ','].includes(before) && this.is('r', 'mojo'))) {
        const name = this.text(index);
        const doc = this.docAt(index)?.vars;
        const value = doc?.get(name) ?? doc?.get('') ?? this.value(index + (mark === '||' ? 3 : 2));
        if (this.is('ruby') && name.startsWith('@')) { this.setField(name, value); return false; }
        if (/^[A-Z]/.test(name) && this.is('ruby')) return true;
        if (!this.around.length && !this.is('php', 'mojo', 'ruby')) return false;
        // In Ruby the name is a variable from here on, also in its own value.
        if (this.is('ruby') && !this.names.has(name)) this.set(name, UNKNOWN);
        this.waiting.push({ at: this.valueEnd(index), name, value });
        return true;
      }
      if (this.is('ruby') && mark === ',' && this.isNewLine(index)) {
        const names = [index];
        while (this.text(names.at(-1)! + 1) === ',' && this.isName(names.at(-1)! + 2)) names.push(names.at(-1)! + 2);
        if (this.text(names.at(-1)! + 1) === '=') { for (const name of names) if (!this.text(name).startsWith('@')) this.declared.set(name, UNKNOWN); if (!this.text(index).startsWith('@')) { this.set(this.text(index), UNKNOWN); return true; } }
      }
      if (!(this.is('php') && inClass)) return false;
    }
    if (language.typed !== 'before') return false;
    if (!(this.isName(index) || language.plain.has(this.text(index)) || this.text(index) === 'auto' || this.text(index) === '?')) return false;
    if (this.declared.has(index) || ['new', 'return', 'throw', 'goto', 'else', '::', 'extends', 'implements', 'instanceof' === before && !this.is('java') ? 'instanceof' : ''].includes(before)) return false;
    const type = this.type(index);
    if (!type || !this.isName(type.end) || this.done.has(type.end) || this.declared.has(type.end)) return false;
    const after = this.text(type.end + 1);
    if (!['=', ';', ',', ')', ':', 'in', '[', '{', '(', '&&'].includes(after)) return false;
    // `f(a * b)` multiplies. Parameters were read with the line of their function.
    const isPointer = ['*', '&', '&&'].includes(this.text(type.end - 1));
    const isLabelled = before === ':' && language.keywords.has(this.text(index - 2));
    if (isPointer && !['{', '}', ';', '(', ''].includes(before) && !language.keywords.has(before) && !isLabelled) return false;
    if (isPointer && before === '(' && !['=', ':'].includes(after)) return false;
    if (after === '(' && (inClass || !this.around.length || !this.is('cpp') || before === 'extern')) return false;
    if (after === ':' && before !== '(' && !language.keywords.has(before)) return false;
    this.declared.set(type.end, ['typed', type.type]);
    // `Foo a, b;`
    if (before === '(' || before === ',') return false;
    this.declareMore(type.end, ['typed', type.type]);
    return false;
  }

  /** The other names in `int min = 0, *max = 0;`. */
  private declareMore(at: number, value: Chain): void {
    for (let next = at + 1; ; next = at + 1) {
      if (this.text(next) === '=') while (next < at + 200 && next < this.tokens.length && ![',', ';', ')', ']', '}'].includes(this.text(next))) next = ['(', '[', '{'].includes(this.text(next)) ? this.after(next) : Math.max(next + 1, this.afterGeneric(next));
      if (this.text(next) !== ',') return;
      next++;
      while (this.language.family === 'c' && ['*', '&'].includes(this.text(next))) next++;
      if (!this.isName(next) || ![',', ';', '='].includes(this.text(next + 1))) return;
      at = next;
      this.declared.set(at, value);
    }
  }

  private isNewLineAny(index: number): boolean { return index > 0 && this.tokens[index].line > this.tokens[index - 1].line || this.text(index - 1) === '{' || this.text(index - 1) === ';'; }

  /** Go's `a, b := value`. */
  private visitShort(index: number): boolean {
    const names = [index];
    while (this.text(names.at(-1)! + 1) === ',' && this.isName(names.at(-1)! + 2)) names.push(names.at(-1)! + 2);
    if (this.text(names.at(-1)! + 1) !== ':=' || this.language.member.has(this.text(index - 1)) || [',', '('].includes(this.text(index - 1))) return false;
    const start = names.at(-1)! + 2;
    if (names.length === 1) { this.declare(index, this.value(start)); return true; }
    const value = this.value(start);
    // `a, b := x, y`
    const second = this.nextPiece(start, this.lineEnd(start));
    const isList = this.text(second - 1) === ',' && second < this.lineEnd(start);
    const values = isList ? [this.value(start), this.value(second)] : undefined;
    names.forEach((name, position) => {
      const own: Chain = values ? values[position] ?? UNKNOWN : ['part', value, position];
      if (position) this.declared.set(name, own); else this.declare(name, own);
    });
    return true;
  }

  private visitGoField(index: number): boolean {
    const owner = this.around.at(-1)!;
    const names = [index];
    while (this.text(names.at(-1)! + 1) === ',' && this.isName(names.at(-1)! + 2)) names.push(names.at(-1)! + 2);
    const last = names.at(-1)!;
    const isAlone = this.tokens[last + 1]?.line !== this.tokens[last].line || this.text(last + 1) === '}' || this.text(last + 1) === '.' || this.tokens[last + 1]?.kind === 'text';
    const facts = this.facts.classes[owner.symbol.id] ??= { bases: [], fields: {} };
    if (isAlone) {
      const type = this.type(index);
      if (type) { facts.bases.push(type.type); facts.fields[type.type[0].split('.').at(-1)!] = ['typed', type.type]; }
      return false;
    }
    if (this.text(last + 1) === '(') return true;
    const type = this.type(last + 1);
    for (const name of names) { facts.fields[this.text(name)] = type ? ['typed', type.type] : UNKNOWN; this.done.add(name); }
    return true;
  }

  /** `this.x = value` says what the field holds when no type does. */
  private visitAssignment(index: number, { chain, end }: Step): void {
    if (this.text(end) !== '=' || chain[0] !== 'member' || chain[1][0] !== 'self') return;
    this.setField(chain[2], this.value(end + 1));
  }

  private setField(name: string, value: Chain): void {
    const owner = this.around.at(-1);
    const type = owner && this.classOf(owner);
    if (!type || value[0] === 'unknown' || value[0] === 'basic') return;
    const { fields } = this.facts.classes[type] ??= { bases: [], fields: {} };
    const known = Object.hasOwn(fields, name) ? fields[name] : undefined;
    if (!known || known[0] === 'unknown') fields[name] = value;
    else if (known[0] !== 'typed') fields[name] = known[0] === 'any' ? ['any', [...known[1], value].slice(0, 6)] : ['any', [known, value]];
  }

  /** `{first: 1}` in Go: a key of a map or a list, a field of this type, or `undefined` when that is not said here. */
  private goKeyOf(index: number): 'map' | Chain | undefined {
    const open = this.openAround(index);
    let at = open - 1;
    while (this.isWord(at) && this.text(at - 1) === '.') at -= 2;
    if (!this.isWord(at) && !(this.text(at) === ']' && this.pairs[at] >= 0)) return undefined;
    // `map[string]User{` and `[]User{`, but not `Pair[int]{`.
    while (this.text(at - 1) === '*') at--;
    const bracket = this.text(at) === ']' ? -1 : at - 1;
    if (this.text(bracket) === ']' && this.pairs[bracket] >= 0) return 'map';
    return this.valueBefore(open - 1);
  }

  /** `name: value` between brackets names a parameter and not something in the code. */
  private isLabel(index: number): boolean {
    if (this.tokens[index].kind !== 'word') return false;
    const next = this.text(index + 1);
    const before = this.text(index - 1);
    if (next === ':' && (before === ',' || before === '{' || before === '[') && this.is('swift', 'dart', 'mojo') && this.text(this.openAround(index)) === (this.is('swift') ? '[' : '{')) return false; // the key of a map
    if (next === ':' && this.is('go') && this.text(this.openAround(index)) === '{' && this.goKeyOf(index) === 'map') return false;
    if (next === ':' && (before === '(' || before === ',' || before === '{') && !this.is('c', 'cpp', 'java', 'r')) return true;
    if (next === ':' && this.is('ruby', 'swift') && before !== '?' && before !== 'case' && this.tokens[index + 1].at === this.tokens[index].at + this.tokens[index].text.length) return true;
    return next === '=' && (before === '(' || before === ',') && this.is('kotlin', 'mojo', 'r');
  }

  // ── What only some languages have ────────────────────────

  /** Ruby's `method(:name)` names a function, and `:name` elsewhere can. */
  private visitSymbol(index: number): void {
    const token = this.tokens[index];
    const isMethod = this.text(index - 1) === '(' && ['method', 'instance_method', 'public_send', 'send', '__send__'].includes(this.text(index - 2));
    const isBare = isMethod && !this.language.member.has(this.text(index - 3));
    this.use(this.owner, token, isBare ? ['name', token.text] : ['member', UNKNOWN, token.text], false);
  }

  /** `$x instanceof User` says what $x is from there on, when nothing else does. */
  private visitInstanceOf(index: number): void {
    const name = this.text(index - 1);
    const type = this.type(index + 1);
    if (!type || name[0] !== '$' || this.language.member.has(this.text(index - 2)) || this.language.self.has(name)) return;
    const known = this.names.get(name) ?? UNKNOWN;
    const value: Chain = ['typed', this.language.self.has(type.type[0]) ? [this.ownClassName()] : type.type];
    this.set(name, known[0] === 'typed' && !LOOSE.has(known[1][0]) ? ['any', [known, value]] : value);
  }

  /** PHP can call a function by a text with its name. */
  private visitPhpText(index: number): void {
    const token = this.tokens[index];
    const name = /^\\*((?:\w+\\+)*\w+)(?:::(\w+))?$/.exec(token.text);
    if (!name) return;
    const callee = this.text(index - 1) === '(' ? this.text(index - 2) : '';
    // `[$this, 'run']`
    const open = this.pairs[index + 1] ?? -1;
    if (!name[2] && open >= 0 && (this.text(open) === '[' || this.text(open - 1) === 'array') && this.text(index - 1) === ',' && this.nextPiece(open + 1, index) === index) {
      this.use(this.owner, token, ['member', this.value(open + 1), name[1]], false);
      return;
    }
    const isCallback = /^(?:array_map|call_user_func(?:_array)?|is_callable|function_exists|register_shutdown_function|spl_autoload_register|set_error_handler|set_exception_handler|ob_start)$/.test(callee);
    // A name in a text is always a whole one.
    const full = `\\${name[1].replace(/\\+/g, '\\')}`;
    const chain: Chain = name[2] ? ['member', ['name', full], name[2]] : ['name', full];
    if (isCallback || name[2]) this.use(this.owner, token, chain, false);
    else if (this.text(index - 1) === ',' || this.text(index - 1) === '(' || this.text(index - 1) === '=>' || this.text(index - 1) === '[') this.use(this.owner, token, ['member', UNKNOWN, name[1].slice(name[1].lastIndexOf('\\') + 1)], false);
  }

  private visitImpl(index: number): void {
    const start = Math.max(index + 1, this.afterGeneric(index + 1));
    const first = this.type(this.text(start) === '!' ? start + 1 : start);
    if (!first) return;
    const hasTrait = this.text(first.end) === 'for';
    const target = hasTrait ? this.type(first.end + 1) : first;
    // The name of the type only says where the methods belong.
    for (let at = hasTrait ? first.end + 1 : start; target && at < target.end; at++) if (this.text(at) === target.type[0].split('.').at(-1)) { this.done.add(at); break; }
    if (target && hasTrait) this.facts.extensions.push([ofBound(target.type)[0], first.type]);
  }

  private visitExtension(index: number): void {
    if (this.is('dart')) {
      // `extension Names<T> on List<T>`
      let at = this.isName(index + 1) ? Math.max(index + 2, this.afterGeneric(index + 2)) : index;
      if (this.text(at) === '(') at = this.after(at);
      const on = this.text(at) === 'on' ? this.type(at + 1) : undefined;
      if (on) this.facts.extensions.push([ofBound(on.type)[0], [this.text(index + 1)]]);
      return;
    }
    // What a Swift extension conforms to is read with its own symbol.
  }

  /** Returns the last index of the statement, or the same index when this is no import. */
  private visitImport(index: number): number {
    const text = this.text(index);
    const { line } = this.tokens[index];
    // `#[cfg(...)] use a::b;` is one of several ways to get the name.
    const isMaybe = this.is('rust') && this.text(index - 1) === ']' && this.text(this.pairs[index - 1] + 1) === 'cfg';
    const first = this.facts.imports.length;
    const add = (path: string[], alias: string, all = false): void => { this.facts.imports.push({ line, path, alias, ...(all ? { all } : {}) }); };
    if (this.is('go') && text === 'import') {
      const end = this.text(index + 1) === '(' ? this.after(index + 1) : index + 3;
      let last = index;
      for (let at = index + 1; at < end && at < this.tokens.length; at++) {
        const token = this.tokens[at];
        if (token.kind !== 'text') continue;
        last = at;
        const path = token.text.split('/');
        const own = path.filter(part => !/^v\d+$/.test(part)).at(-1) ?? '';
        const alias = this.isWord(at - 1) && this.text(at - 1) !== 'import' ? this.text(at - 1) : this.text(at - 1) === '.' ? '' : own.replace(/^go-|\.go$/g, '').replace(/\.v\d+$/, '');
        this.facts.imports.push({ line: token.line, path, alias, ...(alias === '' ? { all: true } : {}) });
      }
      return last;
    }
    if (this.is('java', 'kotlin') && text === 'import') {
      const path: string[] = [];
      let at = this.text(index + 1) === 'static' ? index + 2 : index + 1;
      let all = false;
      for (; at < this.tokens.length && !(path.length && this.text(at - 1) !== '.' && this.text(at) !== '.'); at++) {
        if (this.text(at) === '*') { all = true; at++; break; }
        if (this.isWord(at)) path.push(this.text(at));
      }
      const alias = this.text(at) === 'as' ? this.text(at + 1) : path.at(-1) ?? '';
      add(path, all ? '' : alias, all);
      return this.text(at) === 'as' ? at + 1 : at - 1;
    }
    if (this.is('csharp') && text === 'using' && this.isWord(index + 1) && this.text(index + 1) !== 'var') {
      let at = this.text(index + 1) === 'static' ? index + 2 : index + 1;
      const alias = this.text(at + 1) === '=' ? this.text(at) : '';
      if (alias) at += 2;
      const path: string[] = [];
      while (this.isWord(at)) { path.push(this.text(at)); if (this.text(at + 1) !== '.') break; at += 2; }
      if (this.text(at + 1) !== ';') return index;
      add(path, alias, !alias);
      if (this.text(index - 1) === 'global') this.facts.imports.at(-1)!.global = true;
      return at + 1;
    }
    if (this.language.family === 'c' && text === 'using') {
      const isSpace = this.text(index + 1) === 'namespace';
      const path: string[] = [];
      let at = isSpace ? index + 2 : index + 1;
      while (this.isWord(at)) { path.push(this.text(at)); if (this.text(at + 1) !== '::') break; at += 2; }
      if (this.text(at + 1) !== ';') return index;
      add(path, isSpace ? '' : path.at(-1) ?? '', isSpace);
      return at;
    }
    if (this.is('rust', 'php') && text === 'use') {
      if (this.is('php') && this.text(index + 1) === '(') return index;
      if (this.is('php') && this.around.length) return this.readTraits(index);
      let end = index + 1;
      while (end < this.tokens.length && this.text(end) !== ';') end = this.text(end) === '{' ? this.after(end) : end + 1;
      this.readUseTree(index + 1, end, [], line);
      if (isMaybe) for (const item of this.facts.imports.slice(first)) item.maybe = true;
      return end;
    }
    if (this.is('dart') && (text === 'import' || text === 'export') && this.tokens[index + 1]?.kind === 'text') {
      let end = index + 2;
      let alias = '';
      while (end < this.tokens.length && this.text(end) !== ';') { if (this.text(end) === 'as') alias = this.text(end + 1); end++; }
      add([this.tokens[index + 1].text], alias, !alias);
      return end;
    }
    if (this.is('mojo') && (text === 'import' || text === 'from')) {
      const path: string[] = [];
      let at = index + 1;
      while (this.isWord(at) && this.text(at) !== 'import' || /^\.+$/.test(this.text(at))) { if (this.isWord(at)) path.push(this.text(at)); at++; if (this.isWord(at) && !this.text(at - 1).endsWith('.')) break; }
      if (text === 'import') { add(path, this.text(at) === 'as' ? this.text(at + 1) : path.at(-1) ?? ''); return Math.max(index, this.lineEnd(index) - 1); }
      const end = this.text(at + 1) === '(' ? this.after(at + 1) : this.lineEnd(index);
      for (let item = at + 1; item < end; item++) {
        if (this.text(item) === '*') add(path, '', true);
        if (!this.isName(item) || this.text(item - 1) === 'as') continue;
        add([...path, this.text(item)], this.text(item + 1) === 'as' ? this.text(item + 2) : this.text(item));
      }
      return Math.max(index, end - 1);
    }
    return index;
  }

  /** PHP's `use A, B;` in a class gives it what the traits have. */
  private readTraits(index: number): number {
    const owner = this.around.at(-1)!;
    if (!CLASSES.has(owner.symbol.kind)) return index;
    let at = index + 1;
    for (; this.isName(at); at += 2) {
      (this.facts.classes[owner.symbol.id] ??= { bases: [], fields: {} }).bases.unshift([this.text(at).replace(/\\/g, '.')]);
      this.use(owner.symbol.id, this.tokens[at], this.bare(this.text(at)), false);
      if (this.text(at + 1) !== ',') { at++; break; }
    }
    return this.text(at) === '{' ? this.after(at) - 1 : at;
  }

  private readUseTree(start: number, end: number, before: string[], line: number): void {
    for (let at = start; at < end;) {
      const path = [...before];
      let alias: string | undefined;
      const stop = this.nextPiece(at, end);
      let isDone = false;
      for (; at < stop; at++) {
        const text = this.text(at);
        if (text === '{') { this.readUseTree(at + 1, this.after(at) - 1, path, line); isDone = true; break; }
        if (text === '*') { this.facts.imports.push({ line, path, alias: '', all: true }); isDone = true; break; }
        if (text === 'as') { alias = this.text(at + 1); break; }
        if (this.isWord(at) && !(path.length === before.length && (text === 'function' || text === 'const'))) path.push(...text.split('\\').filter(Boolean));
      }
      if (path.at(-1) === 'self') path.pop();
      if (!isDone && path.length > 0) this.facts.imports.push({ line, path, alias: alias ?? path.at(-1)! });
      at = stop;
    }
  }
}

/** What a type parameter is built on, as in `T extends Shape`. */
function ofBound(type: NamedType): NamedType { return type[0] === '?' ? type[1] as NamedType : type; }

function steps(chain: Chain): number {
  let count = 0;
  for (let at: Chain = chain; Array.isArray(at[1]) && at[0] !== 'typed' && at[0] !== 'any' && at[0] !== 'list'; at = at[1] as Chain) count++;
  return count;
}

/** Finds which bracket closes which. */
function pair(tokens: Token[]): Stream {
  const pairs = new Int32Array(tokens.length).fill(-1);
  const opens = new Int32Array(tokens.length).fill(-1);
  const open: number[] = [];
  const CLOSES: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  tokens.forEach((token, index) => {
    opens[index] = open.at(-1) ?? -1;
    if (token.kind !== 'mark') return;
    if (token.text === '(' || token.text === '[' || token.text === '{') open.push(index);
    else if (Object.hasOwn(CLOSES, token.text)) {
      // An `#if` can open a bracket twice. The nearest one of the same kind is the best guess.
      let at = open.length - 1;
      while (at >= 0 && tokens[open[at]].text !== CLOSES[token.text]) at--;
      if (at < 0) return;
      pairs[open[at]] = index;
      pairs[index] = open[at];
      open.length = at;
    }
  });
  return { tokens, pairs, opens };
}
