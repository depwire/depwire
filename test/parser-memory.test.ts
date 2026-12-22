import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Parser, Tree } from 'web-tree-sitter';
import { getAllParsers, getParserForFile } from '../src/parser/detect.js';
import { getParser, initParser, withParserMemory } from '../src/parser/wasm-init.js';

beforeAll(() => initParser());

describe('parser memory', () => {
  it('survives more parsing in one process than its memory could hold at once', { timeout: 180_000 }, () => {
    // Without freeing, the 15th parse of this source aborts the parser for good.
    const source = `type T = typeof a<[${'[1, 1], '.repeat(110_000)}1]>;\nexport function last() {}\n`;
    for (let i = 0; i < 20; i++) {
      const parsed = getParserForFile('a.ts')!.parseFile('a.ts', source, '/project');
      expect(parsed.symbols.map(symbol => symbol.name)).toContain('last');
    }
  });

  it('frees every parser and tree, in every language and when a parse throws', () => {
    const parse = vi.spyOn(Parser.prototype, 'parse');
    const freeParser = vi.spyOn(Parser.prototype, 'delete');
    const freeTree = vi.spyOn(Tree.prototype, 'delete');
    try {
      for (const parser of getAllParsers()) {
        parser.parseFile(`a${parser.extensions[0]}`, 'x\n', '/project');
      }
      expect(freeParser.mock.calls.length).toBeGreaterThanOrEqual(13);
      expect(freeTree).toHaveBeenCalledTimes(parse.mock.calls.length);

      freeParser.mockClear();
      freeTree.mockClear();
      expect(() => withParserMemory(() => {
        const parser = getParser('typescript');
        parser.parse('a');
        parser.parse('b');
        throw new Error('parse failed');
      })).toThrow('parse failed');
      expect(freeParser).toHaveBeenCalledTimes(1);
      expect(freeTree).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
