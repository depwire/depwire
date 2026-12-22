import { runGit } from '../utils/git.js';
import { CommitInfo } from './types.js';

export async function getCommitLog(
  dir: string,
  limit?: number
): Promise<CommitInfo[]> {
  try {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new Error(`Invalid git log limit: ${limit}`);
    }
    const args = ['log', ...(limit ? ['-n', String(limit)] : []), '--pretty=format:%H%x00%aI%x00%s%x00%an'];
    const output = runGit(args, { cwd: dir });

    if (!output.trim()) {
      return [];
    }

    return output
      .trim()
      .split('\n')
      .map((line) => {
        const [hash, date, message, author] = line.split('\0');
        return { hash, date, message, author };
      });
  } catch (error) {
    throw new Error(`Failed to get git log: ${error}`);
  }
}

export function isGitRepo(dir: string): boolean {
  try {
    runGit(['rev-parse', '--git-dir'], { cwd: dir, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
