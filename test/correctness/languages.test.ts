/**
 * Small programs whose real links are written down by hand, one per language.
 * known-gaps.json lists what Depwire still gets wrong. A new wrong answer fails
 * this test, and so does a corrected one until it is removed from that list.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildGraph } from '../../src/graph/index.js';
import { analyzeDeadCode } from '../../src/dead-code/index.js';
import { parseProject } from '../../src/parser/index.js';

const root = resolve(import.meta.dirname, 'samples');
const languages = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
const gaps: Record<string, { missingLinks: string[]; wrongLinks: string[]; wrongHighDeadCode: string[]; repeatedSymbols: string[] }> =
  JSON.parse(readFileSync(join(import.meta.dirname, 'known-gaps.json'), 'utf8'));

/** Links between functions that the samples share. `unused` is the only symbol nobody uses. */
const SHARED = ['main -> direct', 'main -> passed', 'main -> stored'];
const CLASSES = ['go -> run', 'main -> go'];
const APPLY = ['main -> apply'];
const TRUE_LINKS: Record<string, string[]> = {
  c: [...SHARED, ...APPLY],
  cpp: [...SHARED, ...APPLY, ...CLASSES],
  csharp: [...SHARED, ...APPLY, ...CLASSES],
  dart: [...SHARED, ...APPLY, ...CLASSES],
  go: [...SHARED, ...APPLY, ...CLASSES],
  java: [...SHARED, ...APPLY, ...CLASSES],
  javascript: [...SHARED, ...CLASSES, 'main -> bound', 'main -> imported', 'main -> original'],
  kotlin: [...SHARED, ...APPLY, ...CLASSES],
  mojo: [...SHARED, ...APPLY, ...CLASSES],
  php: [...SHARED, ...CLASSES],
  python: [...SHARED, ...CLASSES, 'main -> imported'],
  r: SHARED,
  ruby: [...SHARED, ...CLASSES],
  rust: [...SHARED, ...APPLY, ...CLASSES],
  swift: [...SHARED, ...CLASSES],
  typescript: [...SHARED, ...CLASSES, 'main -> bound', 'main -> imported', 'main -> original'],
};

/** Names differ only in style between languages: `Engine.Run`, `run`, `_direct`, and Swift's `start`. */
function plain(name: string): string {
  const lower = name.toLowerCase().replace(/^_(?=[a-z])/, '');
  return lower === 'start' ? 'main' : lower;
}

describe('answers on a sample of each language', () => {
  it('has a sample, true links and a list of gaps for each language', () => {
    expect(Object.keys(TRUE_LINKS).sort()).toEqual(languages);
    expect(Object.keys(gaps).sort()).toEqual(languages);
  });

  it.each(languages)('%s', async language => {
    const project = join(root, language);
    const files = await parseProject(project, { useCache: false });
    const graph = buildGraph(files, project);
    const functions = new Set(TRUE_LINKS[language].flatMap(link => link.split(' -> ')).concat('unused'));
    const found = new Set<string>();
    graph.forEachEdge((_edge, _attributes, source, target) => {
      const [from, to] = [source, target].map(node => plain(graph.getNodeAttribute(node, 'name')));
      if (functions.has(from) && functions.has(to)) found.add(`${from} -> ${to}`);
    });
    const dead = analyzeDeadCode(graph, project).symbols;
    const symbols = files.flatMap(file => file.symbols);
    const repeated = symbols.filter((symbol, index) => symbols.some((other, position) => position !== index
      && (other.id === symbol.id || (other.filePath === symbol.filePath && other.name === symbol.name && other.startLine === symbol.startLine))));
    expect(dead.map(symbol => plain(symbol.name))).toContain('unused');
    expect({
      missingLinks: TRUE_LINKS[language].filter(link => !found.has(link)).sort(),
      wrongLinks: [...found].filter(link => !TRUE_LINKS[language].includes(link)).sort(),
      wrongHighDeadCode: [...new Set(dead.filter(symbol => symbol.confidence === 'high').map(symbol => plain(symbol.name)))]
        .filter(name => name !== 'unused').sort(),
      // One declaration reported as two or more symbols.
      repeatedSymbols: [...new Set(repeated.map(symbol => plain(symbol.name)))].sort(),
    }).toEqual(gaps[language]);
  });
});
