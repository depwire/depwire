/**
 * What the shared reader needs to know about each language whose links it follows. Nothing
 * here is a grammar: it is how comments and texts look, how a declaration says what a name
 * holds, and where a name that is not declared in the file can come from.
 */

export interface TokenLanguage {
  name: string;
  extensions: string[];
  lineComments: string[];
  /** Opening and closing mark, and whether they nest. */
  blockComments: Array<[open: string, close: string, nested?: boolean]>;
  texts: TextRule[];
  word: RegExp;
  /** What stands between an object and its member. */
  member: Set<string>;
  /** Words that are never a name. */
  keywords: Set<string>;
  /** Words that say that a new name follows, and take its type from the value. */
  lets: Set<string>;
  /** Types that have no members of the project. */
  plain: Set<string>;
  self: Set<string>;
  parent: Set<string>;
  /** `Type name`, `name: Type`, `name Type`, or no types at all. */
  typed: 'before' | 'colon' | 'after' | 'none';
  /** A statement ends where the line ends. */
  lines?: boolean;
  /** A member of the class around can be named without `this`. */
  implicitThis?: boolean;
  /** A method can be called without brackets, or a property looks like a field. */
  calledByName?: boolean;
  /** A class and its parent can have different functions with one name, and a call chooses among all of them. */
  overloads?: boolean;
  /** Blocks are not between braces, so a function ends where the parser says it does. */
  noBraces?: boolean;
  /** Where a name that the file neither declares nor imports can come from. */
  reach: 'folder' | 'project';
  /** Functions marked as not exported can't be used in another file. */
  privateFunctions?: boolean;
  /** Method names that the language itself calls, besides one named like the class. */
  constructors: Set<string>;
  /** Functions that run without a use in the code. */
  entries: RegExp;
  /** Methods that the language or its library calls. */
  called: RegExp;
  /** Languages that share their names. */
  family?: string;
}

export interface TextRule {
  open: RegExp;
  /** What ends it. A function gets the match of `open`. */
  close: string | ((match: RegExpExecArray) => string);
  escape?: boolean;
  /** Starts code inside the text: `${`, `#{`, `\(` or `{`. */
  code?: string | ((match: RegExpExecArray) => string);
  /** `$name` inside the text is a name too. */
  dollar?: boolean;
  /** `{name}` and `{:width$}` inside the text are names, where the text is given to a macro of Rust. */
  braces?: boolean;
  /** A text that ends with the line even when it is not closed. */
  oneLine?: boolean;
}

const words = (text: string): Set<string> => new Set(text.trim().split(/\s+/));
const WORD = /[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*/y;
const C_COMMENTS = { lineComments: ['//'], blockComments: [['/*', '*/']] as Array<[string, string]> };
const NESTED_COMMENTS = { lineComments: ['//'], blockComments: [['/*', '*/', true]] as Array<[string, string, boolean]> };
const quoted = (mark: string, rest: Partial<TextRule> = {}): TextRule => ({ open: new RegExp(mark, 'y'), close: mark, escape: true, oneLine: true, ...rest });
const CHARACTER: TextRule = { open: /'(?=(?:\\.[^']{0,10}|[^\\'\n]{1,2})')/y, close: "'", escape: true, oneLine: true };
const C_WORDS = 'if else for while do switch case default break continue return goto sizeof static extern const volatile register inline struct union enum typedef';
const NONE = new Set<string>();
const NEVER = /(?!)/;

