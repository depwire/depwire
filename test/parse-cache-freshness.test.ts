import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildGraph } from '../src/graph/index.js';
import { parseProject } from '../src/parser/index.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

const paths = (target: string) => JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': [`${target}/*`] } } });
const PADDING = `// ${'x'.repeat(80)}\n`.repeat(60); // well over 4096 bytes
const importing = (file: string) => `import { f } from './${file}';\nexport function g() { return f(); }\n`;

function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'depwire-fresh-'));
  roots.push(root);
  write(root, 'package.json', '{"name":"root","workspaces":["packages/*"]}');
  write(root, 'tsconfig.json', '{"extends":"./config/paths.json"}');
  write(root, 'config/paths.json', paths('../one'));
  write(root, 'one/u.ts', 'export function u() { return 1; }\n');
  write(root, 'two/u.ts', 'export function u() { return 2; }\n');
  write(root, 'src/alias.ts', "import { u } from '@lib/u';\nexport function alias() { return u(); }\n");
  write(root, 'src/x.ts', 'export function f() { return 1; }\n');
  write(root, 'src/y.ts', 'export function f() { return 2; }\n');
  write(root, 'src/small.ts', importing('x'));
  write(root, 'src/large.ts', PADDING + importing('x'));
  write(root, 'src/early.ts', "import { late } from './late';\nexport function early() { return late(); }\n");
  write(root, 'packages/a/package.json', '{"name":"pkg-a"}');
  write(root, 'packages/a/src/index.ts', 'export function a() { return 1; }\n');
  write(root, 'src/workspace.ts', "import { a } from 'pkg-a';\nexport function useA() { return a(); }\n");
  write(root, 'py/m.py', 'from helper import foo\n\ndef bar():\n    return foo()\n');
  return root;
}

async function edges(root: string, useCache: boolean): Promise<string[]> {
  const graph = buildGraph(await parseProject(root, { useCache }), root);
  return graph.mapEdges((_edge, attrs, source, target) => `${source} ${attrs.kind} ${target}`).sort();
}

/** [what changes, an edge that must be there afterwards or null, the change] */
const changes: [string, string | null, (root: string) => void][] = [
  ['a file that an unchanged import was waiting for', 'src/early.ts::early calls src/late.ts::late',
    root => write(root, 'src/late.ts', 'export function late() { return 1; }\n')],
  ['a Python module that an unchanged import was waiting for', 'py/m.py::bar calls helper.py::foo',
    root => write(root, 'helper.py', 'def foo():\n    return 1\n')],
  ['a deleted import target', null, root => rmSync(join(root, 'src/x.ts'))],
  ['path settings inherited through tsconfig extends', 'src/alias.ts::alias calls two/u.ts::u',
    root => write(root, 'config/paths.json', paths('../two'))],
  ['a renamed workspace package', null, root => write(root, 'packages/a/package.json', '{"name":"pkg-b"}')],
  ['a same-size edit after the first 4 KB', 'src/large.ts::g calls src/y.ts::f',
    root => write(root, 'src/large.ts', PADDING + importing('y'))],
  ['a same-size edit that keeps the modification time', 'src/small.ts::g calls src/y.ts::f', root => {
    const { atime, mtime } = statSync(join(root, 'src/small.ts'));
    write(root, 'src/small.ts', importing('y'));
    utimesSync(join(root, 'src/small.ts'), atime, mtime);
  }],
];

describe('a repeated parse in one process matches a first parse', () => {
  it.each(changes)('after %s', async (_name, expected, change) => {
    const root = makeProject();
    const before = await edges(root, false);
    change(root);
    const after = await edges(root, false);
    expect(after).not.toEqual(before);
    if (expected) expect(after).toContain(expected);
  });
});

// better-sqlite3 12.x has no Node 20 prebuilds; see cache-version.test.ts.
describe.skipIf(parseInt(process.version.slice(1), 10) < 22)('a parse that uses the saved cache matches one that does not', () => {
  it.each(changes)('after %s', async (_name, _expected, change) => {
    const root = makeProject();
    await edges(root, true);
    change(root);
    expect(await edges(root, true)).toEqual(await edges(root, false));
  });

  it('still reuses every other file after an ordinary edit', async () => {
    const root = makeProject();
    await edges(root, true);
    write(root, 'src/y.ts', 'export function f() { return 3; }\n// edited\n');
    write(root, 'depwire-output.json', '{}'); // what `depwire parse` leaves behind
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await edges(root, true);
    expect(log.mock.calls.flat().join('\n')).toMatch(/Cache: [1-9]\d* hits, 1 files re-parsed/);
  });
});

it('a second read with the memory of the first gives the same answer, also for a name that is built from itself', async () => {
  const root = makeProject();
  write(root, 'src/again.py', "def g(rel, s):\n    a = rel in {'x'} or (rel.startswith('y') and s in {'z'})\n    a = a or rel in {'w'}\n    return a\n");
  const memory = new Map();
  const first = await parseProject(root, { useCache: false, memory });
  expect(first.errorFiles).toEqual([]);
  expect([...memory.keys()].sort()).toEqual(first.map(file => file.filePath).sort());
  const second = await parseProject(root, { useCache: false, memory });
  expect(JSON.stringify(second)).toBe(JSON.stringify(first));
});
