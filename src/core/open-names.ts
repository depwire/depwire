import { getParserForFile } from '../parser/detect.js';
import { collectTokenFacts } from '../parser/token-collector.js';
import { tokenLanguageOf } from '../parser/token-languages.js';
import { separateFields } from '../parser/index.js';
import { SCRIPT_GLOBAL_TYPES } from './script-globals.js';
import type { Chain } from '../parser/token-model.js';

/** The name that a value starts with, when it is no variable of the code around it. */
function headsOf(chain: Chain, add: (name: string) => void): void {
  if (chain[0] === 'name') add(chain[1]);
  else for (const part of chain.slice(1)) {
    if (!Array.isArray(part)) continue;
    if (typeof part[0] === 'string') headsOf(part as unknown as Chain, add);
    else for (const item of part) if (Array.isArray(item)) headsOf(item as unknown as Chain, add);
  }
}

export interface FileNames {
  /** Names that no variable, parameter or, in JavaScript, TypeScript and Python, import of the file stands for. */
  open: Set<string>;
  /** In the other languages, the names that its imports bring. */
  imported: Set<string>;
  /** Whether `open` is exact: an open name can only be a global one. */
  exact: boolean;
  /** Symbols of project files that it imports as types, and the packages that it imports. */
  types: string[];
  packages: string[];
}

/** The names that a file uses without declaring them, or null when Depwire can't tell. */
export function namesOf(path: string, text: string, root: string): FileNames | null {
  const source = text.replaceAll('\r\n', '\n');
  const parsed = getParserForFile(path, source)?.parseFile(path, source, root);
  if (!parsed) return null;
  // `export` and `type { A } from './x'` on two lines is read as an object with the value `A`, which is no use of a name.
  const unbound = new Set([...source.matchAll(/\bexport\s*\n\s*(type\s*\{[^}]*\}\s*from)\b/g)].flatMap(match => match[1].match(/[\w$]+/g)!));
  // `infer U` and `using y = open()` declare a name too.
  for (const match of source.matchAll(/\binfer\s+([\w$]+)|\busing\s+([\w$]+)\s*[=:]/g)) unbound.add(match[1] ?? match[2]).add('using');
  if (parsed.usage) return parsed.usage.language === 'python' && parsed.usage.wildcards.length ? null
    : { // A row of `_` stands for a type that the grammar can't read.
        open: new Set(parsed.usage.open?.filter(name => !/^(?:_{10,}|export)$/.test(name) && !unbound.has(name))), imported: new Set(), exact: true,
        types: parsed.edges.filter(edge => edge.typeOnlyImport && !edge.target.endsWith('::__file__')).map(edge => edge.target),
        packages: (parsed.unresolvedImports ?? []).filter(item => item.reason === 'external').map(item => item.specifier) };
  const language = tokenLanguageOf(path);
  if (!language) return null;
  separateFields(parsed.symbols);
  const facts = collectTokenFacts(source, path, parsed.symbols, language);
  const open = new Set<string>();
  for (const [, , chain] of facts.uses) headsOf(chain, name => name !== '_' && open.add(name));
  return { open, imported: new Set(facts.imports.map(item => item.alias)), exact: false, types: [], packages: [] };
}

export interface FileExports {
  names: Set<string>;
  /** Whether `names` and `from` are all there is. */
  isSure: boolean;
  /** Files whose exports are all passed on. */
  from: string[];
  /** `export { name as alias } from path`, by alias. */
  passed: Map<string, [path: string, name: string]>;
  /** What its imports name in project files. */
  taken: Array<[path: string, name: string]>;
}

/** What a JavaScript or TypeScript file exports, passes on and imports. */
export function exportsOf(path: string, text: string, root: string): FileExports | null {
  const parsed = getParserForFile(path, text)?.parseFile(path, text.replaceAll('\r\n', '\n'), root);
  const usage = parsed?.usage;
  if (!usage || usage.language) return null;
  const names = Object.keys(usage.exports);
  for (const match of text.matchAll(/^\s*export\s+import\s+(?:type\s+)?([\w$]+)\s*=/gm)) names.push(match[1]);
  const passed = new Map<string, [string, string]>();
  for (const alias of names) { const value = usage.exports[alias]; if (value?.[0] === 'import') passed.set(alias, [value[1], value[2]]); }
  const taken = new Map<string, [string, string]>();
  for (const { value } of usage.bindings) if (value?.[0] === 'import') taken.set(`${value[1]}\n${value[2]}`, [value[1], value[2]]);
  const passedOn = text.match(/^\s*export\s+(?:type\s+)?\*\s*from\b/gm)?.length ?? 0;
  // Without `export`, as in CommonJS, names can be added in ways that are not seen. A syntax error can hide some too.
  const isSure = !parsed.syntaxErrors?.length && !usage.exported && /\bexport\b/.test(text) && passedOn <= usage.wildcards.length && names.length + passedOn > 0;
  return { names: new Set(names), isSure, from: usage.wildcards, passed, taken: [...taken.values()] };
}

