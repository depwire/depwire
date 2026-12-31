import { isWithinRoot } from '../graph/paths.js';
import { simpleGit } from 'simple-git';
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'fs';
import { join, basename, resolve, sep } from 'path';
import { tmpdir, homedir } from 'os';
import { parseProject } from '../parser/index.js';
import { buildGraph } from '../graph/index.js';
import { getArchitectureSummary, getCrossFileEdges } from '../graph/queries.js';
import type { DepwireState } from './state.js';
import { projectStamp } from '../parser/inputs.js';
import { watchGraph } from './live-graph.js';

function validateProjectPath(source: string): { valid: boolean; error?: string; missing?: boolean } {
  const resolved = resolve(source);
  let canonical: string | undefined;
  try {
    canonical = realpathSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return { valid: false, error: `Cannot validate project path: ${source}` };
    }
  }
  const within = (path: string, root: string) => path === root || path.startsWith(root + sep);
  // Only the OS-managed macOS temp tree is exempt from the /var block.
  // Compare canonical targets so a link out of that tree cannot inherit the exemption.
  let managedMacTemp = false;
  const tempRoot = resolve(tmpdir());
  if (canonical && process.platform === 'darwin'
    && /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T$/.test(tempRoot)) {
    try {
      const canonicalTemp = realpathSync(tempRoot);
      managedMacTemp = within(canonicalTemp, '/private/var/folders')
        && within(canonical, canonicalTemp);
    } catch { /* An unavailable temp directory grants no exception. */ }
  }
  
  // Block sensitive system directories
  const blockedPaths = [
    '/etc',
    '/var',
    '/usr',
    '/bin',
    '/sbin',
    '/boot',
    '/proc',
    '/sys',
    join(homedir(), '.ssh'),
    join(homedir(), '.gnupg'),
    join(homedir(), '.aws'),
    join(homedir(), '.config'),
    join(homedir(), '.env'),
  ];
  
  for (const blocked of blockedPaths) {
    let canonicalBlocked = blocked;
    try { canonicalBlocked = realpathSync(blocked); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { valid: false, error: `Cannot validate protected path: ${blocked}` };
      }
    }
    if (blocked === '/var' && managedMacTemp) continue;
    if (within(resolved, blocked) || (canonical && within(canonical, canonicalBlocked))) {
      return { valid: false, error: `Access denied: ${blocked} is a protected path` };
    }
  }
  
  if (!canonical) return { valid: false, missing: true, error: `Directory does not exist: ${source}` };
  return { valid: true };
}

