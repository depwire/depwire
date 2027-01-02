import type { Tree } from 'web-tree-sitter';
import { collectSyntaxIssues } from './syntax-errors.js';

/** A type written as `import('./x')` that was hidden from the grammar. */
export interface HiddenImport { specifier: string; line: number }

const TYPE_IMPORT = /typeof\s+(import\(\s*(['"`])([^'"`\n]*)\2\s*\))(?:\.[\w$]+)*[\s\w$,.<>|&[\]]*$/;

/**
 * Valid code that the grammar stops at: a single `&` in the text of a JSX element, and
 * `f<typeof import('./x')>()`. Something of the same length takes its place, so every position stays.
 * The change counts only where it leaves fewer errors.
 */
export function bridgeGrammarGaps(source: string, tree: Tree, parse: (text: string) => Tree): { tree: Tree; hidden: HiddenImport[] } {
  const hidden: HiddenImport[] = [];
  for (let round = 0; round < 5 && tree.rootNode.hasError; round++) {
    const issues = collectSyntaxIssues(tree.rootNode, '', source);
    let text = tree.rootNode.text.length === source.length ? tree.rootNode.text : source;
    const found: HiddenImport[] = [];
    for (const { index } of issues) {
      if (/^&\s/.test(text.slice(index, index + 2))) text = `${text.slice(0, index)} ${text.slice(index + 1)}`;
      else if (/^>+\s*\(/.test(text.slice(index, index + 20))) {
        const from = Math.max(0, index - 400);
        const match = TYPE_IMPORT.exec(text.slice(from, index));
        if (!match) continue;
        const at = from + match.index + match[0].indexOf(match[1]);
        text = text.slice(0, at) + '_'.repeat(match[1].length) + text.slice(at + match[1].length);
        found.push({ specifier: match[3], line: source.slice(0, at).split('\n').length });
      }
    }
    if (text === source) break;
    const next = parse(text);
    if (next.rootNode.hasError && collectSyntaxIssues(next.rootNode, '', text).length >= issues.length) break;
    tree = next;
    hidden.push(...found);
  }
  return { tree, hidden };
}
