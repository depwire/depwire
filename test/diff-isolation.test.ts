import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeDiff } from '../src/core/diff.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function write(repo: string, file: string, content: string): void {
  mkdirSync(join(repo, file, '..'), { recursive: true });
  writeFileSync(join(repo, file), content);
}

/** Two commits: the second adds b() to src/a.ts and a new file src/c.ts. */
function makeRepo(commits: Record<string, string>[] = [{}, {}]): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'depwire-diff-test-')));
  dirs.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'depwire test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  write(repo, 'src/a.ts', 'export function a(): number { return 1; }\n');
  for (const [file, content] of Object.entries(commits[0])) write(repo, file, content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'first');
  write(repo, 'src/a.ts', 'export function a(): number { return 1; }\nexport function b(): number { return 2; }\n');
  write(repo, 'src/c.ts', "import { b } from './a';\nexport const c = b();\n");
  for (const [file, content] of Object.entries(commits[1])) write(repo, file, content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'second');
  return repo;
}

/** Everything the diff contract promises to leave alone, including file bytes. */
function snapshot(repo: string) {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(repo, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || path.startsWith(join(repo, '.git'))) continue;
    files[path] = readFileSync(path, 'utf-8');
  }
  return {
    files,
    head: git(repo, 'rev-parse', 'HEAD'),
    branch: git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'),
    status: git(repo, 'status', '--porcelain'),
    staged: git(repo, 'diff', '--cached'),
    stashes: git(repo, 'stash', 'list'),
    worktrees: git(repo, 'worktree', 'list'),
  };
}

const quick = { noSecurity: true, noHealth: true };

describe('structural diff leaves the project untouched', () => {
  it('does not apply an older stash when only untracked files are present', async () => {
    const repo = makeRepo();
    write(repo, 'src/a.ts', '// older work\n');
    git(repo, 'stash', 'push', '-q', '-m', 'older work');
    write(repo, 'notes.txt', 'untracked\n');
    const before = snapshot(repo);

    const result = await computeDiff('HEAD~1', 'HEAD', repo, quick);

    expect(snapshot(repo)).toEqual(before);
    expect(before.stashes).toContain('older work');
    expect(result.symbols.added.map(s => s.name)).toEqual(expect.arrayContaining(['b', 'c']));
    expect(result.files.added).toEqual(['src/c.ts']);
  });

  it('completes when tracked health history differs between the commits', async () => {
    const history = '.depwire/health-history.json';
    const repo = makeRepo([{ [history]: '[]\n' }, { [history]: '[ ]\n' }]);
    const before = snapshot(repo);

    const result = await computeDiff('HEAD~1', 'HEAD', repo, { noSecurity: true });

    expect(snapshot(repo)).toEqual(before);
    expect(result.health).toMatchObject({ before: expect.any(Number), after: expect.any(Number) });
  });

  it('keeps staged, modified and untracked work, and compares only committed code', async () => {
    const repo = makeRepo();
    write(repo, 'src/staged.ts', 'export const staged = 1;\n');
    git(repo, 'add', 'src/staged.ts');
    write(repo, 'src/a.ts', 'export function edited(): number { return 3; }\n');
    write(repo, 'src/untracked.ts', 'export const untracked = 1;\n');
    const before = snapshot(repo);

    const result = await computeDiff('HEAD~1', 'HEAD', repo, quick);

    expect(snapshot(repo)).toEqual(before);
    expect(result.files).toMatchObject({ added: ['src/c.ts'], removed: [], count_a: 1, count_b: 2 });
  });

  it('analyses only the subfolder it is given, with paths relative to it', async () => {
    const repo = makeRepo([{}, { 'packages/app/new.ts': 'export const created = 1;\n' }]);
    const before = snapshot(repo);

    // The folder does not exist in the first commit.
    const result = await computeDiff('HEAD~1', 'HEAD', join(repo, 'packages', 'app'), quick);

    expect(snapshot(repo)).toEqual(before);
    expect(result.files).toMatchObject({ added: ['new.ts'], count_a: 0, count_b: 1 });
  });

  it('cleans up and leaves the project untouched when a commit cannot be checked out', async () => {
    const repo = makeRepo();
    write(repo, '.gitattributes', '*.ts filter=broken\n');
    write(repo, 'src/filtered.ts', 'export const filtered = 1;\n'); // must be written by the checkout
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'needs a filter');
    // Only checkout may fail: git status can run the clean filter on recently written files.
    git(repo, 'config', 'filter.broken.clean', 'cat');
    git(repo, 'config', 'filter.broken.smudge', 'exit 1');
    git(repo, 'config', 'filter.broken.required', 'true');
    const before = snapshot(repo);

    await expect(computeDiff('HEAD~1', 'HEAD', repo, quick)).rejects.toMatchObject({ name: 'DiffError' });

    expect(snapshot(repo)).toEqual(before);
  });

  it('ignores git location variables inherited from a hook', async () => {
    const repo = makeRepo();
    const other = makeRepo();
    write(repo, 'src/staged.ts', 'export const staged = 1;\n');
    git(repo, 'add', '-A');
    const before = snapshot(repo);
    vi.stubEnv('GIT_DIR', join(other, '.git'));
    vi.stubEnv('GIT_INDEX_FILE', join(repo, '.git', 'index'));
    let commit: string;
    try {
      commit = (await computeDiff('HEAD', 'HEAD', repo, quick)).commit_a_resolved;
    } finally {
      vi.unstubAllEnvs();
    }
    expect(commit).toBe(before.head);
    expect(snapshot(repo)).toEqual(before);
  });
});

describe('SDK', () => {
  it('exports a working computeDiff and DiffError', async () => {
    const sdk = await import('../dist/sdk.js');
    const repo = makeRepo();
    const before = snapshot(repo);

    const result = await sdk.computeDiff('HEAD~1', 'HEAD', repo, { noSecurity: false, noHealth: false });

    expect(result.files.added).toEqual(['src/c.ts']);
    expect(result.health).not.toBeNull();
    expect(result.security).toEqual({ new_findings: [], fixed_findings: [] });
    await expect(sdk.computeDiff('no-such-ref', 'HEAD', repo)).rejects.toBeInstanceOf(sdk.DiffError);
    expect(snapshot(repo)).toEqual(before);
  });
});
