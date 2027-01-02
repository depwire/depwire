import { posix } from 'path';

/** A request to a server whose address is a variable: fetch(`${BASE}/users/${id}`). */
export interface ServerCall {
  /** Undefined when the code does not show it. */
  method?: string;
  /** Without the address. A part that is only known later is `__PARAM__`. */
  path: string;
  file: string;
  line: number;
}

export interface ServerRoute {
  method: string;
  path: string;
  file: string;
  line: number;
}

interface Route { receiver: string; method: string; path: string; line: number }
interface Mount { receiver: string; prefix: string; names: string[]; line: number }

interface RouteFile {
  /** The names of objects that take routes, and the path that each was made with. */
  routers: Map<string, string>;
  routes: Route[];
  mounts: Mount[];
  /** By local name: the file it comes from, and its name there. */
  imports: Map<string, { from: string; name: string }>;
  exports: Map<string, { from?: string; name: string }>;
}

const VERBS = 'get|post|put|delete|patch';
const MAKES_ROUTER = /(?:const|let|var)\s+(\w+)(?:\s*:\s*[^=\n]+)?\s*=\s*(?:await\s+)?(?:new\s+)?(?:\w+\s*\.\s*)?(?:Hono|OpenAPIHono|express|Router|KoaRouter|[fF]astify|Elysia)\s*(?:<[^;\n]*?>)?\s*\(/g;
/** What people call the object that sends requests. */
const CLIENT = /axios|http|client|request|agent|fetch|^(?:ky|got)$/i;
const MAX_CALL = 1500;

export function isComment(line: string): boolean { return /^\s*(?:\/\/|\*|\/\*)/.test(line); }

/** What stands between the bracket at this place and the one that closes it. */
function inBrackets(source: string, open: number): string {
  let depth = 0;
  let quote = '';
  const end = Math.min(source.length, open + MAX_CALL);
  for (let at = open; at < end; at++) {
    const char = source[at];
    if (quote) {
      if (char === '\\') at++; else if (char === quote) quote = '';
    } else if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '(' || char === '{' || char === '[') depth++;
    else if ((char === ')' || char === '}' || char === ']') && --depth === 0) return source.slice(open + 1, at);
  }
  return source.slice(open + 1, end);
}