const words = (text: string) => new Set(text.trim().split(/\s+/));
/** Written out, so that the answer does not depend on the version of Node. */
const SCRIPT_GLOBALS = words(`arguments undefined NaN Infinity globalThis self window document navigator location history screen parent top frames
  console process require module exports global __dirname __filename name event status origin performance crypto caches indexedDB localStorage sessionStorage
  setTimeout clearTimeout setInterval clearInterval setImmediate clearImmediate queueMicrotask structuredClone requestAnimationFrame cancelAnimationFrame
  requestIdleCallback cancelIdleCallback fetch alert confirm prompt open close focus blur print postMessage reportError matchMedia getComputedStyle getSelection
  scroll scrollTo scrollBy addEventListener removeEventListener dispatchEvent createImageBitmap importScripts atob btoa escape unescape eval parseInt parseFloat isNaN isFinite
  encodeURI encodeURIComponent decodeURI decodeURIComponent innerWidth innerHeight outerWidth outerHeight scrollX scrollY pageXOffset pageYOffset devicePixelRatio
  customElements visualViewport speechSynthesis isSecureContext crossOriginIsolated gc
  describe it test expect suite before after beforeEach afterEach beforeAll afterAll vi jest jasmine mocha cy assert sinon chai fail xit xdescribe fit fdescribe spyOn
  any unknown never void string number boolean symbol bigint object this super null true false const asserts infer keyof unique readonly intrinsic`);
/** The modules of Node itself, with those that only newer versions have. */
export const NODE_MODULES = words(`assert assert/strict async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns dns/promises domain events
  ffi fs fs/promises http http2 https inspector inspector/promises module net os path path/posix path/win32 perf_hooks process punycode querystring quic readline readline/promises
  repl sea sqlite stream stream/consumers stream/iter stream/promises stream/web string_decoder sys test test/reporters timers timers/promises tls trace_events tty url util
  util/types v8 vfs vm wasi worker_threads zlib zlib/iter`);
const PYTHON_GLOBALS = words(`abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex copyright credits delattr dict dir divmod
  enumerate eval exec exit filter float format frozenset getattr globals hasattr hash help hex id input int isinstance issubclass iter len license list locals map max memoryview
  min next object oct open ord pow print property quit range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip reveal_type reveal_locals
  Ellipsis False None NotImplemented True self cls unicode xrange raw_input basestring long unichr reduce
  WindowsError EnvironmentError IOError StopIteration StopAsyncIteration KeyboardInterrupt SystemExit GeneratorExit PythonFinalizationError`);

const SCRIPT_BUILT_INS = words(`Object Function Array String Number Boolean Symbol BigInt Math Date RegExp JSON Promise Proxy Reflect Map Set WeakMap WeakSet WeakRef
  Error TypeError RangeError SyntaxError ReferenceError EvalError URIError AggregateError Intl Atomics ArrayBuffer SharedArrayBuffer DataView Int8Array Uint8Array Uint8ClampedArray
  Int16Array Uint16Array Int32Array Uint32Array Float32Array Float64Array BigInt64Array BigUint64Array Record Partial Required Readonly Pick Omit Exclude Extract NonNullable
  Parameters ReturnType InstanceType Awaited ReadonlyArray ReadonlyMap ReadonlySet Iterable Iterator AsyncIterable console process undefined globalThis`);

/** Whether a name is part of the language itself, so that losing an import of it breaks nothing. */
export const isBuiltIn = (name: string, path: string): boolean =>
  path.endsWith('.py') ? PYTHON_GLOBALS.has(name) : SCRIPT_BUILT_INS.has(name);

/** Whether a name is there without anyone declaring it, as far as Depwire knows. */
export function isGlobalName(name: string, path: string): boolean {
  if (path.endsWith('.py')) return PYTHON_GLOBALS.has(name) || /^__\w+__$|^[A-Z]\w*(?:Error|Warning|Exception|ExceptionGroup)$|^Exception$/.test(name);
  return SCRIPT_GLOBALS.has(name) || SCRIPT_GLOBAL_TYPES.has(name);
}
