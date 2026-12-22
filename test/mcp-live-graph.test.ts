import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DirectedGraph } from 'graphology';
import { buildGraph } from '../src/graph/index.js';
import { handleToolCall } from '../src/mcp/tools.js';
import { createEmptyState, type DepwireState } from '../src/mcp/state.js';
import { parseProject } from '../src/parser/index.js';

// A file containing this marker fails to parse.
const UNPARSEABLE = '/* unparseable */';
vi.mock('../src/parser/detect.js', async importOriginal => {
  const original = await importOriginal<typeof import('../src/parser/detect.js')>();
  return {
    ...original,
    getParserForFile: (file: string, content?: string) => {
      if (content?.includes('/* unparseable */')) throw new Error('Aborted()');
      return original.getParserForFile(file, content);
    },
  };
});

const roots: string[] = [];
const states: DepwireState[] = [];
afterEach(async () => {
  for (const state of states.splice(0)) {
    await state.watcher?.close();
    await state.refresh;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

function makeProject(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'depwire-live-')));
  roots.push(root);
  write(root, 'tsconfig.json', '{}');
  write(root, 'src/b.ts', 'export function b() { return 1; }\n');
  write(root, 'src/a.ts', "import { b } from './b';\nexport function a() { return b(); }\n");
  write(root, 'src/alias.ts', "import { b } from '@/b';\nexport function alias() { return b(); }\n");
  write(root, 'n.py', 'def foo():\n    return 1\n');
  write(root, 'm.py', 'from n import foo\n\ndef bar():\n    return foo()\n');
  write(root, 'node_modules/dep/index.js', 'module.exports = 1;\n');
  return root;
}

async function call(state: DepwireState, name: string, args: Record<string, unknown> = {}): Promise<any> {
  return JSON.parse((await handleToolCall(name, args, state)).content[0].text);
}

async function connect(root: string, state = createEmptyState()): Promise<DepwireState> {
  if (!states.includes(state)) states.push(state);
  expect(await call(state, 'connect_repo', { source: root })).toMatchObject({ connected: true });
  return state;
}

/** The live graph must become exactly what a fresh parse of the folder gives. */
async function expectFresh(state: DepwireState, root: string): Promise<void> {
  // Edge keys are numbered per graph instance, so they always differ.
  const contents = (graph: DirectedGraph) => {
    const { attributes, nodes, edges } = graph.export();
    return { attributes, nodes, edges: edges.map(({ key: _key, ...edge }) => edge) };
  };
  const fresh = contents(buildGraph(await parseProject(root, { useCache: false }), root));
  await vi.waitFor(() => expect(contents(state.graph!)).toEqual(fresh), { timeout: 10_000, interval: 100 });
}

const ready = (state: DepwireState) => new Promise<void>(resolve => { state.watcher!.on('ready', () => resolve()); });

