/**
 * depwire-cli SDK — Public API Surface
 *
 * This is the ONLY file the cloud (Railway parser) should import from.
 * Never import from internal paths like depwire-cli/dist/graph/index.js.
 *
 * Rule: if the cloud needs something not exported here, add it here —
 * do not reach into internal paths.
 */

import { createRequire } from 'module';

/** Current SDK version — matches depwire-cli npm version */
export const DepwireSDKVersion: string = (
  createRequire(import.meta.url)('../package.json') as { version: string }
).version;

/** Parse a codebase directory and return raw parsed data */
export { parseProject } from './parser/index.js';
export type { ParseErrorFile, ParseProjectResult, SkippedFile } from './parser/index.js';

/**
 * Flattens the per-file `unresolvedImports` instrument across a parse
 * result. Reasons: 'alias-unresolved' | 'workspace-package' | 'external'
 * | 'relative-not-found' | 'chain-exceeded-depth' | 'other'.
 */
export { aggregateUnresolvedImports } from './parser/types.js';
export type { UnresolvedImport, UnresolvedImportReason } from './parser/types.js';

/**
 * Flattens the per-file `unresolvedCalls` instrument across a parse
 * result. Reasons: 'unresolvable-receiver' | 'receiver-not-local'.
 * Populated for calls whose target cannot be proven without guessing.
 */
export { aggregateUnresolvedCalls } from './parser/types.js';
export type { UnresolvedCall, UnresolvedCallReason } from './parser/types.js';

/** Flatten JavaScript and TypeScript export expressions rejected for lack of proof. */
export { aggregateUnresolvedExports } from './parser/types.js';
export type { UnresolvedExport } from './parser/types.js';

/** Type-position names dropped because no project symbol was provable. */
export { aggregateUnresolvedTypeRefs } from './parser/types.js';
export type { UnresolvedTypeRef, UnresolvedTypeRefReason } from './parser/types.js';

/** Parse cache controls — clear the on-disk cache / inspect cache stats */
export { clearCache, getCacheStats, RESOLUTION_VERSION } from './parser/cache.js';

/** Build a graphology DirectedGraph from parsed data */
export { buildGraph } from './graph/index.js';

/** Calculate 0-100 architecture health score from a graph */
export { calculateHealthScore } from './health/index.js';

/** Detect unused symbols with High/Medium/Low confidence */
export { analyzeDeadCode } from './dead-code/index.js';

/** Generate the architecture documents for a codebase */
export { generateDocs } from './docs/index.js';

/** Search for symbols by name across the graph (partial matching) */
export { searchSymbols } from './graph/queries.js';

/** Get impact analysis for a symbol — direct dependents, transitive dependents, affected files */
export { getImpact } from './graph/queries.js';

/** Get high-level architecture summary — file count, symbol count, most connected files */
export { getArchitectureSummary } from './graph/queries.js';

/** Shared reporting contract: structural file nodes are not symbols. */
export { countGraphSymbols, isCountableSymbol } from './graph/counts.js';

/** Serialized graph compatibility contract. v1 graphs require a source reparse. */
export {
  GRAPH_FORMAT_VERSION,
  UnsupportedGraphFormatError,
  assertSupportedGraphFormat,
} from './graph/serializer.js';

/** Simulation engine — simulate a move/delete/rename/split/merge before touching code */
export { SimulationEngine } from './simulation/engine.js';

/** Simulation types used by SimulationEngine */
export type {
  SimulationAction,
  SimulationResult,
  GraphDiff,
  HealthDelta,
  BrokenImport,
} from './simulation/engine.js';

// Note: handleToolCall and getToolsList are excluded — MCP tools are
// consumed via stdio protocol, not direct function calls, in the cloud.

/**
 * Scan a codebase for security vulnerabilities.
 * Deterministic checks + graph-aware severity elevation.
 * No API key required. Use in CI pipelines and custom tooling.
 *
 * @param projectRoot - Absolute path to project root
 * @param graph - Built graph from buildGraph()
 * @param options - Scan options (target file, classes, format)
 */
export { scanSecurity } from './security/scanner.js';
export type {
  SecurityFinding,
  SuppressedSecurityFinding,
  SecurityScanResult,
  SecurityScanOptions,
  Severity,
  VulnerabilityClass
} from './security/types.js';

/**
 * Compare the dependency graph between two git commits.
 * Commits are checked out in a temporary worktree; the project's branch, index,
 * files and stash list are never touched. Rejects with DiffError on bad refs.
 */
export { computeDiff, DiffError } from './core/diff.js';
export type { DiffOptions, DiffResult, DiffSymbol, DiffEdge, SecurityFindingDiff } from './core/diff.js';

/**
 * Detect cross-language edges (REST API calls, subprocess invocations)
 * between files written in different languages.
 * Called automatically during buildGraph — exposed here for custom pipelines.
 */
export { detectCrossLanguageEdges } from './cross-language/index.js';
export type { CrossLanguageEdge, CrossLanguageDetectionResult } from './cross-language/types.js';

export * from './graph/cyclic-groups.js';