const C_TEXTS: TextRule[] = [
  { open: /(?:u8|[uUL])?R"([^\s()\\]{0,16})\(/y, close: match => `)${match[1]}"` },
  quoted('"'), CHARACTER,
];

export const TOKEN_LANGUAGES: TokenLanguage[] = [
  {
    name: 'c', extensions: ['.c'], ...C_COMMENTS, texts: C_TEXTS, word: WORD, member: words('. ->'),
    keywords: words(`${C_WORDS} _Alignas _Alignof _Atomic _Generic _Noreturn _Static_assert _Thread_local restrict signed unsigned void int char short long float double NULL defined`),
    lets: NONE, plain: words('void int char short long float double bool size_t ssize_t FILE signed unsigned'),
    self: NONE, parent: NONE, typed: 'before', reach: 'project', privateFunctions: true, constructors: NONE, entries: /^(?:main|WinMain|DllMain)$/, called: NEVER, family: 'c',
  },
  {
    name: 'cpp', extensions: ['.h', '.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.c++', '.h++', '.ipp', '.inl'], ...C_COMMENTS, texts: C_TEXTS, word: WORD, member: words('. -> ::'),
    keywords: words(`${C_WORDS} class public private protected virtual override final namespace using template typename new delete try catch throw noexcept constexpr consteval constinit decltype operator friend mutable explicit export import module requires concept co_await co_return co_yield static_cast dynamic_cast const_cast reinterpret_cast static_assert alignas alignof typeid thread_local signed unsigned void int char short long float double bool nullptr true false NULL defined and or not xor`),
    lets: words('auto'), plain: words('void int char short long float double bool size_t ssize_t string string_view FILE signed unsigned'),
    self: words('this'), parent: NONE, typed: 'before', implicitThis: true, reach: 'project', privateFunctions: true, constructors: NONE, entries: /^(?:main|WinMain|DllMain)$/, called: /^(?:operator.*|~.*|begin|end)$/, family: 'c',
  },
  {
    name: 'csharp', extensions: ['.cs'], ...C_COMMENTS, word: WORD, member: words('. ?. -> :: !.'),
    texts: [
      { open: /\$*("""+)/y, close: match => match[1], code: '{' },
      { open: /(?:\$@|@\$)"/y, close: '"', code: '{' }, { open: /@"/y, close: '"' },
      quoted('"', { open: /\$"/y, code: '{' }), quoted('"'), CHARACTER,
    ],
    keywords: words(`abstract as async await base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params partial private protected public readonly record ref required return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual void volatile when where while with yield and or not global`),
    lets: words('var'), plain: words('bool byte char decimal double float int long object sbyte short string uint ulong ushort void String Int32 Int64 Boolean DateTime TimeSpan Guid Type Exception StringBuilder'),
    self: words('this'), parent: words('base'), typed: 'before', overloads: true, implicitThis: true, calledByName: true, reach: 'project', constructors: NONE,
    entries: NEVER, called: /^(?:Main|operator.*|~.*|Dispose|ToString|Equals|GetHashCode|GetEnumerator)$/,
  },
  {
    name: 'dart', extensions: ['.dart'], ...NESTED_COMMENTS, word: /[$A-Za-z_][$\w]*/y, member: words('. ?. ?.. .. !.'),
    texts: [
      { open: /r("""|'''|"|')/y, close: match => match[1] },
      ...['"""', "'''"].map((mark): TextRule => ({ open: new RegExp(mark, 'y'), close: mark, escape: true, code: '${', dollar: true })),
      quoted('"', { code: '${', dollar: true }), quoted("'", { code: '${', dollar: true }),
    ],
    keywords: words(`abstract as assert async await base break case catch class const continue covariant default deferred do dynamic else enum export extends extension external factory false final finally for get if implements import in interface is late library mixin new null on operator part required rethrow return sealed set show hide static super switch sync this throw true try typedef var void when while with yield`),
    lets: words('var final const late'), plain: words('void int double num bool String Object dynamic Null Never DateTime Duration Uri RegExp StringBuffer'),
    self: words('this'), parent: words('super'), typed: 'before', implicitThis: true, calledByName: true, reach: 'folder', constructors: words('constructor factory'),
    entries: /^main$/, called: /^(?:build|createState|toString|hashCode|noSuchMethod|call|operator.*|[^\w$].*)$/,
  },
  {
    name: 'go', extensions: ['.go'], ...C_COMMENTS, word: WORD, member: words('.'),
    texts: [{ open: /`/y, close: '`' }, quoted('"'), CHARACTER],
    keywords: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false iota'),
    lets: words('var const'), plain: words('bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any comparable'),
    self: NONE, parent: NONE, typed: 'after', lines: true, reach: 'folder', constructors: NONE,
    entries: /^(?:main|init|_|Test.*|Benchmark.*|Example.*|Fuzz.*)$/,
    called: /^(?:Error|String|GoString|Format|Unwrap|Is|As|Len|Less|Swap|Push|Pop|Read|Write|Close|Seek|ServeHTTP|Scan|Value|Set|(?:Unm|M)arshal(?:JSON|Text|Binary|YAML|XML))$/,
  },
  {
    name: 'java', extensions: ['.java'], ...C_COMMENTS, texts: [{ open: /"""/y, close: '"""', escape: true }, quoted('"'), CHARACTER], word: /[$A-Za-z_\u0080-\uffff][$\w\u0080-\uffff]*/y, member: words('. ::'),
    keywords: words(`abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null record sealed permits yield`),
    lets: words('var'), plain: words('boolean byte char double float int long short void String Object Integer Long Boolean Double Float Short Byte Character Number CharSequence StringBuilder StringBuffer BigDecimal BigInteger'),
    self: words('this'), parent: words('super'), typed: 'before', overloads: true, implicitThis: true, reach: 'folder', constructors: NONE,
    entries: NEVER, called: /^(?:main|toString|equals|hashCode|compareTo|clone|finalize|readObject|writeObject|readResolve|writeReplace|serialVersionUID)$/,
  },
  {
    name: 'kotlin', extensions: ['.kt', '.kts'], ...NESTED_COMMENTS, word: /`[^`\n]+`|[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*/y, member: words('. ?. ::'),
    texts: [{ open: /"""/y, close: '"""', code: '${', dollar: true }, quoted('"', { code: '${', dollar: true }), CHARACTER],
    keywords: words(`as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while by catch constructor finally get import init set where abstract annotation companion const crossinline data enum expect external final infix inline inner internal lateinit noinline open operator out override private protected public reified sealed suspend tailrec vararg actual`),
    lets: words('val var'), plain: words('Any Boolean Byte Char Double Float Int Long Nothing Short String Unit CharSequence Number UInt ULong StringBuilder'),
    self: words('this'), parent: words('super'), typed: 'colon', lines: true, overloads: true, implicitThis: true, calledByName: true, reach: 'folder', constructors: words('constructor'),
    entries: /^main$/, called: /^(?:toString|equals|hashCode|compareTo|invoke|iterator|component\d+|getValue|setValue|provideDelegate)$/,
  },
  {
    name: 'mojo', extensions: ['.mojo', '.🔥'], lineComments: ['#'], blockComments: [], word: WORD, member: words('.'),
    texts: [
      { open: /[rR]?[fFtT][rR]?"""/y, close: '"""', escape: true, code: '{' }, { open: /[rR]?[fFtT][rR]?'''/y, close: "'''", escape: true, code: '{' }, quoted('"', { open: /[rR]?[fFtT][rR]?"/y, code: '{' }), quoted("'", { open: /[rR]?[fFtT][rR]?'/y, code: '{' }),
      { open: /[rRbBfF]{0,2}"""/y, close: '"""', escape: true }, { open: /[rRbBfF]{0,2}'''/y, close: "'''", escape: true }, quoted('"', { open: /[rRbBfF]{0,2}"/y }), quoted("'", { open: /[rRbBfF]{0,2}'/y }),
    ],
    keywords: words(`alias and as assert async await borrowed break capturing class comptime continue def del elif else except finally fn for from global if import in inout is lambda let mut nonlocal not or out owned parameter pass raise raises read ref return struct trait try unified var while with yield True False None deinit`),
    lets: words('var let alias comptime ref'), plain: words('Int Bool String Float64 Float32 Float16 Int8 Int16 Int32 Int64 UInt8 UInt16 UInt32 UInt64 UInt StringLiteral NoneType'),
    self: words('self Self'), parent: NONE, typed: 'colon', lines: true, noBraces: true, reach: 'folder', constructors: NONE,
    entries: /^(?:main|test_.*)$/, called: /^__\w+__$/,
  },
  {
    name: 'php', extensions: ['.php'], lineComments: ['//', '#(?!\\[)'], blockComments: [['/*', '*/']], word: /\$?[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*(?:\\[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)*|(?:\\[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)+/y, member: words('-> ?-> ::'),
    texts: [
      { open: /<<<[ \t]*'(\w+)'\r?\n/y, close: match => `\n${match[1]}` }, { open: /<<<[ \t]*"?(\w+)"?\r?\n/y, close: match => `\n${match[1]}`, escape: true, code: '{$', dollar: true },
      quoted('"', { code: '{$', dollar: true, oneLine: false }), quoted("'", { oneLine: false }),
    ],
    keywords: words(`abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile enum exit extends final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use var while xor yield true false null TRUE FALSE NULL from`),
    lets: NONE, plain: words('int float string bool array mixed void never null false true iterable object callable'),
    self: words('$this self static'), parent: words('parent'), typed: 'before', reach: 'project', constructors: words('__construct'),
    entries: NEVER, called: /^__\w+$/,
  },
  {
    name: 'r', extensions: ['.r', '.R'], lineComments: ['#'], blockComments: [], word: /`[^`\n]+`|%[^%\n]*%|(?:[A-Za-z\u0080-\uffff]|\.(?!\d))[\w.\u0080-\uffff]*/y, member: words('$ @ :: :::'),
    texts: [{ open: /[rR]"(-*)[([{]/y, close: match => `${{ '(': ')', '[': ']', '{': '}' }[match[0].at(-1)!]}${match[1]}"` }, quoted('"', { oneLine: false }), quoted("'", { oneLine: false })],
    keywords: words('if else repeat while function for next break TRUE FALSE NULL Inf NaN NA NA_integer_ NA_real_ NA_character_ in'),
    lets: NONE, plain: NONE, self: words('self private'), parent: words('super'), typed: 'none', lines: true, reach: 'project', constructors: words('initialize'),
    called: NEVER, entries: /^\.(?:onLoad|onAttach|onUnload|First|Last)|^(?:print|format|summary|plot|as|length|names|toString|str|c|rbind|cbind|unique|sort|rev|mean|\[+|\$)(?:<-)?\./,
  },
  {
    name: 'ruby', extensions: ['.rb', '.rake', '.gemspec', '.ru'], lineComments: ['#'], blockComments: [['\n=begin', '\n=end']], word: /(?:@@?|\$)?[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*(?:[?!](?![=~]))?/y, member: words('. &. ::'),
    texts: [quoted('"', { code: '#{', oneLine: false }), quoted("'", { oneLine: false }), quoted('`', { code: '#{' })],
    keywords: words(`BEGIN END alias and begin break case class def defined? do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield __FILE__ __LINE__ __method__`),
    lets: NONE, plain: NONE, self: words('self'), parent: words('super'), typed: 'none', lines: true, implicitThis: true, calledByName: true, noBraces: true, reach: 'project',
    constructors: words('initialize'), entries: NEVER, called: /^(?:method_missing|respond_to_missing\?|to_s|to_str|inspect|each|call|to_proc|to_a|to_ary|to_h|to_hash|hash|eql\?|included|extended|inherited|prepended|const_missing|coerce|initialize_copy|test_.*|setup|teardown|<=>|===?|=~|[+\-*/%<>!]=?|\[\]=?|<<|>>)$/,
  },
  {
    name: 'rust', extensions: ['.rs'], ...NESTED_COMMENTS, word: /r#[A-Za-z_]\w*|[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*/y, member: words('. ::'),
    texts: [{ open: /[bc]?r(#*)"/y, close: match => `"${match[1]}`, braces: true }, { ...quoted('"'), open: /[bc]?"/y, oneLine: false, braces: true }, { ...CHARACTER, open: /b?'(?=(?:\\.[^']{0,10}|[^\\'\n]{1,2})')/y }],
    keywords: words(`as async await break const continue dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return static struct trait true type union unsafe use where while yield`),
    lets: words('let'), plain: words('bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize String PathBuf Path OsString OsStr Duration Instant'),
    self: words('self Self'), parent: NONE, typed: 'colon', reach: 'folder', constructors: NONE,
    entries: /^main$/, called: NEVER,
  },
  {
    name: 'swift', extensions: ['.swift'], ...NESTED_COMMENTS, word: /`[^`\n]+`|\$\d+|[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*/y, member: words('. ?. !.'),
    texts: [{ open: /(#+)"{3}/y, close: match => `"""${match[1]}`, code: match => `\\${match[1]}(` }, { open: /(#+)"/y, close: match => `"${match[1]}`, code: match => `\\${match[1]}(`, oneLine: true }, { open: /(#+)\//y, close: match => `/${match[1]}` }, { open: /"""/y, close: '"""', escape: true, code: '\\(' }, quoted('"', { code: '\\(' })],
    keywords: words(`actor any as associatedtype associativity async await break case catch class continue convenience default defer deinit didSet do dynamic else enum extension fallthrough false fileprivate final for func get guard if import in indirect infix init inout internal is isolated lazy let mutating nil nonisolated nonmutating open operator optional override postfix prefix private protocol public repeat required rethrows return self set some static struct subscript super switch throw throws true try typealias unowned var weak where while willSet Self borrowing consuming`),
    lets: words('let var'), plain: words('Any AnyObject Bool Character Double Float Int Int8 Int16 Int32 Int64 String Substring UInt UInt8 UInt16 UInt32 UInt64 Void Never Data Date URL UUID'),
    self: words('self Self'), parent: words('super'), typed: 'colon', lines: true, implicitThis: true, calledByName: true, reach: 'project', constructors: words('init deinit'),
    entries: /^main$/, called: /^(?:init|deinit|body|description|debugDescription|hash|encode|subscript|test.*|setUp\w*|tearDown\w*|makeIterator|next|previews)$/,
  },
];

const BY_EXTENSION = new Map(TOKEN_LANGUAGES.flatMap(language => language.extensions.map(extension => [extension, language] as const)));

export function tokenLanguageOf(filePath: string): TokenLanguage | undefined {
  const dot = filePath.lastIndexOf('.');
  return dot < 0 ? undefined : BY_EXTENSION.get(filePath.slice(dot));
}
