/**
 * What one file in C, C++, C#, Dart, Go, Java, Kotlin, Mojo, PHP, R, Ruby, Rust or Swift says
 * about its names. Like usage-model.ts, it can be cached, and nothing in it is a link yet:
 * token-resolver.ts makes the links once every file is read.
 */

/** A value, described by how the code gets it. */
export type Chain =
  | ['name', string, inside?: string, blocks?: Chain[]]  // with the symbol around it, when it can be a member without `this`, and what `this` is in the blocks around it
  | ['typed', NamedType]
  | ['member', Chain, string]
  | ['call', Chain, size?: number, type?: NamedType]   // with how many values it gives, where functions can share a name
  | ['item', Chain]                    // one item of a list, or the value inside an optional
  | ['part', Chain, number]            // one of several results
  | ['make', Chain]                    // `X{...}`: an object when X is a class, and X itself otherwise
  | ['self', string, blocks?: Chain[]] // the symbol of the class or method
  | ['given', Chain, 'this' | 'it', size?: number, first?: Chain] // what a function gives to the Kotlin block after it
  | ['implied', Chain]                 // in Swift, the type that `.name` belongs to: the one of this value
  | ['argument', Chain, label: string, at: number] // what a Swift function takes there
  | ['label', Chain, string]           // the field that `name:` sets in Swift's `User(name: "a")` and Go's `User{name: "a"}`
  | ['joined', string[]]               // in C, a name that a macro puts together with `##`; a parameter of the macro is ''
  | ['maybe', Chain]                   // a name that is a variable here, and can still mean the function
  | ['parent', string]
  | ['any', Chain[]]
  | ['list', Chain[]]                  // what is written between its brackets
  | ['basic']
  | ['unknown'];

/** `List<User>` is `['List', ['User']]`. Lists are `[]`, maps `{}`, several results `()`, functions `=>` with their result. */
export type NamedType = [name: string, ...parts: NamedType[]];

export interface ImportedName {
  /** C#'s `global using`, which every file of the project gets. */
  global?: boolean;
  line: number;
  alias: string;
  path: string[];
  /** Everything in the path, as `import a.b.*` does. */
  all?: boolean;
  /** Only in some builds. */
  maybe?: boolean;
}

export interface ClassFacts {
  bases: NamedType[];
  /** Ruby's `extend X`: what X has can be called on the class itself. */
  extended?: NamedType[];
  fields: Record<string, Chain>;
}

/** [source symbol, line, what is used, whether it is called, with how many values] */
export type TokenUse = [string, number, Chain, boolean, number?];

/** One of the functions that share a name: how many values it takes, the types of its parameters, and what it gives. */
export type Overload = [least: number, most: number, types: string, result?: Chain];

export interface TokenFacts {
  language: string;
  imports: ImportedName[];
  /** Packages and namespaces that this file is part of. */
  packages: string[];
  classes: Record<string, ClassFacts>;
  /** What a function returns, or what a field or variable holds. */
  results: Record<string, Chain>;
  /** `impl Trait for Type`, `extension Type: Protocol`, and Ruby's `include`. */
  extensions: Array<[type: string, base: NamedType]>;
  /** In Go, how many parameters each method takes. */
  sizes?: Record<string, number>;
  /** In C, the symbols that a `#define` makes. */
  macros?: string[];
  /** In C, functions that stand without a body, as in a header, and in Dart, the extensions. */
  partial?: string[];
  /** In C++, the class whose members `TEST_F(Fixture, Name) {...}` can use. */
  fixtures?: Record<string, string[]>;
  /** In C, the paths in its `#include` lines, as they are written, with their `"` or `<`. */
  includes?: string[];
  /** In Rust, `#[path = "unix.rs"] mod imp;`, where each kind of build can have its own. */
  modules?: Array<[name: string, path: string]>;
  /** In languages where a class and its parent can have different functions with one name. */
  overloads?: Record<string, Overload[]>;
  /** In Swift, the label and the type of each parameter, and the text of a function type. */
  takes?: Record<string, Array<[label: string, type: NamedType, text?: string]>>;
  /** What `self` also is, by `extension Shape where Self: Named`. */
  also?: Record<string, NamedType[]>;
  uses: TokenUse[];
  /** Symbols that something outside the project may use, with the line that says so. */
  open: Array<[symbol: string, line: number]>;
}
