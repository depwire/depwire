import type { DirectedGraph } from 'graphology';
import type { ParsedFile } from '../parser/types.js';
import { compareCanonical } from '../graph/order.js';
import type { FileChange } from './change-set.js';
import { findOtherForms } from './other-forms.js';
import { isSkippedEntry } from '../utils/files.js';
import { NODE_MODULES, exportsOf, isBuiltIn, isGlobalName, namesOf, type FileExports } from './open-names.js';

export interface BrokenUse { file: string; missing_symbol: string; reason: string }
export interface ProjectState {
  graph: DirectedGraph;
  parsed: ParsedFile[];
  /** The text of a file in this state, or null when it has none. */
  read: (path: string) => string | null;
}
interface Attributes {
  name: string; kind: string; filePath: string; startLine: number; endLine: number; exported?: boolean;
  metadata?: { functionValue?: boolean; possibleUses?: number; possibleUseSites?: Array<{ source: string; line: number }> };
}

const SCRIPT = /\.(?:tsx?|jsx?|[cm][jt]s)$/;
const HASH_COMMENTS = /\.(?:py|rb|rake|gemspec|ru|[rR]|mojo)$/;
const LINE_ENDS = /\.(?:py|rb|rake|gemspec|ru|mojo)$/;
const CONSTRUCTORS = new Set(['constructor', '__init__', '__construct', 'initialize', 'init']);
/** An import that names a project file or symbol that is not there. */
const MISSING = new Set(['relative-not-found', 'first-party-not-found']);
const UNCLEAR = new Set(['unproven-symbol', 'alias-unresolved', 'workspace-package', 'chain-exceeded-depth', 'ambiguous-reexport', 'other']);

const fileOf = (id: string) => id.slice(0, id.indexOf('::'));
const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasName = (text: string, name: string, member = true) => new RegExp(`(?<![\\w$${member ? '' : '.'}])${escape(name)}(?![\\w$]${member ? '' : '|\\s*:(?!:)'})`).test(text);

/** Code without whole-line comments and outer spaces, so that layout and comments change nothing. */
function withoutComments(lines: string[], file: string): string[] {
  const hash = HASH_COMMENTS.test(file);
  let block = false;
  return lines.map(line => line.trim()).filter(line => {
    if (hash) return line && !line.startsWith('#');
    if (block) { if (line.includes('*/')) block = false; return false; }
    if (line.startsWith('/*')) { block = !line.includes('*/'); return block ? false : !line.endsWith('*/'); }
    return line && !line.startsWith('//');
  });
}

/** The part of a declaration that its users depend on: everything up to the body. */
function headOf(code: string, file: string): string {
  let depth = 0;
  let seenParameters = false;
  for (let i = 0; i < code.length; i++) {
    const char = code[i];
    if (char === '"' || char === "'" || char === '`') {
      const end = code.indexOf(char, i + 1);
      if (end < 0) break;
      i = end;
    } else if (char === '(' || char === '[') depth++;
    else if (char === ')' || char === ']') { depth--; if (!depth && char === ')') seenParameters = true; }
    else if (depth) continue;
    else if (char === '{') {
      // `: { a: string } {` is a type in TypeScript, not the body.
      if (!SCRIPT.test(file) || !/[:|&<]\s*$/.test(code.slice(0, i))) return code.slice(0, i).trim();
      depth++;
      for (i++; i < code.length && depth; i++) { if (code[i] === '{') depth++; else if (code[i] === '}') depth--; }
      i--;
    } else if (char === ';' || (char === '=' && code[i + 1] === '>')) return code.slice(0, i).trim();
    else if (char === '=' && seenParameters && !SCRIPT.test(file) && code[i + 1] !== '=') return code.slice(0, i).trim();
    else if (char === '\n' && LINE_ENDS.test(file) && !/^\s*@|[,\\]\s*$/.test(code.slice(0, i).split('\n').at(-1)!)) return code.slice(0, i).trim();
  }
  return code;
}