/** The names of the objects in this file that take routes. */
export function findRouters(source: string): Map<string, string> {
  const routers = new Map<string, string>();
  for (const match of source.matchAll(MAKES_ROUTER)) {
    const open = match.index + match[0].length - 1;
    const after = source.slice(open + inBrackets(source, open).length + 2, open + MAX_CALL);
    routers.set(match[1], after.match(/^\s*\.\s*basePath\s*\(\s*['"`]([^'"`]+)['"`]/)?.[1] ?? '');
  }
  return routers;
}

/**
 * Whether `receiver.get('/path', ...)` says what a server answers, and does not ask for it.
 * `rest` is what follows the path.
 */
export function isRouteDefinition(receiver: string, rest: string, routers: Map<string, string>): boolean {
  if (routers.has(receiver) || /(?:app|routers?|routes?)$/i.test(receiver)) return true;
  return !CLIENT.test(receiver) && /^\s*,(?:[^'"`{]*,)?\s*(?:async\b\s*)?(?:function\b|\w+\s*=>|\([^)]*\)\s*(?::[^=]+)?=>)/.test(rest);
}

function readFile(source: string): RouteFile {
  const routers = findRouters(source);
  const file: RouteFile = { routers, routes: [], mounts: [], imports: new Map(), exports: new Map() };
  const lines = source.split('\n');
  const names = (list: string, add: (local: string, name: string) => void): void => {
    for (const part of list.split(',')) { const match = part.match(/^\s*(?:type\s+)?(\w+)(?:\s*(?:as|:)\s*(\w+))?\s*$/); if (match) add(match[2] ?? match[1], match[1]); }
  };
  for (const match of source.matchAll(/^\s*import\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\}\s*)?from\s*['"](\.[^'"]*)['"]/gm)) {
    if (match[1]) file.imports.set(match[1], { from: match[3], name: 'default' });
    names(match[2] ?? '', (local, name) => file.imports.set(local, { from: match[3], name }));
  }
  for (const match of source.matchAll(/(?:const|let|var)\s+(?:(\w+)|\{([^}]*)\})\s*=\s*require\s*\(\s*['"](\.[^'"]*)['"]\s*\)(?:\s*\.\s*(\w+))?/g)) {
    if (match[1]) file.imports.set(match[1], { from: match[3], name: match[4] ?? 'default' });
    names(match[2] ?? '', (local, name) => file.imports.set(local, { from: match[3], name }));
  }
  for (const match of source.matchAll(/^\s*export\s*\{([^}]*)\}(?:\s*from\s*['"](\.[^'"]*)['"])?/gm)) names(match[1], (outer, name) => file.exports.set(outer, { from: match[2], name }));
  const main = source.match(/^\s*(?:export\s+default|module\.exports\s*=)\s*(\w+)\s*;?\s*$/m);
  if (main) file.exports.set('default', { name: main[1] });

  lines.forEach((text, index) => {
    if (isComment(text)) return;
    const line = index + 1;
    const route = text.match(new RegExp(`(\\w+)\\s*\\.\\s*(${VERBS})\\s*\\(\\s*(['"\`])(/[^'"\`]*)\\3(.*)$`));
    if (route && isRouteDefinition(route[1], route[5], routers)) file.routes.push({ receiver: route[1], method: route[2].toUpperCase(), path: route[4], line });
    const mount = text.match(/(\w+)\s*\.\s*(?:route|use|mount)\s*\(\s*(['"`])(\/[^'"`]*)\2\s*,(.*)$/);
    if (!mount) return;
    const given = mount[4].match(/require\s*\(\s*['"](\.[^'"]*)['"]\s*\)/);
    if (given) { const name = `require ${given[1]}`; file.imports.set(name, { from: given[1], name: 'default' }); file.mounts.push({ receiver: mount[1], prefix: mount[3], names: [name], line }); }
    else file.mounts.push({ receiver: mount[1], prefix: mount[3], names: mount[4].match(/\b[A-Za-z_]\w*\b(?!\s*\()/g) ?? [], line });
  });
  return file;
}

function join(prefix: string, path: string): string { return `${prefix.replace(/\/$/, '')}/${path.replace(/^\//, '')}`.replace(/(.)\/$/, '$1'); }

/** All routes of the project's Express, Hono and similar servers, with the paths they are mounted on. */
export function findServerRoutes(sources: Map<string, string>): ServerRoute[] {
  const files = new Map<string, RouteFile>();
  for (const [path, source] of sources) if (/\.\s*(?:get|post|put|delete|patch|route|use|mount)\s*\(|\bexport\b[^\n]*\bfrom\b/.test(source)) files.set(path, readFile(source));

  const locate = (from: string, to: string): string | undefined => {
    const base = posix.join(posix.dirname(from), to);
    const plain = base.replace(/\.(?:[cm]?js|jsx)$/, '');
    return [base, ...['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'].map(end => plain + end)].find(path => files.has(path));
  };
  /** The object that a name stands for: its file, and its name there. */
  const follow = (path: string, name: string, isLocal: boolean, steps = 0): string | undefined => {
    const file = files.get(path);
    if (!file || steps > 8) return undefined;
    const next = isLocal ? file.imports.get(name) : file.exports.get(name);
    if (!next) return file.routers.has(name) ? `${path}\n${name}` : undefined;
    if (!next.from) return follow(path, next.name, true, steps + 1);
    const target = locate(path, next.from);
    return target && follow(target, next.name, false, steps + 1);
  };

  const mounted = new Map<string, Array<{ file: string; receiver: string; prefix: string }>>();
  for (const [path, file] of files) for (const mount of file.mounts) for (const name of mount.names) {
    const key = follow(path, name, true);
    if (!key) continue;
    const list = mounted.get(key) ?? [];
    list.push({ file: path, receiver: mount.receiver, prefix: mount.prefix });
    mounted.set(key, list);
  }

  const prefixes = (path: string, name: string, seen: string[] = []): string[] => {
    const key = `${path}\n${name}`;
    if (seen.includes(key)) return [];
    const own = files.get(path)!.routers.get(name) ?? '';
    const around = mounted.get(key);
    return around ? around.flatMap(item => prefixes(item.file, item.receiver, [...seen, key]).map(before => join(join(before, item.prefix), own))) : [own];
  };
  return [...files].flatMap(([path, file]) => file.routes.flatMap(route => [...new Set(prefixes(path, route.receiver))].map(before => ({ method: route.method, path: join(before, route.path), file: path, line: route.line }))));
}

/** Requests to an address that is a variable. Those that are clearly to another company's server are left out. */
export function findServerCalls(source: string, file: string): ServerCall[] {
  const calls: ServerCall[] = [];
  let at = 0;
  source.split('\n').forEach((text, index) => {
    const start = at;
    at += text.length + 1;
    if (isComment(text)) return;
    const match = text.match(new RegExp(`(?:\\bfetch|\\b(\\w+)\\s*\\.\\s*(${VERBS}))\\s*(?:<[^()]*>)?\\s*\\(\\s*\`\\$\\{([^{}]*)\\}(/[^\`]*)\``));
    if (!match || (match[1] && !CLIENT.test(match[1]))) return;
    const base = match[3].trim().match(/(\w+)\W*$/)?.[1];
    if (base && new RegExp(`\\b${base}\\b\\s*(?::[^=\\n]*)?[=:]\\s*['"\`]https?://(?!localhost|127\\.|0\\.0\\.0\\.0)`).test(source)) return;
    const given = inBrackets(source, source.indexOf('(', start + match.index!)).slice(1).replace(/^[^`]*`\s*,?/, '').trim();
    const method = match[2]?.toUpperCase() ?? given.match(/\bmethod\s*:\s*['"`](\w+)['"`]/)?.[1].toUpperCase() ?? (!given || (given.startsWith('{') && !/\bmethod\b|\.\.\./.test(given)) ? 'GET' : undefined);
    calls.push({ method, path: match[4].replace(/\$\{[^{}]*\}/g, '__PARAM__').replace(/[?#].*$/, '').replace(/(.)\/$/, '$1'), file, line: index + 1 });
  });
  return calls;
}

/** Whether this route answers this request. */
export function answers(route: ServerRoute, call: ServerCall): boolean {
  if (call.method && call.method !== route.method) return false;
  const wanted = call.path.split('/');
  const parts = route.path.split('/');
  return wanted.length === parts.length && parts.every((part, index) => part.startsWith(':') ? wanted[index] !== '' : part === wanted[index]);
}
