/**
 * What one JavaScript, TypeScript or Python file says about its names, in a form that can be cached
 * and then followed across files. Nothing here is a link yet: usage-resolver.ts follows each
 * expression to a declaration, and makes a link only when it arrives at one.
 */

/** A value, described by how the code gets it. */
export type Expr =
  | ['local', number]                  // a name declared in this file (index in `bindings`)
  | ['import', string, string]         // a name exported by another file
  | ['module', string]                 // everything another file exports
  | ['global', string]                 // a name this file does not declare
  | ['member', Expr, string]
  | ['call', Expr, Expr?]              // with the function given to `map`, `flatMap` or `then`
  | ['new', Expr]
  | ['await', Expr]
  | ['element', Expr]                  // one item of a list
  | ['array', Expr[]]
  | ['tuple', Expr[]]                  // a list whose items are told apart by position
  | ['dict', Expr[], Expr[]]           // keys, values
  | ['each', Expr]                     // what Python's `for` gives: the keys of a dict, the results of `__iter__`
  | ['at', Expr, number | null]        // `x[2]`, or `x[i]`
  | ['entered', Expr]                  // what `with x as y` gives
  | ['assigned', Expr, Expr]           // the first when it can be followed, or else the second
  | ['default', Expr]                  // the value of a parameter that the caller leaves out
  | ['except', Expr, Expr[]]           // not an instance of these classes
  | ['symbol', string]
  | ['this', number]                   // an instance of a declaration (index in `declarations`)
  | ['super', number]
  | ['declaration', number]
  | ['typed', Type]
  | ['parameter', Type, number]        // a parameter of a function that is expected to have this type
  | ['any', Expr[]]                    // one of several values
  | ['basic']                          // text, number, and so on: has no project members
  | ['external', string?]              // from a package, with the name it has there
  | ['unknown'];

export type Type =
  | ['name', Expr, Type[]]
  | ['shape', number]                  // `{ a: X }`, a declaration
  | ['array', Type]
  | ['tuple', Type[]]
  | ['dict', Type, Type]
  | ['classOf', Type]                  // `type[X]`: the class itself
  | ['union', Type[]]
  | ['function', Type | null, Type[]]
  | ['valueOf', Expr]                  // `typeof x`
  | ['field', Type, string]
  | ['argument', Expr, number]         // what a function expects as its nth argument
  | ['basic']
  | ['unknown'];

export interface Member {
  symbol?: string;
  type?: Type;
  value?: Expr;
  getter?: boolean;
  /** `name?: X` in an interface. */
  optional?: boolean;
  /** Python: set in the body of the class, which hides what a base class has under this name. */
  hides?: boolean;
}

export interface Declaration {
  kind: 'class' | 'interface' | 'object' | 'function' | 'alias' | 'enum' | 'module';
  symbol?: string;
  members: Record<string, Member>;
  statics?: Record<string, Member>;
  bases?: Expr[];
  /** Types this value is declared to have: `implements X`, or the type an object is written for. */
  contracts?: Type[];
  alias?: Type;
  returns?: Type;
  results?: Expr[];
  parameters?: Type[];
  /** Made for a name that was given members, while what the name stands for is not known. */
  partial?: boolean;
  /** Python: a class has the members of its instances too. */
  shared?: boolean;
  isEnum?: boolean;
  /** Python: any class with the same members fits this one, without naming it. */
  isProtocol?: boolean;
  /** The fields of a Python `NamedTuple`, by position. */
  fields?: string[];
  async?: boolean;
  generator?: boolean;
}

export interface Binding {
  symbol?: string;
  value?: Expr;
  type?: Type;
  /** The declaration this name stands for in a type position. */
  typeOf?: Expr | number;
}

export type UseKind = 'calls' | 'references' | 'references-type' | 'imports' | 'inherits'
  | 'decorates'                        // the source is what is decorated
  | 'possible';                        // not a link: something outside the project may use it

/** [source symbol, line, kind, what is used] */
export type Use = [string, number, UseKind, Expr];

export interface FileUsage {
  language?: 'python';
  bindings: Binding[];
  declarations: Declaration[];
  exports: Record<string, Expr>;
  /** `module.exports = x` and `export = x`. */
  exported?: Expr;
  wildcards: string[];
  /** Python's `__all__`: the only names that `import *` takes. */
  all?: string[];
  uses: Use[];
  /** No import or export: its top-level names are shared with other scripts on the page. */
  script?: boolean;
  /** Names that nothing in the file declares or imports. */
  open?: string[];
}
