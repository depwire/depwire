import { isWithinRoot } from '../graph/paths.js';
import { writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import { CommitInfo, TemporalSnapshot } from './types.js';
import { ProjectGraph } from '../parser/types.js';
import { isCountableSymbol } from '../graph/counts.js';
import { compareCanonical } from '../graph/order.js';

export function saveSnapshot(
  snapshot: TemporalSnapshot,
  outputDir: string
): void {
  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }

  const filename = `${snapshot.commitHash.substring(0, 8)}.json`;
  const filepath = resolve(outputDir, filename);

  if (!isWithinRoot(filepath, resolve(outputDir))) {
    throw new Error(`Path traversal attempt blocked: ${filepath}`);
  }

  writeFileSync(filepath, JSON.stringify(snapshot, null, 2), 'utf-8');
}

export function loadSnapshot(
  commitHash: string,
  outputDir: string
): TemporalSnapshot | null {
  const shortHash = commitHash.substring(0, 8);
  const filepath = resolve(outputDir, `${shortHash}.json`);

  if (!isWithinRoot(filepath, resolve(outputDir)) || !existsSync(filepath)) {
    return null;
  }

  try {
    const content = readFileSync(filepath, 'utf-8');
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/** The saved snapshot of a commit, with the message and author git reports now:
 *  1.29.3 and earlier saved them wrongly when the message contained "|". */
export function loadCommitSnapshot(commit: CommitInfo, outputDir: string): TemporalSnapshot | null {
  const snapshot = loadSnapshot(commit.hash, outputDir);
  return snapshot && { ...snapshot, commitMessage: commit.message, commitAuthor: commit.author };
}

export function loadAllSnapshots(outputDir: string): TemporalSnapshot[] {
  if (!existsSync(outputDir)) {
    return [];
  }

  const files = readdirSync(outputDir).filter((f) => f.endsWith('.json'));
  const snapshots: TemporalSnapshot[] = [];

  for (const file of files) {
    try {
      const filepath = resolve(outputDir, file);
      if (!isWithinRoot(filepath, resolve(outputDir))) continue;
      const content = readFileSync(filepath, 'utf-8');
      snapshots.push(JSON.parse(content));
    } catch {
      continue;
    }
  }

  return snapshots.sort(
    (a, b) =>
      new Date(a.commitDate).getTime() - new Date(b.commitDate).getTime()
      || compareCanonical(a.commitHash, b.commitHash)
  );
}

export function createSnapshot(
  graph: ProjectGraph,
  commitHash: string,
  commitDate: string,
  commitMessage: string,
  commitAuthor: string
): TemporalSnapshot {
  const fileMap = new Map<
    string,
    { symbols: number; inbound: number; outbound: number }
  >();

  for (const node of graph.nodes) {
    if (!fileMap.has(node.filePath)) {
      fileMap.set(node.filePath, { symbols: 0, inbound: 0, outbound: 0 });
    }
    if (isCountableSymbol(node.kind)) {
      fileMap.get(node.filePath)!.symbols++;
    }
  }

  for (const edge of graph.edges) {
    const sourceNode = graph.nodes.find((n) => n.id === edge.source);
    const targetNode = graph.nodes.find((n) => n.id === edge.target);

    if (sourceNode && targetNode && sourceNode.filePath !== targetNode.filePath) {
      if (fileMap.has(sourceNode.filePath)) {
        fileMap.get(sourceNode.filePath)!.outbound++;
      }
      if (fileMap.has(targetNode.filePath)) {
        fileMap.get(targetNode.filePath)!.inbound++;
      }
    }
  }

  const files = Array.from(fileMap.entries()).map(([path, data]) => ({
    path,
    symbols: data.symbols,
    connections: data.inbound + data.outbound,
  }));

  const edgeMap = new Map<string, number>();

  for (const edge of graph.edges) {
    const sourceNode = graph.nodes.find((n) => n.id === edge.source);
    const targetNode = graph.nodes.find((n) => n.id === edge.target);

    if (sourceNode && targetNode && sourceNode.filePath !== targetNode.filePath) {
      const key =
        sourceNode.filePath < targetNode.filePath
          ? `${sourceNode.filePath}|${targetNode.filePath}`
          : `${targetNode.filePath}|${sourceNode.filePath}`;

      edgeMap.set(key, (edgeMap.get(key) || 0) + 1);
    }
  }

  const edges = Array.from(edgeMap.entries()).map(([key, weight]) => {
    const [source, target] = key.split('|');
    return { source, target, weight };
  });

  const languages: Record<string, number> = {};
  for (const file of graph.files) {
    const ext = file.split('.').pop() || 'unknown';
    const lang =
      ext === 'ts' || ext === 'tsx' || ext === 'mts' || ext === 'cts'
        ? 'typescript'
        : ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs'
          ? 'javascript'
          : ext === 'py'
            ? 'python'
            : ext === 'go'
              ? 'go'
              : 'other';

    languages[lang] = (languages[lang] || 0) + 1;
  }

  return {
    commitHash,
    commitDate,
    commitMessage,
    commitAuthor,
    stats: {
      totalFiles: graph.files.length,
      totalSymbols: graph.nodes.filter((node) => isCountableSymbol(node.kind)).length,
      totalEdges: edges.length,
      languages,
    },
    files,
    edges,
  };
}
