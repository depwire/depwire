/**
 * diff — Core logic for structural comparison between two git commits.
 * Deterministic graph diff. No LLM.
 * Shared by CLI command (and potentially MCP tool in future).
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { DirectedGraph } from 'graphology';
import { isValidGitRevision, runGit } from '../utils/git.js';
import { parseProject } from '../parser/index.js';
import { buildGraph } from '../graph/index.js';
import { calculateHealthScore } from '../health/index.js';
import { scanSecurity } from '../security/scanner.js';
import { isCountableSymbol } from '../graph/counts.js';

export interface DiffOptions {
  path?: string;
  noSecurity?: boolean;
  noHealth?: boolean;
}

export interface DiffSymbol {
  id: string;
  name: string;
  kind: string;
  filePath: string;
  startLine: number;
  endLine: number;
}

export interface DiffEdge {
  source: string;
  target: string;
  kind: string;
  filePath: string;
  line: number;
}

export interface SecurityFindingDiff {
  severity: string;
  title: string;
  file: string;
  line: number;
  vulnerabilityClass: string;
}

export interface DiffResult {
  commit_a: string;
  commit_b: string;
  commit_a_resolved: string;
  commit_b_resolved: string;
  symbols: {
    added: DiffSymbol[];
    removed: DiffSymbol[];
    modified: DiffSymbol[];
  };
  edges: {
    added: DiffEdge[];
    removed: DiffEdge[];
  };
  files: {
    added: string[];
    removed: string[];
    count_a: number;
    count_b: number;
  };
  blast_radius: {
    files: string[];
    count: number;
  };
  health: {
    before: number;
    after: number;
    delta: number;
    grade_before: string;
    grade_after: string;
  } | null;
  security: {
    new_findings: SecurityFindingDiff[];
    fixed_findings: SecurityFindingDiff[];
  } | null;
}

export class DiffError extends Error {
  exitCode: number;
  constructor(message: string, exitCode: number) {
    super(message);
    this.name = 'DiffError';
    this.exitCode = exitCode;
  }
}

const COMMIT_HASH = /^[0-9a-f]{40,64}$/;

/**
 * Git sets these for hooks. Inherited, they would point the commands below at
 * another repository, or at the user's index instead of the temporary one.
 */
const GIT_LOCATION_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'];

function git(args: readonly string[], cwd: string): string {
  const env = { ...process.env };
  for (const name of GIT_LOCATION_VARS) delete env[name];
  return runGit(args, { cwd, env }).trim();
}

