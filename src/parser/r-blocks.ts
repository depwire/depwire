/** R source with comments and texts blanked out, line for line, so that marks inside them are not read as code. A quoted name that is assigned to stays. */
export function hideRTexts(source: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, ' ');
  return source.replace(/#[^\n]*|`[^`\n]*`|\b[rR]"(-*)(?:\[[\s\S]*?\]|\([\s\S]*?\)|\{[\s\S]*?\})\1"|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g, (text, _dashes, at: number) => {
    if (text[0] === '`') return text;
    if (text[0] === '#') return blank(text);
    const isName = !text.includes('\n') && /^[ \t]*(?:<-|=(?!=))/.test(source.slice(at + text.length, at + text.length + 40)) && /(?:^|[\n;{])[ \t]*$/.test(source.slice(Math.max(0, at - 200), at));
    return isName && text.length > 2 ? '`' + text.slice(1, -1).replace(/`/g, ' ') + '`' : '"' + blank(text.slice(1, -1)) + '"';
  });
}

const GOES_ON = /(?:[-+*/^=<>!&|~,?:%$@\\]|\b(?:else|repeat|in|function))$/;
const HEADS = /(?:\b(?:if|for|while|function)|\\)[ \t]*$/;

/** The line on which a function ends. `code` has no comments and texts left, and `from` is where its `function` stands. */
export function endOfRFunction(code: string, from: number): number {
  const opens: number[] = [];
  let last = from;
  let isHead = false;
  for (let at = from; at < code.length; at++) {
    const char = code[at];
    if (char === '\n') {
      if (opens.length || isHead || GOES_ON.test(code.slice(Math.max(from, last - 12), last + 1))) continue;
      if (/^\s*else\b/.test(code.slice(at, at + 400))) continue;
      break;
    }
    if (char === ' ' || char === '\t' || char === '\r') continue;
    if (char === ';' && !opens.length) break;
    if (char === '`') { const end = code.indexOf('`', at + 1); if (end > 0) at = end; }
    isHead = false;
    if (char === '(' || char === '[' || char === '{') opens.push(at);
    else if (char === ')' || char === ']' || char === '}') {
      const open = opens.pop();
      if (open === undefined) break;
      isHead = char === ')' && !opens.length && HEADS.test(code.slice(Math.max(0, open - 20), open));
    } else if (char === ',' && !opens.length) break;
    last = at;
  }
  return last;
}
