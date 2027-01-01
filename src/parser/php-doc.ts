import type { Chain, NamedType } from './token-model.js';

/** The types that a PHP comment gives. `vars` has them by name, and under '' the one without a name. */
export interface PhpDoc { params: Map<string, Chain>; vars: Map<string, Chain>; result?: Chain }

const PLAIN = new Set(['', 'int', 'integer', 'float', 'double', 'string', 'bool', 'boolean', 'mixed', 'void', 'never', 'null', 'false', 'true', 'object', 'resource', 'scalar',
  'numeric', 'array-key', 'non-empty-string', 'numeric-string', 'literal-string', 'class-string', 'callable-string', 'positive-int', 'non-negative-int', 'negative-int', 'lowercase-string', 'non-falsy-string', 'truthy-string']);
const LISTS = new Set(['array', 'list', 'non-empty-array', 'non-empty-list', 'iterable']);

export function readPhpDoc(text: string): PhpDoc {
  const doc: PhpDoc = { params: new Map(), vars: new Map() };
  const clean = text.replace(/^\/\*\*|\*\/$/g, '').replace(/^[^\S\n]*\*/gm, '');
  // What is written for a checker, as in `@phpstan-param`, says more than the plain line and comes last.
  const lines = [...clean.matchAll(/@(?:(phpstan|psalm)-)?(param|return|var)\s+/g)].sort((a, b) => Number(Boolean(a[1])) - Number(Boolean(b[1])));
  for (const line of lines) {
    const start = line.index + line[0].length;
    const end = typeEnd(clean, start);
    const type = readType(clean.slice(start, end));
    if (!type) continue;
    const name = /^\s*&?(?:\.\.\.)?(\$\w+)/.exec(clean.slice(end, end + 200))?.[1] ?? '';
    if (line[2] === 'return') doc.result = type;
    else if (line[2] === 'var') doc.vars.set(name, type);
    else if (name) doc.params.set(name, type);
  }
  return doc;
}

/** Where a type ends: at the first space that is not between brackets or next to a `|`. */
function typeEnd(text: string, start: number): number {
  let depth = 0;
  for (let at = start; at < text.length; at++) {
    const char = text[at];
    if ('<({['.includes(char)) depth++;
    else if ('>)}]'.includes(char)) depth--;
    else if (/\s/.test(char) && depth <= 0) {
      const next = /^\s*(\S)/.exec(text.slice(at, at + 20))?.[1];
      if (next !== '|' && !['|', ':'].includes(text[at - 1])) return at;
    }
  }
  return text.length;
}

function split(text: string, mark: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let at = 0; at < text.length; at++) {
    if ('<({['.includes(text[at])) depth++;
    else if ('>)}]'.includes(text[at])) depth--;
    else if (text[at] === mark && depth === 0) { parts.push(text.slice(from, at)); from = at + 1; }
  }
  return [...parts, text.slice(from)].map(part => part.trim());
}

function readType(text: string): Chain | undefined {
  const types = alternatives(text);
  if (!types.length) return undefined;
  return types.length === 1 ? ['typed', types[0]] : ['any', types.slice(0, 6).map((type): Chain => ['typed', type])];
}

function alternatives(text: string): NamedType[] {
  return split(text.trim().replace(/^\((.*)\)$/s, '$1'), '|').flatMap(part => split(part, '&')).flatMap(named);
}

/** One type, or nothing when it is a number, a text and the like. */
function named(text: string): NamedType[] {
  const type = text.replace(/^\?/, '').trim();
  if (type.endsWith('[]')) {
    const items = alternatives(type.slice(0, -2));
    return items.length ? items.map(item => ['[]', item]) : [['[]']];
  }
  if (/^(?:callable|\\?Closure)\s*\(/.test(type)) {
    const result = /\)\s*:\s*([^)]*)$/s.exec(type)?.[1];
    return [['=>', (result && alternatives(result)[0]) || ['']]];
  }
  const generic = /^([\w\\$-]+)\s*<(.*)>$/s.exec(type);
  if (generic) {
    const parts = split(generic[2], ',').map(part => alternatives(part));
    if (LISTS.has(generic[1])) return parts.at(-1)!.length ? parts.at(-1)!.map(item => [parts.length > 1 ? '{}' : '[]', item]) : [['[]']];
    if (PLAIN.has(generic[1])) return [];
    return [[pathName(generic[1]), ...parts.map((part): NamedType => part[0] ?? ['int'])]];
  }
  if (LISTS.has(type) || /^(?:array|list|object)\s*\{/.test(type)) return [['[]']];
  return PLAIN.has(type) || !/^[\w\\$]+$/.test(type) || /^\d/.test(type) ? [] : [[pathName(type)]];
}

function pathName(name: string): string { return name.replace(/\\/g, '.'); }
