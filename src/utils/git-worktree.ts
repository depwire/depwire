import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runGit } from './git.js';

/**
 * Git sets these for hooks. Inherited, they would point the commands below at
 * another repository, or at the user's index instead of the temporary one.
 */
const GIT_LOCATION_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'];

export function git(args: readonly string[], cwd: string): string {
  const env = { ...process.env };
  for (const name of GIT_LOCATION_VARS) delete env[name];
  return runGit(args, { cwd, env }).trim();
}

/** Remove the temporary worktree and the record git keeps of it. */
function removeWorktree(worktree: string, tempDir: string, projectRoot: string): void {
  const unregister = () => git(['worktree', 'remove', '--force', worktree], projectRoot);
  let registered = true;
  try {
    unregister();
    registered = false;
  } catch { /* e.g. it was never created, or a file is still open; retried below */ }
  try {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (registered && git(['worktree', 'list', '--porcelain'], projectRoot).includes(tempDir.replace(/\\/g, '/'))) {
      unregister();
    }
  } catch {
    console.error(`WARNING: Could not remove the temporary worktree at ${tempDir}. Your project was not changed.`);
  }
}

/**
 * Check out a commit and return the folder to analyse, the counterpart of
 * `projectRoot` in that commit. The previous checkout is replaced.
 */
export type CheckOut = (hash: string, toError: (detail: string) => Error) => string;

/**
 * Run `work` with commits checked out in a temporary worktree, never in
 * `projectRoot`: its branch, HEAD, index, files and stash list are not touched,
 * whether the work succeeds or fails. Hashes must be resolved commit hashes.
 */
export async function withTemporaryCheckouts(
  projectRoot: string,
  work: (checkOut: CheckOut) => Promise<void>
): Promise<void> {
  // Where projectRoot sits inside the repository ('' at the top level).
  const prefix = git(['rev-parse', '--show-prefix'], projectRoot);
  const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'depwire-worktree-')));
  const worktree = join(tempDir, 'tree');
  const analysisRoot = join(worktree, prefix);
  // Repository hooks (post-checkout) must not run for a temporary checkout.
  const noHooks = ['-c', `core.hooksPath=${join(tempDir, 'no-hooks')}`];
  let created = false;

  const checkOut: CheckOut = (hash, toError) => {
    try {
      if (created) {
        // --force: the previous analysis may have rewritten a tracked .depwire file.
        git([...noHooks, 'checkout', '--quiet', '--force', '--detach', hash, '--'], worktree);
      } else {
        git([...noHooks, 'worktree', 'add', '--quiet', '--detach', worktree, hash], projectRoot);
        created = true;
      }
    } catch (err) {
      throw toError(String((err as { stderr?: unknown }).stderr ?? err).trim());
    }
    mkdirSync(analysisRoot, { recursive: true }); // the folder may not exist in this commit
    return analysisRoot;
  };

  try {
    await work(checkOut);
  } finally {
    removeWorktree(worktree, tempDir, projectRoot);
  }
}
