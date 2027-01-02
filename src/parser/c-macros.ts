/**
 * C and C++ files hold words such as `JSON_API` in `class JSON_API Value {` that only the
 * preprocessor understands. A parser without it takes them for a type or a name, and then
 * loses the class or the function. This finds those words by where they stand.
 */

const CAPITALS = /\b[A-Z][A-Z0-9_]{2,}\b/g;
const TYPE_HEAD = /\b(class|struct|union|enum(?:\s+class)?)\s+$/;
const NAME_AND_BODY = /\s+(?!final\b)[A-Za-z_]\w*\s*(?:<[^;{}()]*>\s*)?(?:final\s*)?(?:\{|:(?!:))/y;
const NAME_AND_END = /\s+[A-Za-z_]\w*\s*;/y;
/** Words that begin a declaration, so that a word right before them is no type. */
const DECLARES = /\s+(?:struct|class|template|namespace|typedef|enum|union|static|inline|extern|virtual|explicit|constexpr|friend|using|void|int|char|bool|float|double|long|short|unsigned|signed|auto|size_t)\b/y;
const TWO_NAMES = /\s+(?:const\s+)?(?!(?:const|volatile|and|or|xor|not|not_eq|bitand|bitor|else)\b)[A-Za-z_]\w*(?:::\w+)*(?:<[^;{}()]*>)?(?:\s*[*&]+\s*|\s+)(?!(?:const|volatile|and|or|xor|not|not_eq|bitand|bitor|final|override|noexcept)\b)(?![A-Z][A-Z0-9_]{2,}\b)[A-Za-z_~]/y;
const NAME_AND_CALL = /\s+[A-Za-z_]\w*(?:::~?\w+)*\s*\(/y;
/** `Value::Value(` and `Value::operator bool(` have no type in front. */
const NO_RESULT = /\s+(?:\w+::)*(\w+)::(?:~?\1\s*\(|operator\b)/y;
const BODY = /\s*\{/y;
/** `int ` or `Value* `, and not a word such as `static` or `return` that can stand before a type. */
const RESULT = /(?:\*|&|\b(?!(?:static|const|volatile|extern|inline|return|else|new|typedef|struct|class|union|enum|virtual|explicit|constexpr|friend|register|mutable|case|goto|throw|delete|typename|public|private|protected|using|operator|do)\b)[A-Za-z_]\w*)\s*$/;

const COMMENT_OR_TEXT = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"/g;

/** Where the words stand, as `[start, end]`. */
export function findMacroWords(text: string): Array<[number, number]> {
  if (text.search(CAPITALS) < 0) return [];
  const source = text.replace(COMMENT_OR_TEXT, match => match[0] === '/' ? match.replace(/[^\n]/g, ' ') : match);
  const found: Array<[number, number]> = [];
  const test = (pattern: RegExp, at: number): boolean => { pattern.lastIndex = at; return pattern.test(source); };
  const words = [...source.matchAll(CAPITALS)].filter(match => !isDirective(source, match.index));
  // From the end, because a word before such a word can be one too.
  let next = -1;
  for (const match of words.reverse()) {
    const start = match.index, end = start + match[0].length;
    const before = source.slice(Math.max(0, start - 80), start);
    const head = TYPE_HEAD.exec(before);
    const isHidden = head
      ? test(NAME_AND_BODY, end) || (head[1] === 'class' && test(NAME_AND_END, end)) || (next >= 0 && !source.slice(end, next).trim())
      : test(DECLARES, end) || test(TWO_NAMES, end) || test(NO_RESULT, end) || (/\)\s*(?:const\s*)?$/.test(before) && test(BODY, end))
        || (RESULT.test(before) && test(NAME_AND_CALL, end) && !/[A-Z][A-Z0-9_]{2,}\s*$/.test(before)) || isAlone(source, start, end, next);
    if (isHidden) { found.push([start, end]); next = start; }
  }
  return found.reverse();
}

/** The same text with spaces for those words, so that every other word keeps its place. */
export function hideMacroWords(source: string): string {
  let result = '', from = 0;
  for (const [start, end] of findMacroWords(source)) {
    result += source.slice(from, start) + ' '.repeat(end - start);
    from = end;
  }
  return from ? result + source.slice(from) : source;
}

/** In a C file, `namespace lib {` and `extern "C" {` between `#ifdef __cplusplus` and `#endif` are for C++ alone. */
export function hideCppWraps(source: string): string {
  if (!source.includes('__cplusplus')) return source;
  return source.replace(/^([ \t]*#[ \t]*if(?:def[ \t]+|[ \t]+defined[ \t]*\(?[ \t]*)__cplusplus\b[^\n]*\n)([^#]*)(?=^[ \t]*#)/gm, (all: string, head: string, body: string) => {
    const left = body.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '').replace(/extern\s*"C"|(?:inline\s+)?\bnamespace\b(?:\s+[\w:]+)?|using\s+namespace\s+[\w:]+\s*;/g, '').replace(/[{}]/g, '');
    return left.trim() ? all : head + body.replace(/[^\n\r]/g, ' ');
  });
}

/** `LIBRARY_BEGIN` on its own line, between declarations. */
function isAlone(source: string, start: number, end: number, next: number): boolean {
  const lineStart = source.lastIndexOf('\n', start - 1) + 1;
  const lineEnd = source.indexOf('\n', end);
  if (source.slice(lineStart, start).trim() || source.slice(end, lineEnd < 0 ? source.length : lineEnd).trim()) return false;
  const before = source.slice(Math.max(0, lineStart - 400), lineStart).trimEnd();
  const last = before.slice(before.lastIndexOf('\n') + 1).trimStart();
  if (before && !/[;}]$/.test(before) && !last.startsWith('#')) return false;
  let at = end;
  while (at < source.length && /\s/.test(source[at])) at++;
  return at === source.length || source[at] === '#' || source[at] === '}' || at === next;
}

function isDirective(source: string, at: number): boolean {
  let start = source.lastIndexOf('\n', at - 1) + 1;
  while (start > 1 && source[start - 2] === '\\') start = source.lastIndexOf('\n', start - 2) + 1;
  while (source[start] === ' ' || source[start] === '\t') start++;
  return source[start] === '#';
}
