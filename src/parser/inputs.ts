import { createHash } from 'crypto';
import { readFileSync, readdirSync, statSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';
import { canonicalPath } from '../graph/paths.js';
import { isSkippedEntry, isSourceFile } from '../utils/files.js';
import { resetResolverCaches, tsconfigChain } from './resolver.js';

/** Files whose content decides where imports resolve, wherever they are. */
const CONFIG_FILES = new Set([
  'tsconfig.json', 'package.json', 'pnpm-workspace.yaml', 'go.mod',
  'pom.xml', 'settings.gradle', 'settings.gradle.kts',
]);

/** Written by `depwire parse`; creating it must not invalidate the cache just saved. */
const OWN_OUTPUT = 'depwire-output.json';

/** Go resolution looks for go.mod in the project and up to four folders above it. */
const GO_MOD_PARENTS = 4;

/** Whether a change to this file can change the graph. */
export function affectsGraph(fileName: string): boolean {
  return isSourceFile(fileName) || CONFIG_FILES.has(fileName) || /^tsconfig.*\.json$/.test(fileName);
}

function readOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

function hashInputs(projectRoot: string, withSourceStats: boolean): string {
  const root = resolve(projectRoot);
  const hash = createHash('sha256');
  const add = (label: string, value: string | Buffer) => hash.update(`${label}\0${value.length}\0`).update(value);
  const configs = new Set<string>();

  const walk = (dir: string, relativeDir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      add('unreadable', `${relativeDir} ${(error as NodeJS.ErrnoException).code}`);
      return;
    }
    // Every file is listed, not only sources: imports can point at any of them.
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (isSkippedEntry(entry.name) || entry.name === OWN_OUTPUT) continue;
      const path = join(dir, entry.name);
      const relativePath = `${relativeDir}${entry.name}`;
      if (entry.isDirectory()) {
        add('dir', relativePath);
        walk(path, `${relativePath}/`);
        continue;
      }
      add('file', relativePath);
      if (CONFIG_FILES.has(entry.name)) configs.add(path);
      if (withSourceStats && isSourceFile(entry.name)) {
        try {
          const { size, mtimeMs, ctimeMs } = statSync(path);
          add('stat', `${size} ${mtimeMs} ${ctimeMs}`);
        } catch { /* deleted since it was listed; the next listing differs */ }
      }
    }
  };
  walk(root, '');

  let parent = root;
  for (let i = 0; i < GO_MOD_PARENTS; i++) {
    parent = dirname(parent);
    configs.add(join(parent, 'go.mod'));
  }
  resetResolverCaches(); // follow `extends` as it is on disk now
  for (const path of [...configs]) {
    if (path.endsWith('tsconfig.json')) for (const file of tsconfigChain(path)) configs.add(file);
  }
  for (const path of configs) {
    const content = readOrNull(path);
    if (content) add(canonicalPath(relative(root, path)), content);
  }
  return hash.digest('hex');
}

/**
 * Everything outside a file's own content that decides how it parses: which
 * files exist, and the path settings used to resolve imports. Folders the scan
 * skips are left out; nothing in them is ever part of the graph.
 */
export function fingerprintInputs(projectRoot: string): string {
  return hashInputs(projectRoot, false);
}

/** Changes whenever a source file or an input above changes. Reads no source content. */
export function projectStamp(projectRoot: string): string {
  return hashInputs(projectRoot, true);
}
