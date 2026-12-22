import { canonicalPath } from './graph/paths.js';
import chokidar, { FSWatcher } from 'chokidar';
import { basename, relative, resolve } from 'path';
import { affectsGraph } from './parser/inputs.js';
import { isSkippedEntry } from './utils/files.js';

export interface WatcherCallbacks {
  onFileChanged: (filePath: string) => void | Promise<void>;
  onFileAdded: (filePath: string) => void | Promise<void>;
  onFileDeleted: (filePath: string) => void | Promise<void>;
}

/** Report changes to every file the parser reads, with project-relative paths. */
export function watchProject(projectRoot: string, callbacks: WatcherCallbacks): FSWatcher {
  console.error(`[Watcher] Creating watcher for: ${projectRoot}`);
  const root = resolve(projectRoot);

  const watcher = chokidar.watch(projectRoot, {
    // The folders the parser skips. chokidar 4 has no glob support: a pattern
    // such as '**/node_modules/**' would match nothing.
    ignored: (path: string) => relative(root, path).split(/[\\/]/).some(part => part !== '..' && isSkippedEntry(part)),
    ignoreInitial: true,  // Don't fire events for existing files
    persistent: true,
    followSymlinks: false,
    usePolling: true,  // Use polling for macOS reliability
    interval: 1000,    // Poll every second
    atomic: true,      // Handle atomic writes (VS Code, Sublime, etc.)
    awaitWriteFinish: {
      stabilityThreshold: 300,  // Wait 300ms after last change before firing
      pollInterval: 100,
    },
  });

  const forward = (event: string, callback: (filePath: string) => void | Promise<void>) =>
    (absolutePath: string) => {
      if (!affectsGraph(basename(absolutePath))) return;
      const relativePath = canonicalPath(absolutePath, projectRoot);
      console.error(`[Watcher] ${event} event: ${relativePath}`);
      void callback(relativePath);
    };
  watcher.on('change', forward('Change', callbacks.onFileChanged));
  watcher.on('add', forward('Add', callbacks.onFileAdded));
  watcher.on('unlink', forward('Unlink', callbacks.onFileDeleted));

  watcher.on('error', (error: unknown) => {
    console.error('[Watcher] Error:', error);
  });

  watcher.on('ready', () => {
    const folders = Object.values(watcher.getWatched());
    const fileCount = folders.reduce((count, names) => count + names.filter(affectsGraph).length, 0);
    console.error(`[Watcher] Ready — watching ${fileCount} files in ${folders.length} directories`);
  });

  return watcher;
}