export async function connectToRepo(
  source: string,
  subdirectory: string | undefined,
  state: DepwireState
): Promise<any> {
  let freshCloneDir: string | undefined;
  try {
    let projectRoot: string;
    let projectName: string;
    let remoteSync: { status: 'current' | 'stale'; analyzedRevision: string | null; pullError?: string } | undefined;

    // Detect if source is a GitHub URL or local path
    const isGitHub = source.startsWith('https://github.com/') || source.startsWith('git@github.com:');

    if (isGitHub) {
      // Extract repo name from URL
      // https://github.com/t3-oss/create-t3-app -> create-t3-app
      // git@github.com:t3-oss/create-t3-app.git -> create-t3-app
      const match = source.match(/[\/:]([^\/]+?)(?:\.git)?$/);
      if (!match) {
        return {
          error: "Invalid GitHub URL",
          message: "Could not parse repository name from URL",
        };
      }
      projectName = match[1];
      if (projectName === '.' || projectName === '..' || projectName.includes('\\')) {
        return { error: 'Invalid GitHub URL', message: 'Repository name must be a single path segment' };
      }

      // Create temp directory for cloned repos
      const reposDir = join(tmpdir(), 'depwire-repos');
      const cloneDir = join(reposDir, projectName);
      const tempRoot = resolve(tmpdir());
      const canonicalTempRoot = realpathSync(tempRoot);
      // macOS reports its managed temp directory through /var/folders, a symlink to
      // /private/var/folders. Trust only this OS temp location, not arbitrary /var paths.
      const managedMacTemp = process.platform === 'darwin'
        && /^\/var\/folders\/[^/]+\/[^/]+\/T$/.test(tempRoot)
        && isWithinRoot(canonicalTempRoot, '/private/var/folders');
      const tempValidation = validateProjectPath(tempRoot);
      if (!tempValidation.valid && !managedMacTemp) {
        return { error: 'Access denied', message: tempValidation.error };
      }
      mkdirSync(reposDir, { recursive: true });
      if (realpathSync(reposDir) !== join(canonicalTempRoot, 'depwire-repos')
        || (existsSync(cloneDir) && lstatSync(cloneDir).isSymbolicLink())) {
        return { error: 'Access denied', message: 'Clone directory must stay within the managed temp directory' };
      }

      console.error(`Connecting to GitHub repo: ${source}`);

      const git = simpleGit();
      let pullError: string | undefined;

      // Check if already cloned
      if (existsSync(cloneDir)) {
        console.error(`Repo already cloned at ${cloneDir}, pulling latest changes...`);
        try {
          await git.cwd(cloneDir).pull();
        } catch (error) {
          pullError = String(error);
          console.error(`Pull failed, using existing clone: ${pullError}`);
        }
      } else {
        console.error(`Cloning ${source} to ${cloneDir}...`);
        freshCloneDir = cloneDir;
        try {
          await git.clone(source, cloneDir, ['--depth', '1', '--no-recurse-submodules', '--single-branch']);
        } catch (error) {
          return {
            error: "Failed to clone repository",
            message: `Git clone failed: ${error}. Ensure git is installed and the URL is correct.`,
          };
        }
      }

      projectRoot = subdirectory ? join(cloneDir, subdirectory) : cloneDir;
      if (subdirectory) {
        const resolvedRoot = resolve(cloneDir);
        const resolvedProject = resolve(projectRoot);
        if (!isWithinRoot(resolvedProject, resolvedRoot)) {
          return { 
            error: 'Access denied', 
            message: 'Subdirectory must be within the project root' 
          };
        }
      }
      if (existsSync(projectRoot)
        && !isWithinRoot(realpathSync(projectRoot), realpathSync(cloneDir))) {
        return { error: 'Access denied', message: 'Subdirectory must be within the project root' };
      }
      const analyzedRevision = await git.cwd(cloneDir).revparse(['HEAD'])
        .then(revision => revision.trim()).catch(() => null);
      remoteSync = {
        status: pullError ? 'stale' : 'current',
        analyzedRevision,
        ...(pullError ? { pullError } : {}),
      };
      if (pullError) console.error(`WARNING: analysing cached revision ${analyzedRevision ?? 'unknown'} after pull failed: ${pullError}`);
    } else {
      // Local path - validate it's safe
      const resolvedSource = resolve(source);
      const validation = validateProjectPath(resolvedSource);
      if (!validation.valid) {
        return {
          error: validation.missing ? "Directory not found" : "Access denied",
          message: validation.error,
        };
      }
      
      if (!existsSync(resolvedSource)) {
        return {
          error: "Directory not found",
          message: `Directory does not exist: ${source}`,
        };
      }

      projectRoot = subdirectory ? join(resolvedSource, subdirectory) : resolvedSource;
      if (subdirectory) {
        const resolvedRoot = resolvedSource;
        const resolvedProject = resolve(projectRoot);
        if (!isWithinRoot(resolvedProject, resolvedRoot)) {
          return { 
            error: 'Access denied', 
            message: 'Subdirectory must be within the project root' 
          };
        }
      }
      projectName = basename(projectRoot);
    }
    
    // Validate final projectRoot path
    const validation = isGitHub ? { valid: true, missing: false, error: undefined } : validateProjectPath(projectRoot);
    if (!validation.valid) {
      return {
        error: validation.missing ? "Project root not found" : "Access denied",
        message: validation.error,
      };
    }

    // Verify project root exists
    if (!existsSync(projectRoot)) {
      return {
        error: "Project root not found",
        message: `Directory does not exist: ${projectRoot}`,
      };
    }

    console.error(`Parsing project at ${projectRoot}...`);

    // Parse the project
    const stamp = projectStamp(projectRoot);
    const parsedFiles = await parseProject(projectRoot);
    const failedFiles = parsedFiles.errorFiles.length;

    if (parsedFiles.length === 0) {
      return {
        error: "No source files found",
        message: failedFiles > 0
          ? `No files parsed in ${projectRoot}. ${failedFiles} files failed.`
          : `No supported source files (.ts, .tsx, .mts, .cts, .js, .jsx, .py, .go) found in ${projectRoot}`,
        ...(failedFiles > 0 ? { failedFiles, errorFiles: parsedFiles.errorFiles } : {}),
      };
    }

    // Build the graph
    const graph = buildGraph(parsedFiles, projectRoot);

    // Update state
    state.graph = graph;
    state.projectRoot = projectRoot;
    state.projectName = projectName;

    console.error(`Parsed ${parsedFiles.length} files`);
    if (failedFiles > 0) console.error(`${failedFiles} files failed`);

    // Replace the previous project's watcher only now, so a failed connection
    // leaves that project loaded and still kept up to date.
    const previousWatcher = state.watcher;
    console.error("Starting file watcher...");
    watchGraph(state, projectRoot, stamp);
    await previousWatcher?.close();

    // Get architecture summary
    const summary = getArchitectureSummary(graph);
    const crossFileEdgeCount = getCrossFileEdges(graph).length;
    const mostConnected = summary.mostConnectedFiles.slice(0, 3);
    
    // Count files by language
    const languageBreakdown: Record<string, number> = {};
    parsedFiles.forEach(file => {
      const ext = file.filePath.toLowerCase();
      let lang: string;
      if (ext.endsWith('.ts') || ext.endsWith('.tsx') || ext.endsWith('.mts') || ext.endsWith('.cts')) {
        lang = 'typescript';
      } else if (ext.endsWith('.py')) {
        lang = 'python';
      } else if (ext.endsWith('.js') || ext.endsWith('.jsx') || ext.endsWith('.mjs') || ext.endsWith('.cjs')) {
        lang = 'javascript';
      } else if (ext.endsWith('.go')) {
        lang = 'go';
      } else {
        lang = 'other';
      }
      languageBreakdown[lang] = (languageBreakdown[lang] || 0) + 1;
    });

    const result = {
      connected: true,
      projectRoot,
      projectName,
      ...(remoteSync ? { remoteSync } : {}),
      stats: {
        files: summary.fileCount,
        symbols: summary.symbolCount,
        edges: summary.edgeCount,
        crossFileEdges: crossFileEdgeCount,
        languages: languageBreakdown,
        ...(failedFiles > 0 ? { failedFiles } : {}),
      },
      mostConnectedFiles: mostConnected.map(f => ({
        path: f.filePath,
        connections: f.connections,
      })),
      ...(failedFiles > 0 ? { errorFiles: parsedFiles.errorFiles } : {}),
      summary: `${remoteSync?.status === 'stale' ? `WARNING: Pull failed; analysed cached revision ${remoteSync.analyzedRevision ?? 'unknown'}. ${remoteSync.pullError}\n` : ''}Connected to ${projectName}. Found ${summary.fileCount} files with ${summary.symbolCount} symbols and ${crossFileEdgeCount} cross-file edges.${failedFiles > 0 ? `\n${failedFiles} files failed.` : ''}`,
    };
    freshCloneDir = undefined;
    return result;
  } catch (error) {
    console.error("Error in connectToRepo:", error);
    return {
      error: "Connection failed",
      message: String(error),
    };
  } finally {
    if (freshCloneDir) {
      try { rmSync(freshCloneDir, { recursive: true, force: true }); }
      catch (error) { console.error(`Failed to clean up incomplete clone ${freshCloneDir}: ${error}`); }
    }
  }
}