describe('the running MCP server follows file changes', { timeout: 30_000 }, () => {
  it('keeps links to edited files, in every language, and keeps every tool working', async () => {
    const root = makeProject();
    const state = createEmptyState();
    await connect(root, state);
    await ready(state);
    const loaded = state.graph;

    appendFileSync(join(root, 'src/b.ts'), '// comment\n');
    appendFileSync(join(root, 'src/a.ts'), '// comment\n');
    appendFileSync(join(root, 'n.py'), '# comment\n');
    await vi.waitFor(() => expect(state.graph).not.toBe(loaded), { timeout: 10_000, interval: 50 });
    await expectFresh(state, root);

    expect((await call(state, 'get_file_context', { filePath: 'src/b.ts' })).importedBy).toMatchObject([{ file: 'src/a.ts' }]);
    expect((await call(state, 'get_file_context', { filePath: 'n.py' })).importedBy).toMatchObject([{ file: 'm.py' }]);
    expect(await call(state, 'verify_change', { file_path: 'src/b.ts', new_content: 'export function other() {}\n' }))
      .toMatchObject({ safe: false, risk_level: 'high' });
    for (const [tool, args] of [['get_health_score'], ['get_architecture_summary'], ['find_dead_code'],
      ['security_scan'], ['list_files'], ['search_symbols', { query: 'foo' }]] as const) {
      expect(await call(state, tool, args), tool).not.toHaveProperty('error');
    }
  });

  it('follows added and deleted files and changed path settings', async () => {
    const root = makeProject();
    const state = createEmptyState();
    await connect(root, state);
    await ready(state);

    write(root, 'tsconfig.json', '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}');
    await expectFresh(state, root);
    expect(state.graph!.hasEdge('src/alias.ts::alias', 'src/b.ts::b')).toBe(true);

    write(root, 'src/c.ts', "import { a } from './a';\nexport function c() { return a(); }\n");
    rmSync(join(root, 'src/alias.ts'));
    await expectFresh(state, root);
    expect(state.graph!.hasNode('src/c.ts::c')).toBe(true);
    expect(state.graph!.hasNode('src/alias.ts::alias')).toBe(false);
  });

  it('picks up an edit made before the watcher was ready', async () => {
    const root = makeProject();
    const state = await connect(root);
    write(root, 'src/b.ts', 'export function b() { return 1; }\nexport function added() {}\n');
    await expectFresh(state, root);
    expect(state.graph!.hasNode('src/b.ts::added')).toBe(true);
  });

  it('makes a tool call wait for a refresh in progress', async () => {
    const root = makeProject();
    const state = await connect(root);
    let finish!: () => void;
    state.refresh = new Promise(resolve => { finish = resolve; });
    let answered = false;
    const answer = call(state, 'list_files').then(() => { answered = true; });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(answered).toBe(false);
    finish();
    await answer;
  });

  it('does not watch dependencies', async () => {
    const root = makeProject();
    const state = createEmptyState();
    await connect(root, state);
    await ready(state);
    expect(Object.keys(state.watcher!.getWatched()).join('\n')).not.toContain('node_modules');
  });

  it('keeps the loaded project up to date when connecting to another one fails', async () => {
    const root = makeProject();
    const empty = mkdtempSync(join(tmpdir(), 'depwire-live-empty-'));
    roots.push(empty);
    const state = await connect(root);
    expect(await call(state, 'connect_repo', { source: empty })).toHaveProperty('error');
    appendFileSync(join(root, 'src/b.ts'), 'export function added() {}\n');
    await expectFresh(state, root);
  });

  it('drops a refresh of the previous project after connecting to another one', async () => {
    const first = makeProject();
    const second = makeProject();
    write(second, 'src/only-second.ts', 'export const second = 2;\n');
    const state = createEmptyState();
    await connect(first, state);
    await ready(state);
    appendFileSync(join(first, 'src/b.ts'), '// comment\n');
    await vi.waitFor(() => expect(state.refresh).toBeTruthy(), { timeout: 10_000, interval: 5 });
    await connect(second, state);
    appendFileSync(join(second, 'src/b.ts'), 'export function added() {}\n');
    await expectFresh(state, second);
    expect(state.graph!.getAttribute('projectRoot')).toBe(second);
  });

  it('keeps the last complete graph, and says so, when a known file cannot be parsed again', async () => {
    const root = makeProject();
    const state = await connect(root);
    await ready(state);
    const before = state.graph;

    appendFileSync(join(root, 'src/b.ts'), UNPARSEABLE);
    await vi.waitFor(() => expect(state.refreshWarning).toBeTruthy(), { timeout: 10_000, interval: 50 });
    expect(state.graph).toBe(before);
    const { content } = await handleToolCall('get_file_context', { filePath: 'src/b.ts' }, state);
    expect(JSON.parse(content[0].text).importedBy).toMatchObject([{ file: 'src/a.ts' }]);
    expect(content[1].text).toMatch(/may be outdated.*src\/b\.ts.*connect_repo/s);

    write(root, 'src/b.ts', 'export function b() { return 2; }\n');
    await vi.waitFor(() => expect(state.refreshWarning).toBeNull(), { timeout: 10_000, interval: 50 });
    await expectFresh(state, root);
    expect((await handleToolCall('list_files', {}, state)).content).toHaveLength(1);
  });

  it('names a new file that cannot be parsed and still follows the other changes', async () => {
    const root = makeProject();
    const state = await connect(root);
    await ready(state);

    write(root, 'src/broken.ts', UNPARSEABLE);
    write(root, 'src/c.ts', 'export function c() {}\n');
    await expectFresh(state, root);
    expect(state.graph!.hasNode('src/c.ts::c')).toBe(true);
    const { content } = await handleToolCall('list_files', {}, state);
    expect(content[1].text).toMatch(/missing from this answer: src\/broken\.ts/);

    expect(await call(state, 'connect_repo', { source: root })).toMatchObject({ errorFiles: [{ path: 'src/broken.ts' }] });
    expect(state.refreshWarning).toBeNull();
  });
});
