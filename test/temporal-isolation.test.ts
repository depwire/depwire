import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { startTemporalServer } = vi.hoisted(() => ({ startTemporalServer: vi.fn() }));
vi.mock('../src/viz/temporal-server.js', () => ({ startTemporalServer }));
import { runTemporalAnalysis } from '../src/temporal/index.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  startTemporalServer.mockClear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function write(repo: string, file: string, content: string): void {
  mkdirSync(join(repo, file, '..'), { recursive: true });
  writeFileSync(join(repo, file), content);
}

/** Two commits, an older stash, and staged, modified and untracked work. */
function makeRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'depwire-temporal-test-')));
  dirs.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'depwire test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  write(repo, '.gitignore', '.depwire/\n');
  write(repo, 'src/a.ts', 'export function a() { return 1; }\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'first');
  write(repo, 'src/b.ts', "import { a } from './a';\nexport function b() { return a(); }\n");
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'second');
  write(repo, 'src/a.ts', '// older work\n');
  git(repo, 'stash', 'push', '-q', '-m', 'older work');
  return repo;
}

function snapshot(repo: string) {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(repo, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || path.startsWith(join(repo, '.git') + (process.platform === 'win32' ? '\\' : '/')) || path.includes('.depwire')) continue;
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

const options = { commits: 10, strategy: 'even', port: 0 } as const;
const quiet = () => vi.spyOn(console, 'log').mockImplementation(() => {});

it('does not apply an older stash when only untracked files are present', async () => {
  quiet();
  const repo = makeRepo();
  write(repo, 'src/untracked.ts', 'export const untracked = 1;\n');
  const before = snapshot(repo);

  await runTemporalAnalysis(repo, options);

  expect(snapshot(repo)).toEqual(before);
  expect(before.stashes).toContain('older work');
  const [snapshots, projectDir] = startTemporalServer.mock.calls[0];
  expect(projectDir).toBe(repo);
  // Oldest first, and only committed files are counted.
  expect(snapshots.map((s: any) => [s.commitMessage, s.stats.totalFiles])).toEqual([['first', 1], ['second', 2]]);
  expect(readdirSync(join(repo, '.depwire', 'temporal'))).toHaveLength(2);
});

it('keeps staged and modified work and a detached HEAD', async () => {
  quiet();
  const repo = makeRepo();
  git(repo, 'checkout', '-q', '--detach', 'HEAD~1');
  write(repo, 'src/staged.ts', 'export const staged = 1;\n');
  git(repo, 'add', 'src/staged.ts');
  write(repo, 'src/a.ts', 'export function edited() {}\n');
  const before = snapshot(repo);

  await runTemporalAnalysis(repo, options);

  expect(snapshot(repo)).toEqual(before);
});

it('leaves the project untouched and cleans up when a commit cannot be checked out', async () => {
  quiet();
  const repo = makeRepo();
  write(repo, '.gitattributes', '*.ts filter=broken\n');
  write(repo, 'src/filtered.ts', 'export const filtered = 1;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'needs a filter');
  // Only checkout may fail: git status can run the clean filter on recently written files.
  git(repo, 'config', 'filter.broken.clean', 'cat');
  git(repo, 'config', 'filter.broken.smudge', 'exit 1');
  git(repo, 'config', 'filter.broken.required', 'true');
  const before = snapshot(repo);

  await expect(runTemporalAnalysis(repo, options)).rejects.toThrow('Failed to check out commit');

  expect(snapshot(repo)).toEqual(before);
  expect(startTemporalServer).not.toHaveBeenCalled();
});