const FUNCTION_VALUE = /=\s*(?:async\b\s*)?(?:function\b|<|\([^=]*\)\s*(?::[^=]*)?=>|\w+\s*=>)/;
/** What kind of value a variable starts with, as far as the text shows it. */
function valueKind(code: string): string {
  const value = /(?<![=!<>])=(?![=>])\s*([\s\S]*)$/.exec(code)?.[1] ?? '';
  if (/^["'`]/.test(value)) return 'text';
  if (/^-?\d/.test(value)) return 'number';
  if (/^(?:true|false|True|False)\b/.test(value)) return 'boolean';
  return value[0] === '[' || value[0] === '{' ? value[0] : /^(?:(?:await|new)\s+)*[\w$.]+/.exec(value)?.[0] ?? '';
}

/** Why users of a declaration may no longer fit it, or null when its visible part is the same. */
function changedDeclaration(before: string, after: string, kind: string, file: string): string | null {
  // Whether it is exported is judged on its own.
  [before, after] = [before, after].map(text => text.replace(/^export\s+(?:default\s+)?/, ''));
  if (before === after) return null;
  const flat = (text: string) => text.replace(/\s+/g, ' ');
  if (kind === 'interface' || kind === 'type_alias' || /^(?:\w+\s+)*abstract\b/.test(after)) return flat(before) === flat(after) || (kind === 'interface' || kind === 'type_alias') && addsOnlyOptional(flat(before), flat(after)) ? null : 'its declaration changed';
  if (kind === 'variable' || kind === 'constant' || kind === 'property') {
    const callable = FUNCTION_VALUE.test(before) || FUNCTION_VALUE.test(after);
    if (!callable) {
      const type = (text: string) => flat(text.split(/(?<![=!<>])=(?![=>])/)[0]);
      return type(before) !== type(after) || valueKind(before) !== valueKind(after) ? 'its declaration changed' : null;
    }
  } else if (kind === 'enum' || kind === 'export' || kind === 'import' || kind === 'module') return null;
  const [oldHead, newHead] = [flat(headOf(before, file)), flat(headOf(after, file))];
  if (oldHead !== newHead && !(kind !== 'class' && addsOnlyOptional(oldHead, newHead))) return 'its declaration changed';
  const returns = (text: string) => /\breturn\s*[^\s;}]/.test(text);
  return (kind === 'function' || kind === 'method') && returns(before) && !returns(after) ? 'it no longer returns a value' : null;
}

/** Whether the new text only adds parts that a user may leave out: optional members or parameters. */
function addsOnlyOptional(before: string, after: string): boolean {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  if (start + end < before.length) return false;
  // The same text can be cut in several places, such as after either of two equal line ends.
  const added = after.slice(start, after.length - end);
  return added.trim().replace(/^[,;]|[,;]$/g, '').split(/[,;\n](?![^({[<]*[)}\]>])/).every(part =>
    !part.trim() || /^\s*(?:readonly\s+)?[\w$]+\s*(?:\?\s*(?:[:(].*)?|(?::[^=]*)?=(?!>).*)$/s.test(part));
}

const TYPE_KINDS = new Set(['class', 'struct', 'interface', 'enum', 'trait', 'union', 'record', 'object', 'type', 'type_alias']);
/** The names of the fields, constants and functions that a type declares itself, not those in its functions. */
function declaredIn(code: string, file: string): Set<string> {
  const names = new Set<string>();
  if (file.endsWith('.py')) {
    for (const [, name] of code.matchAll(/^(\w+)\s*(?::[^=\n]*)?(?:=(?!=)|$)/gm)) names.add(name);
    for (const [, name] of code.matchAll(/\bself\.(\w+)\s*(?::[^=\n]+)?=(?!=)/g)) names.add(name);
    return names;
  }
  let own = '';
  let braces = 0; let parens = 0;
  for (const char of code.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')) {
    if (char === '}' && --braces === 1) own += ';';
    else if (char === ')' && braces === 1) parens--;
    else if (braces < 2 && !parens && char !== '}') own += char === '{' ? ';' : char;
    if (char === '{') braces++;
    else if (char === '(' && braces === 1) parens++;
  }
  for (const part of own.split(/[;\n,()]/)) {
    const found = part.replace(/=[\s\S]*$/, '').replace(/(?<!:):(?!:)[\s\S]*$/, '').replace(/\[[^\]]*\]\s*$/, '').match(/[A-Za-z_$][\w$]*/g);
    if (found) names.add(file.endsWith('.go') ? found[0] : found.at(-1)!);
  }
  return names;
}
/** Names that a user can read as members of a value that the code declares or gives back. */
function membersOf(code: string, kind: string, file: string): Set<string> {
  // Of a function, only an object that it gives back has members that a user can see.
  if (kind === 'function' || kind === 'method') {
    const given = [...code.matchAll(/\breturn\s+([A-Za-z_$][\w$]*)\s*(?:[;}]|$)/gm)].map(match => match[1]);
    if (!/\breturn\s*\(?\s*\{|=>\s*\(\s*\{/.test(code) && !given.some(name => new RegExp(`(?<![\\w$])${escape(name)}\\s*(?::[^=]*)?=\\s*\\{`).test(code))) return new Set();
  }
  const names = new Set([...code.matchAll(/(?:^|[{,;]\s*|\bthis\.)(?:(?:public|readonly|static|protected|override|declare|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*[?!]?\s*(?=[:,}=(;]|$)/gm)].map(match => match[1]));
  if (TYPE_KINDS.has(kind)) for (const name of declaredIn(code, file)) names.add(name);
  return names;
}
/** Names that left a declaration. */
function lostMembers(before: string, after: string, kind: string, file: string): string[] {
  const kept = new Set(after.match(/[A-Za-z_$][\w$]*/g) ?? []);
  const declaredNow = TYPE_KINDS.has(kind) ? declaredIn(after, file) : null;
  const declaredOnce = declaredNow ? declaredIn(before, file) : null;
  return [...membersOf(before, kind, file)].filter(name => !kept.has(name) || (!SCRIPT.test(file) && declaredOnce?.has(name) && !declaredNow!.has(name)));
}
const readsMember = (code: string, name: string) => new RegExp(`(?:\\.|->|::|\\?\\.)${escape(name)}(?![\\w$])|[{,]\\s*\\.?${escape(name)}\\s*(?=[,:}=])`).test(code);
/** Whether a call gives values to something with this name, or to the constructor above it. */
const givesValues = (code: string, name: string) => new RegExp(`(?<![\\w$])(?:${escape(name)}\\s*(?:<[^()]*>\\s*)?|super)\\(\\s*[^)\\s]`).test(code);
/** Files that can name the same things: C and C++ share headers, and JavaScript and TypeScript files import each other. */
const family = (file: string) => SCRIPT.test(file) ? 'script' : /\.(?:c|h|cc|cpp|cxx|hpp|hh|hxx)$/.test(file) ? 'c' : /\.kts?$/.test(file) ? 'java' : file.slice(file.lastIndexOf('.') + 1);

/**
 * Compares the uses that stood before a change with the code after it
 * (recon/VERIFY-CHANGE-VERDICT-CONTRACT.md, addendum 10).
 */
export function compareStates(before: ProjectState, after: ProjectState, changes: FileChange[], root: string): { broken: BrokenUse[]; possible: string[] } {
  const broken = new Map<string, BrokenUse>();
  const possible = new Map<string, Set<string>>();
  const moved = new Map(changes.filter(change => change.from && change.to).map(change => [change.from!, change.to!]));
  const touched = new Set(changes.filter(change => change.from).map(change => change.from!));
  const filesBefore = new Set(before.parsed.map(file => file.filePath));
  const filesAfter = new Set(after.parsed.map(file => file.filePath));
  const placeAfter = (file: string) => moved.get(file) ?? (touched.has(file) ? null : file);
  const placeOf = (file: string) => moved.get(file) ?? file;
  const idAfter = (id: string) => { const file = placeAfter(fileOf(id)); return file === null ? null : file + id.slice(fileOf(id).length); };
  const attributes = (state: ProjectState, id: string) => state.graph.getNodeAttributes(id) as Attributes;

  const addBroken = (file: string, name: string, reason: string) => {
    const key = JSON.stringify([file, name]);
    if (!broken.has(key)) broken.set(key, { file, missing_symbol: name, reason });
  };
  const addPossible = (subject: string, file: string) => {
    if (!possible.has(subject)) possible.set(subject, new Set());
    possible.get(subject)!.add(file);
  };
  const lines = new Map<string, string[] | null>();
  const codeOf = (state: ProjectState, file: string, from = 1, to = Infinity): string => {
    const key = `${state === before ? 'before' : 'after'}\n${file}`;
    if (!lines.has(key)) lines.set(key, state.read(file)?.split(/\r?\n/) ?? null);
    const code = withoutComments(lines.get(key)?.slice(from - 1, to) ?? [], file).join('\n');
    // PHP's `static::$on` uses the property `on`.
    return file.endsWith('.php') ? code.replace(/\$(?=\w)/g, '') : code;
  };
  const codeOfNode = (state: ProjectState, id: string): string => {
    const node = attributes(state, id);
    return node.kind === 'file' ? codeOf(state, node.filePath) : codeOf(state, node.filePath, node.startLine, node.endLine);
  };
  /** How many things with this name a place uses. */
  const usesOfName = (state: ProjectState, source: string, name: string) => !state.graph.hasNode(source) ? 0
    : state.graph.outNeighbors(source).filter(target => attributes(state, target).name === name).length;
  /** The code of a user changed in the same change, so that its author saw it. */
  const userChanged = (source: string): boolean => {
    if (!touched.has(fileOf(source))) return false;
    const next = idAfter(source);
    return !next || !after.graph.hasNode(next) || codeOfNode(before, source) !== codeOfNode(after, next);
  };
  let known: Map<string, Set<string>> | undefined;
  /** Names that a file declares or links to after the change. */
  const namesKnownIn = (file: string): Set<string> => {
    if (!known) {
      known = new Map();
      const add = (path: string, name: string) => { const names = known!.get(path); if (names) names.add(name); else known!.set(path, new Set([name])); };
      after.graph.forEachNode((_id, node) => add(node.filePath, node.name));
      after.graph.forEachEdge((_edge, _attributes, _source, _target, from, to) => add(from.filePath, to.name));
    }
    return known.get(file) ?? new Set();
  };
  /** What a re-export leads to, when that has the same name. */
  const declarationOf = (id: string): string => {
    const seen = new Set<string>();
    while (!seen.has(id) && attributes(after, id).kind === 'export') {
      seen.add(id);
      id = after.graph.outNeighbors(id).find(target => attributes(after, target).name === attributes(after, id).name) ?? id;
    }
    return id;
  };
  /** Names of variables inside functions that went, and that may still stand there. */
  const localNames = new Set<string>();
  const isMember = (node: Attributes) => node.kind === 'method' || node.kind === 'property';
  let declared: Set<string> | undefined;
  /** Whether a file of the project gives this name to others. */
  const isDeclaredSomewhere = (name: string) => (declared ??= new Set(after.graph.filterNodes((_id, node) => node.exported && !isMember(node as Attributes) && node.kind !== 'file').map(id => attributes(after, id).name))).has(name);
  const namesInFile = new Map<string, Set<string>>();
  const unresolvedNames = (file: string) => {
    if (!namesInFile.has(file)) {
      const record = after.parsed.find(item => item.filePath === file);
      const old = before.parsed.find(item => placeAfter(item.filePath) === file);
      const names = (item?: ParsedFile) => [...(item?.unresolvedCalls ?? []).filter(call => call.reason === 'no-local-target' || call.reason === 'receiver-not-local')
        .map(call => call.callee.split('.').at(-1)!), ...(item?.unresolvedTypeRefs ?? []).map(ref => ref.typeName)];
      const known = new Set(names(old));
      namesInFile.set(file, new Set(names(record).filter(name => !known.has(name))));
    }
    return namesInFile.get(file)!;
  };

  /** Whether a name belongs to a function that the source is, or stands in. */
  const isLocalTo = (target: string, source: string): boolean => {
    const owner = target.slice(0, target.lastIndexOf('.'));
    if (target.startsWith(`${source}.`)) return true;
    return owner.includes('::') && source.startsWith(`${owner}.`) && before.graph.hasNode(owner) && ['function', 'method'].includes(attributes(before, owner).kind);
  };
  /** A use of something that is gone. */
  const checkGone = (source: string, target: string, what: string) => {
    if (onlyStandsFor(before.graph, source, target, () => codeOfNode(before, source))) return;
    const { name } = attributes(before, target);
    const sourceFile = fileOf(source);
    const file = placeAfter(sourceFile);
    if (file === null) return;
    const where = idAfter(source)!;
    const present = after.graph.hasNode(where);
    if (present && SCRIPT.test(file) && fileOf(target) !== sourceFile && /^export\s+default\b/.test(codeOfNode(before, target))) {
      // A default export is imported under any name, so only its declaration counts.
      const next = after.graph.outNeighbors(where).find(other => fileOf(other) === placeOf(fileOf(target)) && /^export\s+default\b/.test(codeOfNode(after, other)));
      if (next) {
        const renamed = codeOfNode(before, target).replace(new RegExp(`(?<![\\w$])${escape(name)}(?![\\w$])`, 'g'), attributes(after, next).name);
        const reason = changedDeclaration(renamed, codeOfNode(after, next), attributes(before, target).kind, sourceFile);
        if (reason && !userChanged(source)) addPossible(`The default export of ${fileOf(target)}: ${reason}, but not its use in`, file);
        return;
      }
    }
    if (!touched.has(sourceFile)) {
      const left = usesOfName(after, where, name);
      if (left >= usesOfName(before, source, name)) return;
      if (goesThroughType(before.graph, source, target, left > 0)) addPossible(`${what}, and a method with that name is called in`, file);
      else addBroken(file, name, what);
      return;
    }
    const code = present ? codeOfNode(after, where) : codeOf(after, file);
    const removed = attributes(before, target);
    // `lib.run` can be a use of the exported `run`, but not of a local variable with that name.
    const member = removed.exported || removed.kind === 'method' || removed.kind === 'property';
    if (name === '__file__' || !hasName(code, name, member)) return;
    const linked = present && attributes(after, where).kind !== 'file' ? usesOfName(after, where, name) > 0
      : namesKnownIn(file).has(name);
    if (linked) return;
    // Code that still stands as it was, in a file where nothing new can declare the name.
    const standsAlone = !(removed.kind === 'method' || removed.kind === 'property') && fileOf(target) === sourceFile && present && attributes(after, where).kind !== 'file'
      && code === codeOfNode(before, source) && timesNamed(codeOf(after, file), name) < timesNamed(codeOf(before, sourceFile), name);
    if (standsAlone || unresolvedNames(file).has(name)) addBroken(file, name, what);
    // A local name belongs to the function around it, which was changed with it.
    else if (isLocalTo(target, source)) localNames.add(name);
    else addPossible(`${what}, and the name still stands in`, file);
  };
  const possibleUsers = (id: string, subject: string, gone: boolean) => {
    for (const { source } of openUses(before.graph, id)) {
      const file = placeAfter(fileOf(source));
      if (file === null) continue;
      if (gone ? !touched.has(fileOf(source)) || hasName(codeOf(after, file), attributes(before, id).name) : !userChanged(source)) addPossible(subject, file);
    }
  };

  /** Files in the same folder as a file, or with a link to it, after the change. */
  const neighborsOf = (path: string): string[] => {
    const now = placeAfter(path) ?? moved.get(path);
    const found = new Set<string>();
    if (now == null) return [];
    for (const { filePath } of after.parsed) if (filePath.slice(0, filePath.lastIndexOf('/') + 1) === now.slice(0, now.lastIndexOf('/') + 1)) found.add(filePath);
    after.graph.forEachEdge((_edge, _attributes, _source, _target, from, to) => { if (to.filePath === now) found.add(from.filePath); });
    return [...found].filter(file => file !== now && family(file) === family(now));
  };

  before.graph.forEachNode((id, raw) => {
    const node = raw as Attributes;
    const next = idAfter(id);
    const isFile = node.kind === 'file';
    const gone = next === null || (isFile ? !filesAfter.has(fileOf(next)) : !after.graph.hasNode(next));
    const label = isFile ? node.filePath : `${node.name} in ${node.filePath}`;
    if (gone) {
      const what = next === null ? `${label} was deleted` : isFile ? `${label} is no longer read` : `${label} was removed`;
      for (const source of before.graph.inNeighbors(id)) if (source !== id) checkGone(source, id, what);
      if (!isFile) possibleUsers(id, `${what}, and may be used in`, true);
      // A method can be the one that an interface or a base class asks for.
      const owner = next === null ? null : id.slice(0, id.lastIndexOf('.'));
      if (owner && owner.includes('::') && before.graph.hasNode(owner) && after.graph.hasNode(idAfter(owner)!)) {
        const type = attributes(before, owner).name;
        if (isMember(node) && (CONSTRUCTORS.has(node.name) || node.name === type)
          && /\(\s*(?:self\s*,?)?\s*[^)\s]/.test(codeOfNode(before, id))) {
          for (const source of new Set([...before.graph.inNeighbors(owner), ...before.graph.inNeighbors(id)])) {
            const file = placeAfter(fileOf(source));
            if (source !== owner && file !== null && !userChanged(source) && givesValues(codeOfNode(before, source), type)) addPossible(`${what}, and ${type} is made with values in`, file);
          }
        }
        for (const parent of after.graph.outNeighbors(idAfter(owner)!)) {
          const kind = after.graph.getEdgeAttribute(idAfter(owner)!, parent, 'kind');
          const inherited = `${parent}.${node.name}`;
          if (after.graph.hasNode(inherited) && codeOfNode(after, inherited).includes('{') && attributes(after, parent).kind !== 'interface') continue;
          if ((kind === 'implements' || kind === 'inherits') && hasName(codeOfNode(after, parent), node.name))
            addPossible(`${what}, and its class still has to match`, attributes(after, parent).filePath);
        }
      }
      return;
    }
    if (isFile) return;
    for (const source of before.graph.inNeighbors(id)) {
      const where = idAfter(source);
      if (touched.has(fileOf(source)) || !where || !after.graph.hasNode(where)) continue;
      if (!after.graph.hasEdge(where, next) && usesOfName(after, where, node.name) < usesOfName(before, source, node.name)) addPossible(`A link to ${label} can no longer be proven from`, fileOf(where));
    }
    if (!touched.has(node.filePath)) return;
    const now = attributes(after, next);
    const users = before.graph.inNeighbors(id).filter(source => source !== id && !source.startsWith(`${id}.`));
    if (node.exported && !now.exported) {
      const what = `${label} is no longer exported`;
      for (const source of users) {
        const file = placeAfter(fileOf(source));
        if (fileOf(source) === node.filePath || file === null) continue;
        if (userChanged(source) && !hasName(codeOf(after, file), node.name)) continue;
        if (SCRIPT.test(file)) { if (!after.graph.hasEdge(idAfter(source)!, next) || !touched.has(fileOf(source))) addBroken(file, node.name, what); }
        else addPossible(`${what}, and is used in`, file);
      }
    }
    const [old, fresh] = [codeOfNode(before, id), codeOfNode(after, declarationOf(next))];
    if (old === fresh) return;
    const reason = changedDeclaration(old, fresh, node.kind, node.filePath);
    const owner = id.slice(0, id.lastIndexOf('.'));
    const all = new Set(users);
    // A constructor is used wherever its class is, and a method may be replaced in a subclass.
    if (reason && node.kind === 'method' && owner.includes('::') && before.graph.hasNode(owner)) {
      const builds = CONSTRUCTORS.has(node.name) || node.name === attributes(before, owner).name;
      for (const source of before.graph.inNeighbors(owner)) {
        const kind = before.graph.getEdgeAttribute(source, owner, 'kind');
        if (source.startsWith(`${owner}.`)) continue;
        if (builds ? kind !== 'references-type' : before.graph.hasNode(`${source}.${node.name}`)) all.add(source);
      }
    }
    const lost = reason ? [] : lostMembers(old, fresh, node.kind, node.filePath);
    const hasOwn = (name: string) => before.graph.hasNode(`${id}.${name}`);
    if (lost.length && TYPE_KINDS.has(node.kind)) before.graph.forEachNode(other => { if (other.startsWith(`${id}.`)) all.add(other); });
    for (const source of all) {
      const where = idAfter(source);
      if (!where || userChanged(source)) continue;
      const file = fileOf(where);
      if (reason) { addPossible(`${label}: ${reason}, but not its use in`, file); continue; }
      const code = codeOfNode(before, source);
      const read = lost.filter(name => (readsMember(code, name) || (source.startsWith(`${id}.`) || node.kind === 'enum') && hasName(code, name, false))
        && (hasOwn(name) ? !namesKnownIn(file).has(name) : true));
      if (read.length) addPossible(`${read.join(', ')} left ${label}, and may be read in`, file);
    }
    // A field that is no symbol of its own has no possible uses, so they are looked for here.
    const loose = TYPE_KINDS.has(node.kind) && !SCRIPT.test(node.filePath) ? lost.filter(name => !hasOwn(name)) : [];
    if (loose.length) for (const file of neighborsOf(node.filePath)) {
      const code = codeOf(after, file);
      const read = loose.filter(name => readsMember(code, name) || node.kind === 'enum' && family(file) === 'c' && hasName(code, name, false));
      if (read.length) addPossible(`${read.join(', ')} left ${label}, and may be read in`, file);
    }
    if (reason) possibleUsers(id, `${label}: ${reason}, and it may be used in`, false);
  });

  // A name that lost its import or its declaration, while the file still uses it.
  const linksOf = (state: ProjectState, file: string) => {
    const found = new Map<string, Set<string>>();
    state.graph.forEachEdge((_edge, _attributes, _source, target, from, to) => {
      if (from.filePath === file) { const targets = found.get(to.name); if (targets) targets.add(target); else found.set(to.name, new Set([target])); }
    });
    return found;
  };
  /** The files that a file loads, directly or through others. */
  const loadsOf = (state: ProjectState, file: string): Set<string> => {
    const links = new Map<string, string[]>();
    state.graph.forEachEdge((_edge, link, _source, _target, from, to) => {
      if (link.kind === 'imports' && from.filePath !== to.filePath) { const files = links.get(from.filePath); if (files) files.push(to.filePath); else links.set(from.filePath, [to.filePath]); }
    });
    const found = new Set<string>();
    const open = [file];
    while (open.length) for (const next of links.get(open.pop()!) ?? []) if (!found.has(next)) { found.add(next); open.push(next); }
    return found;
  };
  const exportsIn = new Map<string, FileExports | null>();
  const exportsAt = (state: ProjectState, path: string): FileExports | null => {
    const key = `${state === before ? 'before' : 'after'}\n${path}`;
    if (!exportsIn.has(key)) {
      const text = (state === before ? filesBefore : filesAfter).has(path) ? state.read(path) : null;
      exportsIn.set(key, text === null ? null : exportsOf(path, text, root));
    }
    return exportsIn.get(key)!;
  };
  /** Whether a file exports a name, also one that it passes on. Null when Depwire can't tell. */
  const givesName = (state: ProjectState, path: string, name: string, seen = new Set<string>()): boolean | null => {
    if (seen.has(`${path}\n${name}`)) return false;
    seen.add(`${path}\n${name}`);
    const given = exportsAt(state, path);
    if (!given) return null;
    const next = given.passed.get(name);
    if (next) return givesName(state, next[0], next[1], seen);
    if (given.names.has(name)) return true;
    const passed = name === 'default' ? [] : given.from.map(item => givesName(state, item, name, seen));
    if (passed.includes(true)) return true;
    // The types of a JavaScript file can stand in a `.d.ts` file beside it.
    return !given.isSure || passed.includes(null) || (/\.[cm]?jsx?$/.test(path) && state.read(path.replace(/\.([cm]?)jsx?$/, '.d.$1ts')) !== null) ? null : false;
  };
  /** A name that is there without an import. One that Depwire does not know counts as such when other files use it too. */
  const isKnownGlobal = (name: string, path: string): boolean => {
    if (!/^[A-Z]/.test(name) || path.endsWith('.py')) return isGlobalName(name, path);
    if (isGlobalName(name, path)) return !isDeclaredSomewhere(name);
    if (isDeclaredSomewhere(name)) return false;
    return before.parsed.some(({ filePath: file }) => file !== path && /\.[cm]?[jt]sx?$/.test(file) && hasName(codeOf(before, file), name, false));
  };
  const isKnownPackage = (specifier: string, file: string): boolean => {
    if (specifier.startsWith('node:')) return NODE_MODULES.has(specifier.slice(5));
    const name = /^(?:@[\w.-]+\/)?[\w.-]+(?=\/|$)/.exec(specifier)?.[0];
    if (!name || NODE_MODULES.has(name) || before.parsed.some(item => item.unresolvedImports?.some(other => other.specifier === specifier || other.specifier.startsWith(`${name}/`) || other.specifier === name))) return true;
    let found = false;
    for (let folder = file; folder;) {
      folder = folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '';
      try {
        const manifest = JSON.parse(after.read(`${folder}${folder && '/'}package.json`) ?? 'null');
        if (!manifest) continue;
        found = true;
        const listed = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap(key => Object.keys(manifest[key] ?? {}));
        if (manifest.name === name || listed.includes(name) || listed.includes(`@types/${name.replace(/^@(.*)\//, '$1__')}`)) return true;
      } catch { return true; }
    }
    return !found;
  };
  for (const { from, to } of changes) {
    const text = to === null || !filesAfter.has(to) ? null : after.read(to);
    if (to === null || text === null) continue;
    const now = namesOf(to, text, root);
    const oldText = from === null ? null : before.read(from);
    const old = oldText === null ? null : namesOf(from!, oldText, root);
    if (!now || (oldText !== null && !old)) continue;
    const linkedNow = linksOf(after, to);
    const linkedBefore = from === null ? new Map<string, Set<string>>() : linksOf(before, from);
    const oldCode = from === null ? '' : codeOf(before, from);
    for (const name of now.open) {
      if (now.exact ? [...linkedNow.get(name) ?? []].some(target => fileOf(target) !== to && !isMember(attributes(after, target))) : namesKnownIn(to).has(name)) continue;
      const standing = [...linkedBefore.get(name) ?? []].filter(target => { const next = idAfter(target); return next !== null && after.graph.hasNode(next) && fileOf(target) !== from && !(now.exact && isMember(attributes(before, target))); });
      const isNew = !old?.open.has(name);
      // An open name is none of the file's own, so a link to a variable of that name elsewhere in the file is another thing.
      const wasLinked = [...linkedBefore.get(name) ?? []].some(target => !now.exact || fileOf(target) !== from);
      if (standing.length && (isNew || !now.exact)) {
        const target = attributes(before, standing[0]).filePath;
        if (now.exact) addBroken(to, name, `${name} is still used, but ${to} no longer takes it from ${target}`);
        else addPossible(`${name} is still used, but no longer leads to ${target}, in`, to);
      } else if (isNew && (localNames.has(name) || (!wasLinked && !isBuiltIn(name, to))) && hasName(oldCode, name, false)) addPossible(`${name} is used, but is no longer declared or imported, in`, to);
      else if (!now.exact && old?.imported.has(name) && !now.imported.has(name)) addPossible(`${name} is used, but is no longer imported, in`, to);
      else if (now.exact && isNew && !wasLinked && !isBuiltIn(name, to) && !isKnownGlobal(name, to)) addPossible(`${name} is used, and no file that Depwire reads declares it, in`, to);
    }
    for (const target of now.types) {
      const path = fileOf(target); const name = target.slice(path.length + 2);
      if (!old?.types.includes(target) && filesAfter.has(path) && givesName(after, path, name) === false) addBroken(to, name, `${path} does not export ${name}`);
    }
    for (const specifier of now.packages) if (!old?.packages.includes(specifier) && !isKnownPackage(specifier, to)) addPossible(specifier.startsWith('node:') ? `${specifier} is no module of Node, in` : `${specifier} is in no package.json around`, to);
    // A field of an object or of a type written in place is no symbol: it went when the file only reads it now.
    if (from !== null && /\.[cm]?[jt]sx?$/.test(to)) {
      const code = codeOf(after, to);
      const keys = new Set([...oldCode.matchAll(/(?<=^|[{,;(]|\breadonly)\s*([\p{L}_$][\p{L}\p{N}_$]*)\??\s*:(?!:)/gmu)].map(match => match[1]));
      for (const key of keys) {
        if (linkedNow.has(key) || new RegExp(`(?<![\\w$.])${escape(key)}(?![\\w$])`).test(code) || !new RegExp(`\\.${escape(key)}(?![\\w$])`).test(code)) continue;
        addPossible(`${key} was removed from an object or a type, and is still read in`, to);
      }
    }
    if (now.exact || from === null) continue;
    // `#include "a.h"` or `require_relative 'a'` went, and names from that file are still used.
    const [loadedBefore, loadedNow] = [loadsOf(before, from), new Set([...loadsOf(after, to)])];
    for (const path of loadedBefore) {
      const next = placeAfter(path) ?? placeOf(path);
      if (loadedNow.has(next) || !filesAfter.has(next) || next === to) continue;
      const names = new Set(after.graph.filterNodes((_id, node) => node.filePath === next && node.kind !== 'file' && node.kind !== 'property' && now.open.has(node.name)).map(id => attributes(after, id).name));
      // A C header names functions whose code stands elsewhere.
      if (/\.h\w*$/.test(next)) after.graph.forEachEdge((_edge, link, _source, _target, from, target) => { if (from.filePath === next && link.kind !== 'imports' && now.open.has(target.name) && !loadedNow.has(target.filePath)) names.add(target.name); });
      for (const other of loadedNow) after.graph.forEachNode((_id, node) => { if (node.filePath === other) names.delete(node.name); });
      if (names.size) addPossible(`${[...names].sort(compareCanonical).slice(0, 3).join(', ')} is still used, but ${next} is no longer loaded, in`, to);
    }
  }

  // An object may go to code outside the project, which then calls its functions. Objects without a
  // name are numbered, so they are compared by their text.
  const functionsOf = (state: ProjectState, file: string) => state.graph.filterNodes((_id, node) => node.filePath === file && node.metadata?.functionValue);
  const times = (code: string[], start: string) => code.filter(line => line.includes(start)).length;
  for (const from of touched) {
    const file = placeAfter(from);
    if (file === null || !filesAfter.has(file)) continue;
    const [old, fresh] = [before.read(from), after.read(file)].map(text => text?.split(/\r?\n/) ?? []);
    const left = functionsOf(after, file).map(id => attributes(after, id).name);
    const had = functionsOf(before, from);
    for (const id of had) {
      const { name, startLine } = attributes(before, id);
      const text = old[startLine - 1]?.trim();
      if (!text || times(fresh, text) >= times(old, text) || before.graph.inDegree(id)) continue;
      if (left.filter(item => item === name).length >= had.filter(item => attributes(before, item).name === name).length) continue;
      const head = headOfObject(old, startLine, name);
      if (head !== null && times(fresh, head) >= times(old, head)) addPossible(`${name} left an object that may be used outside the project, in`, file);
    }
  }

  // A link to a name that is no symbol, such as one that a Python package only passes on.
  const droppedBefore = new Set(droppedLinks(before.graph).map(drop => `${idAfter(drop.source)}\n${idAfter(drop.attemptedTarget)}`));
  for (const drop of droppedLinks(before.graph)) {
    const file = placeAfter(fileOf(drop.source));
    const target = fileOf(drop.attemptedTarget);
    if (file !== null && placeAfter(target) === null && !touched.has(fileOf(drop.source)) && before.parsed.some(item => item.filePath === target))
      addBroken(file, drop.attemptedTarget.slice(target.length + 2), `${target} was deleted`);
  }
  for (const drop of droppedLinks(after.graph)) if (!droppedBefore.has(`${drop.source}\n${drop.attemptedTarget}`))
    addPossible(`${drop.attemptedTarget.replace('::', ' has no symbol ')}, which is named in`, fileOf(drop.source));

  // Names that a file passes on, as an index file does, or imports. Nothing in the project has to use them.
  const cameFrom = new Map(changes.filter(change => change.to !== null).map(change => [change.to!, change.from]));
  const passing = new Set([...cameFrom.keys()].filter(file => SCRIPT.test(file)));
  const losesExports = changes.some(({ from, to }) => {
    const old = from !== null && SCRIPT.test(from) ? exportsAt(before, from) : null;
    const now = old && to !== null ? exportsAt(after, to) : null;
    return old && (!now || (old.isSure && !now.isSure) || [...old.names].some(name => !now.names.has(name)) || old.from.some(path => !now.from.includes(placeOf(path))));
  });
  if (losesExports) for (const { filePath } of after.parsed) {
    if (SCRIPT.test(filePath) && /\bexport\b[^;'"`]*\bfrom\b/.test(after.read(filePath) ?? '')) passing.add(filePath);
  }
  for (const file of passing) {
    const now = exportsAt(after, file);
    if (!now) continue;
    const from = cameFrom.has(file) ? cameFrom.get(file)! : file;
    const old = from === null ? null : exportsAt(before, from);
    const named = (list: Iterable<[string, string]>) => [...list].map(([path, name]) => ({ key: `${placeOf(path)}\n${name}`, path, name }));
    const stood = new Map(old ? named([...old.passed.values(), ...old.taken]).map(item => [item.key, item]) : []);
    for (const { key, path, name } of named([...now.passed.values(), ...now.taken])) {
      const given = givesName(after, path, name);
      const was = stood.get(key);
      if (given === true || (was && givesName(before, was.path, name) !== true)) continue;
      if (given === false) addBroken(file, name, `${path} does not export ${name}`);
      else if (was && filesAfter.has(path)) addPossible(`${path} may no longer export ${name}, which is named in`, file);
    }
  }

  const hasOtherForm = findOtherForms(root, changes);
  const oldRecords = new Map(before.parsed.map(file => [placeAfter(file.filePath), file]));
  for (const file of after.parsed) {
    const key = (item: { specifier: string; reason: string }) => `${item.reason}\n${item.specifier}`;
    const known = new Set((oldRecords.get(file.filePath)?.unresolvedImports ?? []).map(key));
    for (const item of file.unresolvedImports ?? []) {
      if (known.has(key(item))) continue;
      // In JavaScript this is only a module taken as one value, such as `const a = require('./a')`.
      if (item.reason === 'unproven-symbol' && /\.[cm]?jsx?$/.test(file.filePath)) continue;
      // Built files are often left out of a project until it is built.
      const leftOut = item.specifier.split('/').slice(0, -1).some(part => !/^\.{1,2}$/.test(part) && isSkippedEntry(part));
      const isElsewhere = MISSING.has(item.reason) && !leftOut && hasOtherForm(item.specifier, file.filePath);
      if (MISSING.has(item.reason) && !leftOut && !isElsewhere) addBroken(file.filePath, item.specifier, `${item.specifier} names nothing in the project after the change`);
      else if (leftOut || isElsewhere || UNCLEAR.has(item.reason)) addPossible(`${item.specifier} could not be resolved after the change in`, file.filePath);
    }
  }
  return {
    broken: [...broken.values()].sort((a, b) => compareCanonical(a.file, b.file) || compareCanonical(a.missing_symbol, b.missing_symbol)),
    possible: [...possible].sort(([a], [b]) => compareCanonical(a, b)).map(([subject, files]) => `${subject} ${listFiles(files)}`),
  };
}

const timesNamed = (text: string, name: string) => (text.match(new RegExp(`(?<![\\w$])${escape(name)}(?![\\w$])`, 'g')) ?? []).length;

/**
 * Whether a call names a type and not what runs: several methods answer it, or the one that does
 * belongs to an object in a file that the caller never names, such as a stand-in in a test.
 */
export function goesThroughType(graph: DirectedGraph, source: string, target: string, others: boolean): boolean {
  const removed = graph.getNodeAttributes(target);
  if (removed.kind !== 'method') return false;
  if (others) return true;
  if (!removed.metadata?.functionValue) return false;
  const file = graph.getNodeAttribute(source, 'filePath');
  return file !== removed.filePath && !graph.someEdge((_edge, _attributes, _from, _to, from, to) =>
    from.filePath === file && to.filePath === removed.filePath && to.kind !== 'method' && to.kind !== 'property');
}

/**
 * The start of the object around a function in it, such as `serve({`. With it one can tell an object
 * that lost a member from one that went as a whole.
 */
function headOfObject(code: string[], line: number, name: string): string | null {
  let depth = 0;
  for (let at = line - 1; at >= 0; at--) {
    for (let i = at === line - 1 ? code[at].indexOf(name) - 1 : code[at].length - 1; i >= 0; i--) {
      if (code[at][i] === '}') depth++;
      else if (code[at][i] === '{' && depth-- === 0) return code[at].slice(0, i + 1).trim();
    }
  }
  return null;
}

/**
 * A method of an interface or base class leads to each method that can run in its place. It names none
 * of them, so nothing in it breaks when one goes.
 */
export function onlyStandsFor(graph: DirectedGraph, source: string, target: string, code: () => string): boolean {
  const [from, to] = [graph.getNodeAttributes(source), graph.getNodeAttributes(target)] as [Attributes, Attributes];
  const isMember = (node: Attributes) => node.kind === 'method' || node.kind === 'property';
  return isMember(from) && isMember(to) && from.name === to.name
    && (code().match(new RegExp(`(?<![\\w$])${escape(from.name)}(?![\\w$])`, 'g')) ?? []).length <= 1;
}

interface DroppedLink { source: string; attemptedTarget: string; reason: string }
/** Links whose end is no symbol of the project. */
export const droppedLinks = (graph: DirectedGraph): DroppedLink[] =>
  ([...(graph.getAttribute('edgeDrops') ?? []), ...(graph.getAttribute('crossLanguageDrops') ?? [])] as DroppedLink[])
    .filter(drop => drop.reason.startsWith('missing-'));

/** The graph with a dropped link between two files as a link of those files, so that no cycle goes unseen. */
export function withDroppedLinks(graph: DirectedGraph): DirectedGraph {
  const dropped = droppedLinks(graph);
  if (!dropped.length) return graph;
  const inFile = new Map<string, string>();
  graph.forEachNode((id, node) => { if (!inFile.has(node.filePath)) inFile.set(node.filePath, id); });
  const full = graph.copy() as DirectedGraph;
  for (const { source, attemptedTarget } of dropped) {
    const from = full.hasNode(source) ? source : inFile.get(fileOf(source));
    const to = inFile.get(fileOf(attemptedTarget));
    if (from && to && from !== to && fileOf(from) !== fileOf(to) && !full.hasEdge(from, to)) full.addEdge(from, to, { kind: 'imports', filePath: fileOf(from), line: 1 });
  }
  return full;
}

/**
 * Uses outside its own file that may be of this symbol. A member of a JavaScript module that nothing
 * imports can't be reached, so a use of the same name is not one of them.
 */
export function openUses(graph: DirectedGraph, id: string): Array<{ source: string; line: number }> {
  const node = graph.getNodeAttributes(id) as Attributes;
  const sites = (node.metadata?.possibleUseSites ?? []).filter(site => fileOf(site.source) !== node.filePath);
  if (!sites.length || !SCRIPT.test(node.filePath) || (node.kind !== 'method' && node.kind !== 'property')) return sites;
  let module = false; let linked = false;
  graph.forEachNode((other, attrs) => {
    if (linked || attrs.filePath !== node.filePath) return;
    module ||= attrs.exported === true;
    linked = graph.inNeighbors(other).some(source => fileOf(source) !== node.filePath);
  });
  return module && !linked ? [] : sites;
}

export function listFiles(files: Iterable<string>): string {
  const sorted = [...files].sort(compareCanonical);
  return sorted.slice(0, 5).join(', ') + (sorted.length > 5 ? ` and ${sorted.length - 5} more` : '');
}
