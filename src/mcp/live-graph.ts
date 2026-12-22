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
      const graph = buildGraph(await parseProject(projectRoot), projectRoot);
      if (!isCurrent()) return; // another project was connected meanwhile
      state.graph = graph;
      stamp = nextStamp;
      console.error(`Graph updated (${graph.order} nodes, ${graph.size} edges)`);
    } catch (error) {
      // Keep the last complete graph; the next change tries again.
      console.error(`Failed to update graph: ${error}`);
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
  if (loadedStamp !== undefined) watcher.on('ready', requestRefresh);
}
