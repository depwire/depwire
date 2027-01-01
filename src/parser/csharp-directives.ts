/**
 * `#if` can stand in the middle of a class head, a parameter list or a statement, where a
 * parser without a preprocessor loses the class around it. This gives the same text with
 * spaces for the directives, so that every other word keeps its place. Every branch stays,
 * except where two branches are two versions of one piece of code: there the first one stays.
 */

const DIRECTIVE = /^[ \t\uFEFF]*#[ \t]*(if|elif|else|endif|region|endregion|define|undef|pragma|line|error|warning|nullable)\b[^\n]*/gm;
const SWIFT_DIRECTIVE = /^[ \t\uFEFF]*#(if|elseif|else|endif)\b[^\n]*/gm;
/** Texts and comments, whose brackets are no brackets. */
const NO_CODE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|@\$?"(?:""|[^"])*"|\$?"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])+'/g;

interface Group { starts: number[]; }

export function hideDirectives(source: string, isForUses = false, language: 'csharp' | 'swift' = 'csharp'): string {
  const isSwift = language === 'swift';
  const open: Group[] = [], hidden: Array<[number, number]> = [];
  const found = [...source.matchAll(isSwift ? SWIFT_DIRECTIVE : DIRECTIVE)];
  if (!found.length) return source;
  const directives: Array<[number, number]> = [];
  for (const match of found) {
    const start = match.index, end = start + match[0].length;
    directives.push([start, end]);
    const word = match[1];
    if (word === 'if') open.push({ starts: [end] });
    else if (word === 'elif' || word === 'elseif' || word === 'else' || word === 'endif') {
      const group = open.at(-1);
      if (!group) continue;
      group.starts.push(start, end);
      if (word !== 'endif') continue;
      open.pop();
      const branches: Array<[number, number]> = [];
      for (let index = 0; index + 1 < group.starts.length; index += 2) branches.push([group.starts[index], group.starts[index + 1]]);
      if (branches.length > 1 && !branches.every(([from, to]) => isWhole(source.slice(from, to), isSwift))) hidden.push(...branches.slice(1));
    }
  }
  const text = blank(source, directives);
  // What a hidden branch names is still used in some build. Only its brackets go.
  return blank(text, hidden, isForUses ? /[{}()[\];]/g : undefined);
}

/** Declarations or statements that can stand next to other ones. */
function isWhole(text: string, isSwift: boolean): boolean {
  const code = text.replace(isSwift ? SWIFT_DIRECTIVE : DIRECTIVE, '').replace(NO_CODE, match => match[0] === '/' ? ' ' : '""').trim();
  if (!code) return true;
  let depth = 0;
  for (const char of code) {
    if ('({['.includes(char)) depth++;
    else if (')}]'.includes(char) && --depth < 0) return false;
  }
  if (isSwift) return !depth && !/^(?:[:,?&|+=)]|else\b|where\b|in\b)|[,(=:]$/.test(code);
  return !depth && /[;}\]]$/.test(code) && !/^(?:[:,.?&|+=)]|else\b|where\b)/.test(code);
}

function blank(source: string, parts: Array<[number, number]>, only: RegExp = /[^\r\n]/g): string {
  let result = '', from = 0;
  for (const [start, end] of parts.sort((a, b) => a[0] - b[0])) {
    if (end <= from) continue;
    const at = Math.max(start, from);
    result += source.slice(from, at) + source.slice(at, end).replace(only, ' ');
    from = end;
  }
  return result + source.slice(from);
}
