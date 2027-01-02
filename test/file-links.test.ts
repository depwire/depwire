import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DirectedGraph } from 'graphology';
import { analyzeCyclicGroups } from '../src/graph/cyclic-groups.js';
import { analyzeDeadCode } from '../src/dead-code/index.js';
import { buildGraph } from '../src/graph/index.js';
import { calculateHealthScore } from '../src/health/index.js';
import { calculateCouplingScore, scoreCoupling } from '../src/health/metrics.js';
import { parseProject } from '../src/parser/index.js';

/** Nodes are `file::name` with a kind, links are [from, to, kind, line]. */
function graphOf(nodes: Record<string, string>, links: Array<[string, string, string, number?]> = []): DirectedGraph {
  const graph = new DirectedGraph();
  for (const [id, kind] of Object.entries(nodes)) {
    const [filePath, name] = id.split('::');
    graph.addNode(id, { filePath, name, kind, startLine: 1, endLine: 1, exported: true });
  }
  for (const [from, to, kind, line] of links) graph.addEdge(from, to, { kind, line: line ?? 1, filePath: from.split('::')[0] });
  return graph;
}
const pairs = (graph: DirectedGraph) => calculateCouplingScore(graph).metrics.linkedPairs;
const cyclicFiles = (graph: DirectedGraph) => {
  const result = analyzeCyclicGroups(graph);
  if (result.status !== 'analyzed') throw new Error(result.reason);
  return result.cyclicFileCount;
};

describe('coupling counts linked files', () => {
  it('has the approved score', () => {
    expect([0, 2, 4, 6, 10, 20, 50].map(scoreCoupling)).toEqual([100, 90, 80, 70, 50, 0, 0]);
  });

  it('counts a pair of files once, whatever the number and direction of its links', () => {
    const nodes = { 'a.ts::a': 'function', 'a.ts::b': 'function', 'b.ts::c': 'function', 'b.ts::d': 'class', 'c.ts::e': 'function' };
    const one = calculateCouplingScore(graphOf(nodes, [['a.ts::a', 'b.ts::c', 'calls']]));
    const many = calculateCouplingScore(graphOf(nodes, [
      ['a.ts::a', 'b.ts::c', 'calls'], ['a.ts::b', 'b.ts::d', 'references'], ['b.ts::c', 'a.ts::b', 'calls'],
    ]));
    expect(many).toEqual(one);
    expect(one.metrics).toEqual({ avgLinkedFiles: 0.67, maxLinkedFiles: 1, linkedPairs: 1, files: 3 });
    expect(one.score).toBe(97);
  });

  it('leaves out test files and links for types alone', () => {
    const graph = graphOf({ 'a.ts::a': 'function', 'b.ts::T': 'interface', 'a.test.ts::t': 'function' }, [
      ['a.ts::a', 'b.ts::T', 'references-type'], ['a.test.ts::t', 'a.ts::a', 'calls'],
    ]);
    expect(calculateCouplingScore(graph).metrics).toEqual({ avgLinkedFiles: 0, maxLinkedFiles: 0, linkedPairs: 0, files: 2 });
  });

  it('gives 100 for a project without files', () => {
    expect(calculateCouplingScore(new DirectedGraph()).score).toBe(100);
  });
});