function isGitRepo(cwd: string): boolean {
  try {
    git(['rev-parse', '--git-dir'], cwd);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a user-supplied revision to a single full commit hash, or fail with exit 2. */
function resolveRef(ref: string, cwd: string): string {
  if (!isValidGitRevision(ref)) {
    throw new DiffError(`Invalid git ref: "${ref}"`, 2);
  }
  let resolved: string;
  try {
    resolved = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
  } catch {
    throw new DiffError(`Invalid git ref: "${ref}"`, 2);
  }
  if (!COMMIT_HASH.test(resolved)) {
    throw new DiffError(`Invalid git ref: "${ref}"`, 2);
  }
  return resolved;
}

function checkout(ref: string, args: readonly string[], cwd: string): void {
  try {
    git(args, cwd);
  } catch (err) {
    const detail = String((err as { stderr?: unknown }).stderr ?? err).trim();
    throw new DiffError(`Failed to check out "${ref}" in a temporary worktree: ${detail}`, 2);
  }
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

interface CommitAnalysis {
  files: string[];
  symbols: Map<string, DiffSymbol>;
  edges: Map<string, DiffEdge>;
  health: { overall: number; grade: string } | null;
  security: SecurityFindingDiff[];
}

/** Parse the commit checked out at `root` and collect everything the diff compares. */
async function analyzeCheckout(root: string, options: DiffOptions): Promise<CommitAnalysis> {
  const graph: DirectedGraph = buildGraph(await parseProject(root), root);

  const files = new Set<string>();
  const symbols = new Map<string, DiffSymbol>();
  graph.forEachNode((id, attrs) => {
    files.add(attrs.filePath);
    if (!isCountableSymbol(attrs.kind)) return;
    symbols.set(id, {
      id,
      name: attrs.name,
      kind: attrs.kind,
      filePath: attrs.filePath,
      startLine: attrs.startLine,
      endLine: attrs.endLine,
    });
  });

  const edges = new Map<string, DiffEdge>();
  graph.forEachEdge((_edge, attrs, source, target) => {
    edges.set(`${source}->${target}::${attrs.kind}`, {
      source,
      target,
      kind: attrs.kind,
      filePath: attrs.filePath || '',
      line: attrs.line || 0,
    });
  });

  let health: CommitAnalysis['health'] = null;
  if (!options.noHealth) {
    const report = calculateHealthScore(graph, root);
    // An empty commit or folder has no score (NaN), so there is nothing to compare.
    if (Number.isFinite(report.overall)) health = { overall: report.overall, grade: report.grade };
  }

  let security: SecurityFindingDiff[] = [];
  if (!options.noSecurity) {
    try {
      const scanResult = await scanSecurity(root, graph, { graphAware: true });
      security = scanResult.findings.map(f => ({
        severity: f.severity || 'low',
        title: f.title || f.description || '',
        file: f.file || '',
        line: f.line || 0,
        vulnerabilityClass: f.vulnerabilityClass || '',
      }));
    } catch { /* security scan may fail */ }
  }

  return { files: [...files], symbols, edges, health, security };
}

/**
 * Compare two commits. Both are checked out in a temporary worktree, never in
 * `projectRoot`: its branch, HEAD, index, files and stash list are not touched,
 * whether the comparison succeeds or fails.
 */
export async function computeDiff(
  commitA: string,
  commitB: string,
  projectRoot: string,
  options: DiffOptions = {}
): Promise<DiffResult> {
  // Step 1: Validate git state
  if (!isGitRepo(projectRoot)) {
    throw new DiffError('Not a git repository. Run this command inside a git project.', 2);
  }

  const resolvedA = resolveRef(commitA, projectRoot);
  const resolvedB = resolveRef(commitB, projectRoot);
  // Where projectRoot sits inside the repository ('' at the top level).
  const prefix = git(['rev-parse', '--show-prefix'], projectRoot);

  // Step 2: Analyse each commit in a temporary worktree
  const tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'depwire-diff-')));
  const worktree = join(tempDir, 'tree');
  const analysisRoot = join(worktree, prefix);
  // Repository hooks (post-checkout) must not run for a temporary checkout.
  const noHooks = ['-c', `core.hooksPath=${join(tempDir, 'no-hooks')}`];

  let a: CommitAnalysis;
  let b: CommitAnalysis;
  try {
    console.error(`Analyzing ${commitA} (${resolvedA.slice(0, 8)})...`);
    checkout(commitA, [...noHooks, 'worktree', 'add', '--quiet', '--detach', worktree, resolvedA], projectRoot);
    mkdirSync(analysisRoot, { recursive: true }); // the folder may not exist in this commit
    a = await analyzeCheckout(analysisRoot, options);

    console.error(`Analyzing ${commitB} (${resolvedB.slice(0, 8)})...`);
    // --force: the first analysis may have rewritten a tracked .depwire file.
    checkout(commitB, [...noHooks, 'checkout', '--quiet', '--force', '--detach', resolvedB, '--'], worktree);
    mkdirSync(analysisRoot, { recursive: true });
    b = await analyzeCheckout(analysisRoot, options);
  } finally {
    removeWorktree(worktree, tempDir, projectRoot);
  }

  const { files: filesA, symbols: symbolsA, edges: edgesA, health: healthA, security: securityA } = a;
  const { files: filesB, symbols: symbolsB, edges: edgesB, health: healthB, security: securityB } = b;

  // Step 3: Compute the diff
  const addedSymbols: DiffSymbol[] = [];
  const removedSymbols: DiffSymbol[] = [];
  const modifiedSymbols: DiffSymbol[] = [];

  for (const [id, sym] of symbolsB) {
    if (!symbolsA.has(id)) {
      addedSymbols.push(sym);
    } else {
      const oldSym = symbolsA.get(id)!;
      if (oldSym.kind !== sym.kind || oldSym.startLine !== sym.startLine || oldSym.endLine !== sym.endLine) {
        modifiedSymbols.push(sym);
      }
    }
  }

  for (const [id, sym] of symbolsA) {
    if (!symbolsB.has(id)) {
      removedSymbols.push(sym);
    }
  }

  const addedEdges: DiffEdge[] = [];
  const removedEdges: DiffEdge[] = [];

  for (const [key, edge] of edgesB) {
    if (!edgesA.has(key)) {
      addedEdges.push(edge);
    }
  }

  for (const [key, edge] of edgesA) {
    if (!edgesB.has(key)) {
      removedEdges.push(edge);
    }
  }

  // Files diff
  const fileSetA = new Set(filesA);
  const fileSetB = new Set(filesB);
  const addedFiles = filesB.filter(f => !fileSetA.has(f));
  const removedFiles = filesA.filter(f => !fileSetB.has(f));

  // Blast radius: all files containing changed symbols
  const blastFiles = new Set<string>();
  for (const sym of addedSymbols) blastFiles.add(sym.filePath);
  for (const sym of removedSymbols) blastFiles.add(sym.filePath);
  for (const sym of modifiedSymbols) blastFiles.add(sym.filePath);
  for (const edge of addedEdges) { if (edge.filePath) blastFiles.add(edge.filePath); }
  for (const edge of removedEdges) { if (edge.filePath) blastFiles.add(edge.filePath); }

  // Health diff
  let health: DiffResult['health'] = null;
  if (healthA && healthB) {
    health = {
      before: healthA.overall,
      after: healthB.overall,
      delta: healthB.overall - healthA.overall,
      grade_before: healthA.grade,
      grade_after: healthB.grade,
    };
  }

  // Security diff
  let security: DiffResult['security'] = null;
  if (!options.noSecurity) {
    const secAKeys = new Set(securityA.map(f => `${f.file}:${f.line}:${f.vulnerabilityClass}`));
    const secBKeys = new Set(securityB.map(f => `${f.file}:${f.line}:${f.vulnerabilityClass}`));

    const newFindings = securityB.filter(f => !secAKeys.has(`${f.file}:${f.line}:${f.vulnerabilityClass}`));
    const fixedFindings = securityA.filter(f => !secBKeys.has(`${f.file}:${f.line}:${f.vulnerabilityClass}`));

    security = { new_findings: newFindings, fixed_findings: fixedFindings };
  }

  return {
    commit_a: commitA,
    commit_b: commitB,
    commit_a_resolved: resolvedA,
    commit_b_resolved: resolvedB,
    symbols: { added: addedSymbols, removed: removedSymbols, modified: modifiedSymbols },
    edges: { added: addedEdges, removed: removedEdges },
    files: { added: addedFiles, removed: removedFiles, count_a: filesA.length, count_b: filesB.length },
    blast_radius: { files: Array.from(blastFiles), count: blastFiles.size },
    health,
    security,
  };
}
