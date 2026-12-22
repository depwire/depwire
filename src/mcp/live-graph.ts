import { parseProject } from '../parser/index.js';
import { projectStamp } from '../parser/inputs.js';
import { buildGraph } from '../graph/index.js';
import { watchProject } from '../watcher.js';
import type { DepwireState } from './state.js';

/** One save or branch switch touches many files; collect them into one refresh. */
const SETTLE_MS = 100;

/**
 * Keep `state.graph` current while files change. Each change reads the project
 * again and swaps in a complete graph: links between files, and the totals the
 * tools check, cannot be patched one file at a time. The parse cache keeps this
 * to the files that changed.
 *
 * A refresh that cannot read a file the current graph contains keeps that graph
 * and sets `state.refreshWarning`, so callers know the answers may be outdated.
 *
 * @param loadedStamp projectStamp() taken just before the loaded graph was
 *   parsed. Edits made before the watcher was ready are then picked up as well.
 *   Omit it for a graph loaded from a saved file.
 */
export function watchGraph(state: DepwireState, projectRoot: string, loadedStamp?: string): void {
  let stamp = loadedStamp;
  let changed = false;

  const isCurrent = () => state.watcher === watcher && !watcher.closed;

  const refresh = async () => {
    await new Promise(resolve => setTimeout(resolve, SETTLE_MS));
    changed = false;
    if (!isCurrent()) return;
    try {
      const nextStamp = projectStamp(projectRoot);
      if (nextStamp === stamp) return;
      const parsed = await parseProject(projectRoot);
      if (!isCurrent()) return; // another project was connected meanwhile
      const failed = parsed.errorFiles.map(({ path }) => path);
      const known = new Set(state.graph?.mapNodes((_node, attrs) => attrs.filePath));
      if (failed.some(path => known.has(path))) {
        throw new Error(`${failed.length} files could not be parsed (${failed.slice(0, 3).join(', ')}${failed.length > 3 ? ', …' : ''})`);
      }
      const graph = buildGraph(parsed, projectRoot);
      state.graph = graph;
      state.refreshWarning = failed.length > 0
        ? `WARNING: these files could not be parsed and are missing from this answer: ${failed.join(', ')}`
        : null;
      stamp = nextStamp;
      console.error(`Graph updated (${graph.order} nodes, ${graph.size} edges)`);
    } catch (error) {
      // Keep the last complete graph; the next change tries again.
      if (!isCurrent()) return;
      console.error(`Failed to update graph: ${error}`);
      state.refreshWarning = 'WARNING: files changed, but the project could not be read again, so this answer '
        + `may be outdated. ${error}. Call connect_repo to try again, or restart the MCP server if that fails.`;
    }
  };

  const requestRefresh = () => {
    changed = true;
    if (state.refresh || !isCurrent()) return;
    const running = refresh().finally(() => {
      if (state.refresh === running) state.refresh = null;
      if (changed) requestRefresh();
    });
    state.refresh = running;
  };

  const watcher = watchProject(projectRoot, {
    onFileChanged: requestRefresh,
    onFileAdded: requestRefresh,
    onFileDeleted: requestRefresh,
  });
  state.watcher = watcher;
  state.refresh = null; // one for a previously connected project no longer matters
  state.refreshWarning = null;
  if (loadedStamp !== undefined) watcher.on('ready', requestRefresh);
}