describe('a file needs another file', () => {
  it('not when it only reaches a method there', () => {
    const nodes = { 'a.ts::a': 'function', 'b.ts::B': 'class', 'b.ts::B.run': 'method' };
    expect(pairs(graphOf(nodes, [['a.ts::a', 'b.ts::B.run', 'calls']]))).toBe(0);
    expect(pairs(graphOf(nodes, [['a.ts::a', 'b.ts::B.run', 'calls'], ['a.ts::a', 'b.ts::B', 'references']]))).toBe(1);
  });

  it('not when the import names a Go package of several files', () => {
    const nodes = { 'main.go::main': 'function', 'p/a.go::__file__': 'file', 'p/b.go::__file__': 'file', 'p/a.go::Run': 'function' };
    const imports: Array<[string, string, string, number]> = [
      ['main.go::main', 'p/a.go::__file__', 'imports', 3], ['main.go::main', 'p/b.go::__file__', 'imports', 3],
    ];
    expect(pairs(graphOf(nodes, imports))).toBe(0);
    expect(pairs(graphOf(nodes, [...imports, ['main.go::main', 'p/a.go::Run', 'calls', 5]]))).toBe(1);
    // A package of one file is that file.
    expect(pairs(graphOf(nodes, imports.slice(0, 1)))).toBe(1);
  });

  it('not when the name is a module that several files open', () => {
    const nodes = { 'a.rb::M': 'module', 'b.rb::M': 'module', 'c.rb::C': 'class' };
    const both = graphOf(nodes, [['c.rb::C', 'a.rb::M', 'references', 2], ['c.rb::C', 'b.rb::M', 'references', 2]]);
    expect(pairs(both)).toBe(0);
    expect(pairs(graphOf(nodes, [['c.rb::C', 'a.rb::M', 'references', 2]]))).toBe(1);
  });

  it('when it calls a method of a module that several files open', () => {
    const nodes = {
      'app.rb::App': 'module', 'app.rb::App.log': 'method', 'log.rb::App': 'module', 'log.rb::App.Logger': 'class',
      'log.rb::App.Logger.warn': 'method', 'c.rb::C': 'class',
    };
    const names: Array<[string, string, string, number]> = [
      ['c.rb::C', 'app.rb::App', 'references', 2], ['c.rb::C', 'log.rb::App', 'references', 2],
    ];
    // `App.log.warn`: the file of `log` is needed. The one of `warn` is only reached.
    const linked = (links: Array<[string, string, string, number]>) => {
      const graph = graphOf(nodes, links);
      graph.setNodeAttribute('app.rb::App.log', 'scope', 'App');
      graph.setNodeAttribute('log.rb::App.Logger.warn', 'scope', 'App.Logger');
      return pairs(graph);
    };
    expect(linked([...names, ['c.rb::C', 'app.rb::App.log', 'calls', 7], ['c.rb::C', 'log.rb::App.Logger.warn', 'calls', 7]])).toBe(1);
    expect(linked([['c.rb::C', 'app.rb::App.log', 'calls', 7]])).toBe(0);
  });

  it('in the direction of the decorated code', () => {
    // `decorates` leads from the decorator to what it decorates.
    const graph = graphOf({ 'd.py::cached': 'function', 'a.py::load': 'function' }, [
      ['d.py::cached', 'a.py::load', 'decorates'],
    ]);
    expect(pairs(graph)).toBe(1);
    expect(cyclicFiles(graph)).toBe(0);
    graph.addEdge('a.py::load', 'd.py::cached', { kind: 'calls', line: 2, filePath: 'a.py' });
    expect(cyclicFiles(graph)).toBe(0);
  });

  it('gives cycles the same answer', () => {
    const nodes = { 'a.rb::M': 'module', 'a.rb::A': 'class', 'b.rb::M': 'module', 'b.rb::B': 'class' };
    const shared: Array<[string, string, string, number]> = [
      ['a.rb::A', 'b.rb::M', 'references', 2], ['a.rb::A', 'a.rb::M', 'references', 2], ['b.rb::B', 'a.rb::A', 'references', 3],
    ];
    expect(cyclicFiles(graphOf(nodes, shared))).toBe(0);
    expect(cyclicFiles(graphOf(nodes, [...shared, ['a.rb::A', 'b.rb::B', 'references', 4]]))).toBe(2);
  });
});

describe('Ruby', () => {
  it('finds a cycle through the own method of a module that several files open', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dw-rb-'));
    try {
      writeFileSync(join(root, 'app.rb'), "require_relative 'store'\nmodule App\n  def self.log(t)\n    puts t\n  end\nend\n");
      writeFileSync(join(root, 'store.rb'), "module App\n  class Store\n    def save\n      App.log('x')\n    end\n  end\nend\n");
      expect(cyclicFiles(buildGraph(await parseProject(root, { useCache: false }), root))).toBe(2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('the dead-code number of the health score', () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'dw-dead-'));
    const files: Record<string, string> = {
      'package.json': '{"name":"p"}',
      'src/used.ts': 'export interface Shape { a: string }\nexport class Box { a = "" }\nexport function run(b: Box) { return b.a; }\n',
      'src/main.ts': 'import { run } from "./used";\nimport type { Box } from "./used";\nexport function start(b: Box) { return run(b); }\nstart({ a: "" });\nfunction forgotten() {}\n',
      'src/spare.ts': 'export function spare() { return 1; }\n',
      'test/spare.test.ts': 'function helper() {}\n',
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('is that of find_dead_code, and a class used only as a type is used', async () => {
    const graph = buildGraph(await parseProject(root, { useCache: false }), root);
    const dead = analyzeDeadCode(graph, root, { json: true });
    const health = calculateHealthScore(graph, root, { persistHistory: false }) as any;
    const orphans = health.dimensions.find((d: any) => d.name === 'Orphans & Dead Code');
    expect(dead.symbols.map(s => s.name).sort()).toEqual(['forgotten', 'spare']);
    expect(orphans.metrics.deadSymbols).toBe(2);
    expect(orphans.metrics.deadCodePercentage).toBe(parseFloat(dead.deadPercentage.toFixed(1)));
  });
});
