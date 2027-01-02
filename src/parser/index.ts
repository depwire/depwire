import { isWithinRoot, canonicalPath } from '../graph/paths.js';
import { canonicalParsedFile } from '../graph/path-boundary.js';
/**
 * SECURITY: Parsing is READ-ONLY with respect to your source code.
 * Depwire never modifies or deletes any of your source files.
 * The only writes are: os.tmpdir() for cloned repos, and a local, git-ignored
 * parse cache at {projectRoot}/.depwire/cache.db used to skip re-parsing
 * unchanged files. The cache contains only derived data and is safe to delete;
 * disable it with parseProject(root, { useCache: false }).
 */

import { readFileSync, statSync } from 'fs';
import { readFile } from 'fs/promises';
import { join, resolve, extname } from 'path';
import { scanDirectory } from '../utils/files.js';
import { getParserForFile } from './detect.js';
import { ParsedFile, SymbolNode, SymbolEdge } from './types.js';
import { openCache, getCachedFiles, hashContent, updateCache } from './cache.js';
import { fingerprintInputs } from './inputs.js';
import { resetResolverCaches } from './resolver.js';
import { minimatch } from 'minimatch';
import { initParser } from './wasm-init.js';
import { discoverJvmModuleRoots } from './jvm-modules.js';
import { finalizeTypeReferences, resolveReExportChains } from './reexport-chains.js';
import { resolveSuperCalls } from './super-calls.js';
import { resolveNamespaceCalls } from './namespace-calls.js';
import { resolveUsage } from './usage-resolver.js';
import { collectTokenFacts } from './token-collector.js';
import { tokenLanguageOf } from './token-languages.js';
import { resolveTokens } from './token-resolver.js';
import { rememberLookups } from './file-lookup.js';
import { validateParsedEdgeTargets } from './edge-validation.js';
import { finalizeReExportLoads } from './reexport-emit.js';
import { assertSupportedGraphFormat, GRAPH_FORMAT_VERSION } from '../graph/serializer.js';
import {
  setModuleSourceRoots as setJavaModuleRoots,
  resetModuleSourceRoots as resetJavaModuleRoots,
} from './java.js';
import {
  setModuleSourceRoots as setKotlinModuleRoots,
  resetModuleSourceRoots as resetKotlinModuleRoots,
} from './kotlin.js';

const MAX_FILE_SIZE = 1_000_000; // 1MB — files larger than this are likely generated

export interface ParseErrorFile {
  path: string;
  reason: string;
}

/** Addendum 7/D1: why a scanned file was skipped, so verify-change can explain
 * a null coverage_gaps. Reasons use stable prefixes: 'File too large',
 * 'Outside project root', 'Excluded by', 'No parser'. */
export interface SkippedFile {
  file: string;
  reason: string;
}

/** ParsedFile[] with additive failure metadata; remains array-compatible. */
export type ParseProjectResult = ParsedFile[] & { errorFiles: ParseErrorFile[]; skippedFiles: SkippedFile[] };

function withErrorFiles(files: ParsedFile[], errorFiles: ParseErrorFile[], skippedFiles: SkippedFile[]): ParseProjectResult {
  return Object.assign(files, { errorFiles, skippedFiles });
}

function shouldParseFile(fullPath: string): boolean {
  const stats = statSync(fullPath);
  if (stats.size > MAX_FILE_SIZE) {
    console.error(`[Parser] Skipping ${fullPath} — file too large (${(stats.size / 1024).toFixed(0)}KB)`);
    return false;
  }
  return true;
}

/** Code nested thousands of levels deep can be too much for JSON. Such a file is then read again. */
function asText(parsed: ParsedFile): string | null {
  try { return JSON.stringify(parsed); } catch { return null; }
}

/** What was read from each file, kept for a second read of almost the same project. */
export type ParseMemory = Map<string, { hash: string; data: string }>;

export async function parseProject(
  projectRoot: string,
  options?: { exclude?: string[]; verbose?: boolean; useCache?: boolean; memory?: ParseMemory }
): Promise<ParseProjectResult> {
  return rememberLookups(() => readProject(projectRoot, options));
}

