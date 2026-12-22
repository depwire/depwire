import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getCommitLog } from '../src/temporal/git.js';
import { saveSnapshot } from '../src/temporal/snapshots.js';

// These bugs only show in the built CLI, so like query-json.test.ts this uses the dist that CI builds first.
const cli = resolve(import.meta.dirname, '../dist/index.js');
const { version } = JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'));
const dirs: string[] = [];
const tempDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depwire-built-')));
  dirs.push(dir);
  return dir;
};
beforeAll(() => expect(existsSync(cli), 'run npm run build first').toBe(true));
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

describe('MCP server', () => {
  let project: string;
  let client: Client;
  const call = async (name: string, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse((result.content as { text: string }[])[0].text);
  };

  beforeAll(async () => {
    project = tempDir();
    const git = (date: string, ...args: string[]) => execFileSync('git',
      ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: project, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
    git('', 'init', '-q');
    writeFileSync(join(project, '.gitignore'), '.depwire/\n');
    // One file, then two, then five: the project grows most in March.
    const commits: [string, string[]][] = [['2026-01-10', ['a']], ['2026-02-10', ['b']], ['2026-03-10', ['c', 'd', 'e']]];
    for (const [day, names] of commits) {
      for (const name of names) writeFileSync(join(project, `${name}.ts`), `export const ${name} = 1;\n`);
      git(`${day}T12:00:00Z`, 'add', '-A');
      git(`${day}T12:00:00Z`, 'commit', '-qm', `add ${names}`);
    }
    client = new Client({ name: 'test', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], cwd: project, stderr: 'ignore' }));
    await call('connect_repo', { source: project });
  }, 60_000);
  afterAll(() => client?.close());

  it('update_project_docs writes the docs, with the running version', async () => {
    const all = await call('update_project_docs');
    expect(all).toMatchObject({ status: 'success', generated: ['ARCHITECTURE.md', 'CONVENTIONS.md', 'DEPENDENCIES.md', 'ONBOARDING.md'] });
    expect(JSON.parse(readFileSync(join(project, '.depwire/metadata.json'), 'utf8')).version).toBe(version);

    writeFileSync(join(project, '.depwire/ARCHITECTURE.md'), 'old');
    expect(await call('update_project_docs', { doc_type: 'architecture' })).toMatchObject({ status: 'success', generated: ['ARCHITECTURE.md'] });
    expect(readFileSync(join(project, '.depwire/ARCHITECTURE.md'), 'utf8')).toContain(version);
  });

  it('update_project_docs refuses a document it does not know', async () => {
    expect(await call('update_project_docs', { doc_type: 'nonsense' })).toMatchObject({ status: 'error', message: expect.stringContaining('nonsense') });
  });

  it('get_temporal_graph reads the history from old to new', async () => {
    const files = [5, 2, 1];
    for (const [i, commit] of (await getCommitLog(project)).entries()) {
      saveSnapshot({ commitHash: commit.hash, commitDate: commit.date, commitMessage: commit.message, commitAuthor: commit.author,
        stats: { totalFiles: files[i], totalSymbols: files[i], totalEdges: 0, languages: {} }, files: [], edges: [] }, join(project, '.depwire/temporal'));
    }
    const answer = await call('get_temporal_graph');
    expect(answer).toMatchObject({ trend: 'Growing', growth: { files: 4 }, biggest_growth_period: { files: 3, message: 'add c,d,e' } });
    expect(answer.snapshots.map((s: { files: number }) => s.files)).toEqual([1, 2, 5]);
    expect(Date.parse(answer.time_range.from)).toBeLessThan(Date.parse(answer.time_range.to));
  });
});

describe('a slow reader gets the whole output', () => {
  // More than the pipe and the buffer of the reader hold, 64 KB each, so the CLI has to wait.
  const count = 1000;
  let project: string;
  beforeAll(() => {
    project = tempDir();
    mkdirSync(join(project, 'src'));
    writeFileSync(join(project, 'src/target.ts'), 'export const shared = 1;\n');
    for (let i = 0; i < count; i++) {
      writeFileSync(join(project, `src/${'long_name_'.repeat(16)}${i}.ts`),
        `import { shared } from './target';\nexport const twin = shared;\nexport const run = () => eval(process.argv[${i}]);\n`);
    }
  });

  const read = async (args: string[]) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: project, stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = new Promise<number | null>(done => child.on('close', done));
    let text = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { text += chunk; }).pause();
    // Read on when the CLI has ended (it dropped the rest) or has long been waiting for us.
    await Promise.race([new Promise(done => child.on('exit', done)), sleep(8000)]);
    child.stdout.resume();
    return { code: await closed, text };
  };
  const whatif = ['whatif', '.', '--simulate', 'delete', '--target', 'src/target.ts'];

  it.concurrent.each([
    ['whatif --no-browser', [...whatif, '--no-browser'], 1],
    ['whatif --json', [...whatif, '--json'], 1],
    ['security --fail-on', ['security', '.', '--no-dependency-audit', '--format', 'json', '--fail-on', 'low'], 1],
    ['verify-change', ['verify-change', '.', '--file', 'src/target.ts', '--content', 'export const other = 1;', '--json', '--fail-on-warnings'], 2],
    ['query', ['query', '.', 'twin', '--json'], 3],
  ] as [string, string[], number][])('%s', async (_name, args, exitCode) => {
    const { code, text } = await read(args);
    expect(code).toBe(exitCode);
    expect(text.length).toBeGreaterThan(2 * 65_536);
    if (args.includes('--no-browser')) expect(text).toMatch(/Health: .* points\)\n$/);
    else JSON.parse(text);
  }, 60_000);
});