async function readProject(
  projectRoot: string,
  options?: { exclude?: string[]; verbose?: boolean; useCache?: boolean; memory?: ParseMemory }
): Promise<ParseProjectResult> {
  projectRoot = resolve(projectRoot);
  options = { ...options, exclude: options?.exclude?.map(pattern => canonicalPath(pattern)) };
  const files = scanDirectory(projectRoot);
  const errorFiles: ParseErrorFile[] = [];
  const skippedFiles: SkippedFile[] = [];

  // Initialize WASM parsers (no-op if already initialized)
  try {
    await initParser();
  } catch (err) {
    const reason = `Grammar initialization failed: ${err instanceof Error ? err.message : String(err)}`;
    for (const file of files) errorFiles.push({ path: file, reason });
    console.error(`[Parser] ${reason}`);
    console.error(`  Errors: ${errorFiles.length} files`);
    return withErrorFiles([], errorFiles, skippedFiles);
  }

  // ─── JVM multi-module pre-pass ─────────────────────────────
  // Reset module roots from any previous parseProject() call in this process
  // (ensures isolation when MCP server switches repos, or in test suites).
  resetResolverCaches();
  resetJavaModuleRoots();
  resetKotlinModuleRoots();

  // Discover Maven/Gradle module source roots before parsing files.
  // This allows cross-module Java/Kotlin imports to resolve correctly.
  const jvmModules = discoverJvmModuleRoots(projectRoot);
  for (const error of jvmModules.errors) {
    console.error(`[Parser] ${error.reason}`);
  }
  if (jvmModules.roots.length > 0) {
    setJavaModuleRoots(jvmModules.roots, jvmModules.verifiedRootSet);
    setKotlinModuleRoots(jvmModules.roots, jvmModules.verifiedRootSet);
    if (options?.verbose) {
      console.error(`[Parser] Discovered ${jvmModules.roots.length} JVM module source roots`);
    }
  }
  // ───────────────────────────────────────────────────────────
  
  const parsedFiles: ParsedFile[] = [];
  let skippedFilesCount = 0;

  // ─── Parse cache (opt-in, on by default) ───────────────────
  // Restore unchanged files from {projectRoot}/.depwire/cache.db so only
  // new/modified files are re-parsed. Any cache failure falls back to a
  // full cold parse, so this can never break parsing.
  const useCache = options?.useCache !== false;
  let cacheDb: ReturnType<typeof openCache> | null = null;
  let cachedMap = new Map<string, ParsedFile>();
  const newlyParsed: ParsedFile[] = [];
  const newHashes = new Map<string, string>();
  let inputs = '';
  if (useCache) {
    try {
      cacheDb = openCache(projectRoot);
    } catch (err) {
      console.error(`[Parser] Cache disabled (open failed): ${err instanceof Error ? err.message : err}`);
      cacheDb = null;
    }
    if (cacheDb) {
      inputs = fingerprintInputs(projectRoot);
      cachedMap = getCachedFiles(cacheDb, projectRoot, files, inputs);
    } else {
      // better-sqlite3 unavailable (e.g. Windows without build tools) — the
      // full parse below still produces correct results.
      console.error('[Parser] Cache unavailable — full parse mode');
    }
  }
  // ───────────────────────────────────────────────────────────
  const memory = options?.memory;
  if (memory) inputs ||= fingerprintInputs(projectRoot);

  for (const file of files) {
    try {
      const fullPath = join(projectRoot, file);
      
      // Path containment check
      if (!isWithinRoot(resolve(fullPath), resolve(projectRoot))) {
        skippedFiles.push({ file, reason: 'Outside project root' });
        skippedFilesCount++;
        continue;
      }

      // Check if file should be excluded
      if (options?.exclude) {
        const matchedPattern = options.exclude.find((pattern: string) =>
          minimatch(file, pattern, { matchBase: true })
        );
        if (matchedPattern !== undefined) {
          if (options.verbose) {
            console.error(`[Parser] Excluded: ${file}`);
          }
          skippedFiles.push({ file, reason: `Excluded by configured pattern: ${matchedPattern}` });
          skippedFilesCount++;
          continue;
        }
      }

      // Skip large files
      if (!shouldParseFile(fullPath)) {
        const sizeKB = (statSync(fullPath).size / 1024).toFixed(0);
        skippedFiles.push({ file, reason: `File too large (${sizeKB}KB exceeds ${(MAX_FILE_SIZE / 1024).toFixed(0)}KB parse limit)` });
        skippedFilesCount++;
        continue;
      }

      // Reuse the cached result for unchanged files.
      const cached = cachedMap.get(file);
      if (cached) {
        parsedFiles.push(canonicalParsedFile(cached, projectRoot));
        continue;
      }
      
      if (options?.verbose) {
        console.error(`[Parser] Parsing: ${file}`);
      }
      
      // fullPath validated via resolve().startsWith() containment check above
      const content = readFileSync(fullPath);
      const hash = cacheDb || memory ? hashContent(content, inputs) : '';
      const known = memory?.get(file);
      if (known?.hash === hash) {
        parsedFiles.push(canonicalParsedFile(JSON.parse(known.data) as ParsedFile, projectRoot));
        continue;
      }
      // Windows line ends read as Linux ones, so that the same code gives the same graph on both.
      const sourceCode = content.toString('utf-8').replaceAll('\r\n', '\n');

      const parser = getParserForFile(file, sourceCode);
      if (!parser) {
        console.error(`No parser found for file: ${file}`);
        skippedFiles.push({ file, reason: `No parser for this file type (extension ${extname(file).toLowerCase() || '(none)'})` });
        skippedFilesCount++;
        continue;
      }
      
      const parsed = canonicalParsedFile(parser.parseFile(file, sourceCode, projectRoot), projectRoot);
      const tokenLanguage = tokenLanguageOf(parsed.filePath);
      if (tokenLanguage) separateFields(parsed.symbols);
      if (tokenLanguage) parsed.tokens = collectTokenFacts(sourceCode, parsed.filePath, parsed.symbols, tokenLanguage);
      parsedFiles.push(parsed);
      newlyParsed.push(parsed);
      if (cacheDb) newHashes.set(parsed.filePath, hash);
      if (memory) { const data = asText(parsed); if (data !== null) memory.set(file, { hash, data }); }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      errorFiles.push({ path: file, reason });
      console.error(`Error parsing file ${file}:`, reason);
    }
  }

  // Persist newly parsed files and report cache effectiveness.
  if (cacheDb) {
    try {
      // Files that appeared or moved during this parse may have changed how
      // imports resolved, so those results belong to no single fingerprint.
      if (newlyParsed.length > 0 && fingerprintInputs(projectRoot) === inputs) {
        updateCache(cacheDb, projectRoot, newlyParsed, newHashes);
      }
    } catch (err) {
      console.error(`[Parser] Cache update failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      try { cacheDb.close(); } catch { /* ignore */ }
    }
    console.error(`[Parser] Cache: ${parsedFiles.length - newlyParsed.length} hits, ${newlyParsed.length} files re-parsed`);
  }
  
  // ─── Angular component/template pairing ────────────────────
  // Runs on the full set (cached + freshly parsed) every call, so it never
  // depends on cache state. Adds `uses` edges from *.component.html templates
  // to their sibling component class and to referenced selectors/pipes.
  pairTemplatesWithComponents(parsedFiles);
  // ───────────────────────────────────────────────────────────

  // ─── Re-export chain resolution (#12/#14) ──────────────────
  // Runs on the full set (cached + freshly parsed) every call, same
  // reasoning as the Angular pass above: it needs every file's symbol
  // table and wildcard-re-export list, which only exists once parsing is
  // complete. Follows `export * from` barrel chains so imports of a
  // symbol that's only re-exported (not declared) in the directly-resolved
  // file still land on a real declaring node.
  const chainResult = resolveReExportChains(parsedFiles);
  finalizeReExportLoads(parsedFiles);
  const superResult = resolveSuperCalls(parsedFiles);
  const namespaceCallResult = resolveNamespaceCalls(parsedFiles);
  // Capture the exact target main would retain after wildcard re-export
  // resolution. The type-reference finalizer may subsequently chase a named
  // export to its declaration, but health normalization needs the old import
  // topology for strict score invariance.
  for (const file of parsedFiles) {
    for (const edge of file.edges) {
      if (edge.kind === 'references-type' && edge.typeOnlyImport && !edge.typeOnlyFallback) {
        edge.originalImportTarget = edge.target;
      }
    }
  }
  const typeRefResult = finalizeTypeReferences(parsedFiles);
  const edgeValidation = validateParsedEdgeTargets(parsedFiles);
  const usageResult = resolveUsage(parsedFiles);
  const tokenResult = resolveTokens(parsedFiles, projectRoot);
  if (tokenResult.failed) console.error(`[Parser] ${tokenResult.failed} names could not be followed and are kept as possible uses`);
  if (options?.verbose) {
    console.error(`[Parser] Uses followed: ${usageResult.added + tokenResult.added} links added, ${usageResult.possible + tokenResult.possible} symbols with possible uses`);
  }
  if (options?.verbose && (edgeValidation.dropped || edgeValidation.retargeted)) {
    console.error(`[Parser] Edge targets: ${edgeValidation.retargeted} named exports resolved, ${edgeValidation.dropped} unproven edges recorded`);
  }
  if (options?.verbose && (chainResult.rewritten > 0 || chainResult.droppedAsUnresolved > 0)) {
    console.error(
      `[Parser] Re-export chains: ${chainResult.rewritten} resolved, ${chainResult.droppedAsUnresolved} exceeded depth/cycle`
    );
  }
  if (options?.verbose && (typeRefResult.kept > 0 || typeRefResult.dropped > 0)) {
    console.error(
      `[Parser] Type references: ${typeRefResult.kept} resolved, ${typeRefResult.retargeted} retargeted through named re-exports, ${typeRefResult.dropped} unresolved`
    );
  }
  if (options?.verbose && (superResult.resolved > 0 || superResult.unresolved > 0)) {
    console.error(`[Parser] Super calls: ${superResult.resolved} resolved, ${superResult.unresolved} unresolved`);
  }
  if (options?.verbose && (namespaceCallResult.resolved > 0 || namespaceCallResult.unresolved > 0)) {
    console.error(`[Parser] Namespace calls: ${namespaceCallResult.resolved} resolved, ${namespaceCallResult.unresolved} unresolved`);
  }
  // ───────────────────────────────────────────────────────────

  if (options?.verbose || errorFiles.length > 0) {
    console.error(`\n[Parser] Summary:`);
    console.error(`  Parsed: ${parsedFiles.length} files`);
    if (skippedFilesCount > 0) {
      console.error(`  Skipped: ${skippedFilesCount} files`);
    }
    if (errorFiles.length > 0) {
      console.error(`  Errors: ${errorFiles.length} files`);
    }
  }

  return withErrorFiles(parsedFiles, errorFiles, skippedFiles);
}

/**
 * Angular component/template pairing pass.
 *
 * For each `*.component.html` template, finds the sibling `*.component.ts` in
 * the same directory and emits `uses` edges:
 *   1. template -> component class
 *   2. template -> each referenced symbol (component selector / directive /
 *      pipe). References whose selector matches a project @Component decorator
 *      resolve to that component class node; everything else points at an
 *      `external::<name>` marker that buildGraph records as a missing target.
 *
 * Edges are appended to the template's ParsedFile so they flow through the
 * normal buildGraph pipeline. Recomputed every parse — independent of cache.
 */
function pairTemplatesWithComponents(parsedFiles: ParsedFile[]): void {
  // selector string -> component class node id (built from @Component metadata)
  const selectorIndex = new Map<string, string>();
  for (const file of parsedFiles) {
    for (const symbol of file.symbols) {
      const selector = symbol.metadata?.angularSelector;
      if (typeof selector === 'string' && selector.length > 0) {
        for (const part of selector.split(',')) {
          const key = part.trim();
          if (key && !selectorIndex.has(key)) {
            selectorIndex.set(key, symbol.id);
          }
        }
      }
    }
  }

  // Fast lookup of a file's parsed result by relative path.
  const byPath = new Map<string, ParsedFile>();
  for (const file of parsedFiles) byPath.set(file.filePath, file);

  for (const file of parsedFiles) {
    if (!/\.component\.html$/.test(file.filePath)) continue;

    const templateSymbol = file.symbols.find(s => s.id.endsWith('::__template__'));
    if (!templateSymbol) continue;
    const templateId = templateSymbol.id;

    // Locate the sibling component class.
    const tsPath = file.filePath.replace(/\.component\.html$/, '.component.ts');
    const tsFile = byPath.get(tsPath);
    if (tsFile) {
      const classSymbol =
        tsFile.symbols.find(s => s.kind === 'class' && s.metadata?.angularSelector) ||
        tsFile.symbols.find(s => s.kind === 'class' && s.exported) ||
        tsFile.symbols.find(s => s.kind === 'class');
      if (classSymbol) {
        file.edges.push({
          source: templateId,
          target: classSymbol.id,
          kind: 'uses',
          filePath: file.filePath,
          line: 1,
        });
      }
    }

    // Emit uses edges for each extracted template reference.
    const references = (templateSymbol.metadata?.references ?? []) as Array<{
      type: string;
      name: string;
      line: number;
    }>;
    for (const ref of references) {
      const target = selectorIndex.get(ref.name) ?? `external::${ref.name}`;
      file.edges.push({
        source: templateId,
        target,
        kind: 'uses',
        filePath: file.filePath,
        line: ref.line,
      });
    }
  }
}

/**
 * Candidate paths for a previously written `depwire parse` output file, in
 * priority order. `depwire mcp` probes these to load a pre-parsed graph on
 * startup instead of re-parsing from scratch.
 */
export function findOutputJson(projectRoot: string): string[] {
  return [
    join(projectRoot, '.depwire', 'depwire-output.json'),
    join(projectRoot, 'depwire-output.json'),
  ];
}

/**
 * Load a previously exported graph from a `depwire parse` JSON file and
 * reconstruct it as `ParsedFile[]` so it can flow through the normal
 * `buildGraph()` pipeline.
 *
 * `depwire parse` writes a serialized ProjectGraph — the on-disk shape is
 *   { projectRoot, files: string[], nodes: SymbolNode[], edges: SymbolEdge[], metadata }
 * (NOT a ParsedFile[]). This loader primarily handles that ProjectGraph shape
 * by grouping nodes/edges back into per-file ParsedFile records. As a
 * convenience it also accepts a raw ParsedFile[] or a { files: ParsedFile[] }
 * wrapper, in case the format changes.
 *
 * Returns null on any failure (missing file, invalid JSON, empty/unknown
 * shape) so callers can fall back to a full re-parse.
 */
export async function loadParsedFilesFromJson(
  jsonPath: string
): Promise<ParsedFile[] | null> {
  try {
    const content = await readFile(jsonPath, 'utf-8');
    const data = JSON.parse(content);

    // Shape 1: serialized ProjectGraph (what `depwire parse` actually writes).
    // Detected by node/edge arrays at the top level. Reconstruct ParsedFile[]
    // by grouping nodes and edges by their filePath.
    if (Array.isArray(data?.nodes) && Array.isArray(data?.edges)) {
      assertSupportedGraphFormat(data);
      const files = reconstructParsedFiles(
        data.nodes as SymbolNode[],
        data.edges as SymbolEdge[]
      );
      return files.length > 0 ? Object.assign(files.map(file => canonicalParsedFile(file, data.projectRoot)), { parsedFileCount: data.metadata?.parsedFileCount }) : null;
    }

    // Unversioned ParsedFile containers cannot prove which symbol-id scheme
    // they use. Refuse them rather than silently mixing v1 and v2 ids.
    // Shape 2: raw ParsedFile[] written directly.
    if (Array.isArray(data)) {
      return null;
    }

    // Shape 3: { files: ParsedFile[] } wrapper.
    if (
      data?.formatVersion === GRAPH_FORMAT_VERSION
      && Array.isArray(data?.files)
      && Array.isArray(data.files[0]?.symbols)
    ) {
      const files = data.files as ParsedFile[];
      return files.length > 0 ? Object.assign(files.map(file => canonicalParsedFile(file, data.projectRoot)), { parsedFileCount: data.metadata?.parsedFileCount }) : null;
    }

    return null;
  } catch {
    // File not found or invalid JSON — return null to trigger fallback.
    return null;
  }
}

/**
 * Group a flat list of graph nodes/edges (as exported by exportToJSON) back
 * into per-file ParsedFile records keyed by filePath. Every filePath seen on
 * either a node or an edge gets a ParsedFile entry so no edge is dropped when
 * the graph is later rebuilt.
 */
function reconstructParsedFiles(
  nodes: SymbolNode[],
  edges: SymbolEdge[]
): ParsedFile[] {
  const byPath = new Map<string, ParsedFile>();

  const ensure = (filePath: string): ParsedFile => {
    let file = byPath.get(filePath);
    if (!file) {
      file = { filePath, symbols: [], edges: [] };
      byPath.set(filePath, file);
    }
    return file;
  };

  for (const node of nodes) {
    if (!node || typeof node.filePath !== 'string') continue;
    // `::__file__` pseudo-nodes are never emitted as ParsedFile symbols by the
    // parsers; buildGraph synthesizes them from edges in a dedicated pass. If
    // we re-added them here they would collide with that pass, so skip them and
    // let buildGraph recreate them exactly as it does for a fresh parse.
    if (typeof node.id === 'string' && node.id.endsWith('::__file__')) continue;
    ensure(node.filePath).symbols.push(node);
  }

  for (const edge of edges) {
    if (!edge || typeof edge.filePath !== 'string') continue;
    ensure(edge.filePath).edges.push(edge);
  }

  return Array.from(byPath.values());
}

/** A field and a method of a class can share a name, and then need two ids. The method keeps the plain one. */
export function separateFields(symbols: SymbolNode[]): void {
  const functions = new Set(symbols.filter(symbol => symbol.kind === 'method' || symbol.kind === 'function').map(symbol => symbol.id));
  for (const symbol of symbols) if (functions.has(symbol.id) && ['property', 'variable', 'constant'].includes(symbol.kind)) symbol.id += ':field';
}
