import { analyzeCyclicGroups, compareCyclicGroups, DIMENSIONS_VERSION, type CyclicGroupChanges } from '../graph/cyclic-groups.js';
import { canonicalPath, isWithinRoot } from '../graph/paths.js';
import { DirectedGraph } from 'graphology';
import { SimulationEngine } from '../simulation/engine.js';
import { calculateHealthScore } from '../health/index.js';
import { scanSecurity } from '../security/scanner.js';
import { getImpact } from '../graph/queries.js';
import { buildGraph } from '../graph/index.js';
import { getParserForFile } from '../parser/detect.js';
import { parseVerifyProject } from './verify-change-project.js';
import type { ParsedFile } from '../parser/types.js';
import type { ParseProjectResult } from '../parser/index.js';
import { initParser } from '../parser/wasm-init.js';
import { existsSync, readFileSync } from 'node:fs';
import { basename, posix, resolve } from 'node:path';
import { compareCanonical } from '../graph/order.js';
import { isSkippedEntry, isSourceFile } from '../utils/files.js';
import { copyProject, type Workspace } from './after-state.js';
import { parseVerifyDiff, readDiff, readReplacement, type ChangeSet, type FileChange } from './change-set.js';
import { findPathMentions } from './path-mentions.js';
import { compareStates, droppedLinks, goesThroughType, listFiles, onlyStandsFor, openUses, withDroppedLinks } from './state-comparison.js';

export { parseVerifyDiff };

export interface VerifyChangeInput {
  file_path?: string;
  new_content?: string;
  unified_diff?: string;
  depwire_action_token?: string;
  /** Glob patterns (MCP surface): files matched are skipped like `depwire parse --exclude`. */
  exclude?: string[];
}
export interface SkippedFileRecord { file: string; reason: string }
export interface BrokenImportEntry { file: string; missing_symbol: string; reason?: string }
export interface SecurityFinding { severity: string; description: string; file: string; line: number }
export type InformationStatus = 'computed' | 'unavailable' | 'not_applicable' | 'error';
export interface InformationalContext {
  health_score_before: number | null;
  health_score_after: number | null;
  health_score_delta: number | null;
  health_status: InformationStatus;
  health_reason: string | null;
  security_findings: SecurityFinding[] | null;
  security_status: InformationStatus;
  security_reason: string | null;
  partial: boolean;
}
export interface UnrelatedContext extends InformationalContext { note: string }
export interface VerifyChangeOutput extends InformationalContext {
  safe: boolean;
  risk_level: 'low' | 'medium' | 'high' | 'error';
  error_reason: string | null;
  broken_imports: BrokenImportEntry[];
  dimensions_v: string;
  cyclicGroupChanges: CyclicGroupChanges | { status: 'not_comparable'; reason: string };
  coverage_gaps: Array<{ file: string; reason: string }> | null;
  skipped_files: SkippedFileRecord[] | null;
  syntax_errors_outside_affected_set: number | null;
  syntax_check: 'checked' | 'not_applicable' | null;
  affected_files: string[];
  blast_radius: number;
  warnings: string[];
  relevant_warnings: string[];
  unrelated_context: UnrelatedContext;
}
export interface VerifyChangeContext {
  graph: DirectedGraph;
  projectRoot: string;
  sourceCoverage?: 'complete' | 'partial' | 'unknown';
  unparsedFiles?: string[];
  parsedFiles?: ParsedFile[];
  /** Loader skip records (Addendum 7); defaults to metadata attached to parsedFiles. */
  skippedFiles?: SkippedFileRecord[];
  /** Glob patterns that were left out of parsedFiles, so that the code after the change is read alike. */
  exclude?: string[];
}
const NOTE = 'Health score and security findings are informational and do NOT affect the safety verdict.';
const NO_AFTER_STATE = 'The code after the change was not read.';

export function failureReason(stage: string, error: unknown): string {
  let cause: string;
  try {
    cause = error instanceof Error
      ? `${error.message}${error.cause === undefined ? '' : `; ${failureReason('cause', error.cause)}`}`
      : String(error);
  } catch { cause = 'Unknown thrown value'; }
  return `${stage}: ${cause || 'Unknown failure'}`;
}
function information(reason: string): InformationalContext {
  return { health_score_before: null, health_score_after: null, health_score_delta: null,
    health_status: 'not_applicable', health_reason: reason, security_findings: null,
    security_status: 'not_applicable', security_reason: reason, partial: false };
}
function finish(result: VerifyChangeOutput): VerifyChangeOutput {
  result.partial = result.health_status === 'error' || result.security_status === 'error';
  const { health_score_before, health_score_after, health_score_delta, health_status, health_reason,
    security_findings, security_status, security_reason, partial } = result;
  result.unrelated_context = { note: NOTE, health_score_before, health_score_after, health_score_delta,
    health_status, health_reason, security_findings, security_status, security_reason, partial };
  result.relevant_warnings = [...result.warnings];
  return result;
}
export function verifyChangeError(stage: string, error: unknown): VerifyChangeOutput {
  const reason = failureReason(stage, error);
  const info = information(reason);
  return finish({ ...info, safe: false, risk_level: 'error', error_reason: reason,
    coverage_gaps: null, skipped_files: null, syntax_errors_outside_affected_set: null, syntax_check: null,
    broken_imports: [], dimensions_v: DIMENSIONS_VERSION,
    cyclicGroupChanges: { status: 'not_comparable', reason }, affected_files: [], blast_radius: 0,
    warnings: [`Security scan not applicable: ${reason}`], relevant_warnings: [],
    unrelated_context: { note: NOTE, ...info } });
}

function readInput(args: VerifyChangeInput, root: string): { set: ChangeSet; paths: string[]; content?: string } {
  if (!args || typeof args !== 'object') throw new Error('Provide one typed change input');
  const hasFile = args.file_path !== undefined || args.new_content !== undefined;
  const hasDiff = args.unified_diff !== undefined;
  if (hasFile === hasDiff) throw new Error('Provide exactly one of file_path + new_content or unified_diff');
  if (hasFile) {
    if (typeof args.file_path !== 'string' || !args.file_path.trim() || typeof args.new_content !== 'string')
      throw new Error('file_path must be nonempty and new_content must be a string');
    const path = canonicalPath(args.file_path, root);
    if (!path || path.includes('\0') || !isWithinRoot(resolve(root, path), resolve(root))) throw new Error('Change path must be inside the project');
    return { set: readReplacement(path, args.new_content, root), paths: [path], content: args.new_content };
  }
  if (typeof args.unified_diff !== 'string' || !args.unified_diff.trim()) throw new Error('unified_diff must be a nonempty string');
  const set = readDiff(args.unified_diff, root);
  return { set, paths: [...new Set(set.changes.flatMap(change => [change.from, change.to].filter(path => path !== null)))] };
}
/** Files that hold no uses: texts, pictures, sound, fonts, styles, lock files and lists of ignored files. */
const NO_USES = /(?:\.(?:md|markdown|rst|adoc|txt|png|jpe?g|gif|webp|avif|ico|svg|bmp|tiff?|pdf|mp[34]|wav|ogg|webm|mov|woff2?|ttf|otf|eot|css|s[ac]ss|less|styl|lock|patch|diff)|(?:^|\/)(?:LICEN[CS]E|NOTICE|AUTHORS|CODEOWNERS|CHANGELOG|README|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|go\.sum|\.[\w.]*ignore|\.gitattributes|\.editorconfig))$/i;
const holdsNoUses = (path: string) => NO_USES.test(path) && !isSourceFile(basename(path)) && !/(?:^|\/)[\w.-]*requirements[\w.-]*\.txt$/.test(path);
/** Settings and data. Editing one matters to code only where its path is named. */
const DATA = /\.(?:json[c5]?|ya?ml|toml|xml|ini|cfg|conf|properties|csv|tsv|env)$/;
/** Settings that say how the code of a project fits together, or what it may import. */
const SETTINGS = /(?:^|\/)(?:package\.json|composer\.json|Cargo\.toml|pyproject\.toml|setup\.cfg|deno\.jsonc?|bower\.json|pnpm-workspace\.yaml|lerna\.json|angular\.json|AndroidManifest\.xml)$/;
/** Settings that the parsers use themselves, so that the links after the change show what they do. */
const READ_SETTINGS = /(?:^|\/)[tj]sconfig[\w.-]*\.json$/;
/** Fields of package.json that other code depends on. */
const MANIFEST_FIELDS = ['name', 'main', 'module', 'browser', 'types', 'typings', 'exports', 'imports', 'type', 'bin', 'workspaces'];
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
function changesOnlyNotes({ from, to, before, after }: FileChange): boolean {
  if (!to || from !== to || basename(to) !== 'package.json' || before === null || after === null) return false;
  try {
    const [old, next] = [JSON.parse(before), JSON.parse(after)];
    const packages = (manifest: typeof old) => new Set(DEPENDENCY_FIELDS.flatMap(field => Object.keys(manifest[field] ?? {})));
    const kept = packages(next);
    return MANIFEST_FIELDS.every(key => JSON.stringify(old[key]) === JSON.stringify(next[key])) && [...packages(old)].every(name => kept.has(name));
  } catch { return false; }
}
const CODE_FILE = /\.(?:tsx?|jsx?|[cm][jt]s)$/;
/**
 * Contract addendum 9: deleting a JavaScript or TypeScript file is not proven safe
 * while a file that stays has an import that could load it but was not followed.
 */
function possibleLoads(file: string, parsed: ParsedFile[], root: string, replaced: Map<string, string | null>): string[] {
  const resolvedElsewhere = (from: string, specifier: string) => {
    const record = parsed.find(item => canonicalPath(item.filePath, root) === from);
    return !!record?.edges.some(edge => edge.importSpecifier === specifier && !edge.target.startsWith(`${file}::`))
      && !record.unresolvedImports?.some(item => item.specifier === specifier);
  };
  const mentions = findPathMentions([file], root, replaced, resolvedElsewhere).get(file)!;
  const named = (known: Set<string>) => {
    const others = mentions.filter(from => from !== file && !known.has(from));
    return others.length ? [`Can't tell: the path of ${file} is named in ${listFiles(others)}`] : [];
  };
  if (file.endsWith('.py')) {
    const loaders = parsed.map(record => canonicalPath(record.filePath, root)).filter(from => from !== file && from.endsWith('.py') && loadsByName(replaced.has(from) ? replaced.get(from)! : readText(root, from), file));
    return [...(loaders.length ? [`Can't tell: nothing proves that no file loads ${file}: module name built at run time in ${listFiles(loaders)}`] : []), ...named(new Set())];
  }
  if (!CODE_FILE.test(file)) return named(new Set());
  const withoutExtension = (path: string) => path.replace(CODE_FILE, '');
  const names = new Set([withoutExtension(file), withoutExtension(file).replace(/(?:^|\/)index$/, '')]);
  const computed = new Set<string>(); const unresolved = new Set<string>();
  for (const record of parsed) {
    const from = canonicalPath(record.filePath, root);
    if (from === file || !CODE_FILE.test(from)) continue;
    for (const { specifier, reason } of record.unresolvedImports ?? []) {
      if (reason === 'computed-specifier') computed.add(from);
      else if (specifier.startsWith('.') && names.has(withoutExtension(posix.join(posix.dirname(from), specifier)).replace(/^\.?\/?$|\/$/, ''))) unresolved.add(from);
    }
  }
  return [
    ...(computed.size ? [`Can't tell: nothing proves that no file loads ${file}: import path built at run time in ${listFiles(computed)}`] : []),
    ...(unresolved.size ? [`Can't tell: nothing proves that no file loads ${file}: an import that could name it could not be resolved in ${listFiles(unresolved)}`] : []),
    ...named(unresolved),
  ];
}
const readText = (root: string, path: string) => { const full = resolve(root, path); return existsSync(full) ? readFileSync(full, 'utf8') : ''; };
/** Python's `import_module(name)`, where the name is no plain text. What is written of it has to fit the file. */
function loadsByName(text: string, file: string): boolean {
  const module = `.${file.replace(/(?:\/__init__)?\.py$/, '').replaceAll('/', '.')}`;
  for (const [, prefix, quote, start, next] of text.matchAll(/\b(?:import_module|__import__)\(\s*([fF]?)(?:(['"])([^'"\n]*)\2\s*(.))?/g)) {
    if (quote === undefined) return true;
    const fixed = prefix ? start.split('{')[0] : start;
    if (prefix ? start.includes('{') : next === '+' || next === '%' || next === '.') {
      const known = fixed.split(/[%{]/)[0].replace(/^\.+/, '');
      if (!known || module.includes(`.${known}`)) return true;
    }
  }
  return false;
}
const nodesInFile = (g: DirectedGraph, path: string, root: string) => g.filterNodes((_id, a) => canonicalPath(a.filePath, root) === path);
function assertTopology(result: ReturnType<typeof analyzeCyclicGroups>): void {
  if (result.status === 'unavailable') throw new Error(result.reason);
}
/** Structural verdict only: recon/VERIFY-CHANGE-VERDICT-CONTRACT.md §§1–3.
 * Addendum 5: affected syntax gaps impose a medium floor; outside errors never gate.
 * Required analysis failures dominate; informational crashes never enter this function. */
export function structuralVerdict(broken: BrokenImportEntry[], changes: VerifyChangeOutput['cyclicGroupChanges']): 'low' | 'medium' | 'high' {
  if ('before' in changes) { assertTopology(changes.before); assertTopology(changes.after); }
  if (broken.length || (changes.status === 'compared' && (changes.newlyCyclicFiles.length || changes.addedCyclicFiles.length || changes.groupsMerged.length))) return 'high';
  return changes.status === 'compared' ? 'low' : 'medium';
}

export async function verifyChange(args: VerifyChangeInput, ctx: VerifyChangeContext): Promise<VerifyChangeOutput> {
  let stage = 'input';
  let result = verifyChangeError(stage, 'No admissible change');
  const root = ctx.projectRoot;
  const exclude = ctx.exclude ?? args?.exclude;
  /** What the health scorer compares; the folder is that of each state. */
  let scored: { before: [DirectedGraph, string]; after: [DirectedGraph, string] | null } = { before: [ctx.graph, root], after: null };
  let workspace: Workspace | undefined;
  let paths: string[] = [];
  let valid = false;
  try {
    const { graph } = ctx;
    const input = readInput(args, root);
    const { changes, applied } = input.set;
    paths = input.paths;
    valid = true;
    result = { ...result, ...information('Structural analysis has not completed'), warnings: [] };
    result.health_status = 'unavailable'; result.security_status = 'unavailable';
    if (applied) result.warnings.push('The files already hold this diff. It was judged against the code before it.');
    if (ctx.unparsedFiles?.length) result.warnings.push(`Syntax census incomplete; skipped files: ${ctx.unparsedFiles.join(', ')}`);
    stage = 'baseline topology';
    assertTopology(analyzeCyclicGroups(graph));
    const isPartial = (state: DirectedGraph, known: VerifyChangeContext['sourceCoverage']) => known === 'partial' || state.getAttribute('sourceCoverage') === 'partial' ? 'partial' : known;
    result.cyclicGroupChanges = { status: 'not_comparable', reason: NO_AFTER_STATE };
    const affected = new Set<string>(paths);
    /** Reasons for which Depwire can't tell. Each of them is a floor of medium. */
    const unclear: string[] = [];
    const loadCensus = async () => ctx.parsedFiles
      ? { parsed: ctx.parsedFiles, unparsedFiles: ctx.unparsedFiles ?? [],
          skippedFiles: ctx.skippedFiles ?? (ctx.parsedFiles as ParseProjectResult).skippedFiles ?? [] }
      : await parseVerifyProject(root, { exclude });
    let census: Awaited<ReturnType<typeof loadCensus>> | undefined;

    for (const path of paths) {
      stage = `changed-file coverage (${path})`;
      if (ctx.unparsedFiles?.includes(path) && !(ctx.skippedFiles ?? []).some(skip => skip.file === path && skip.reason.startsWith('Excluded by'))) throw new Error('Required changed file was not parsed');
    }
    const checkOf = (path: string, text: string) => getParserForFile(path, text)?.parseFile(path, text.replaceAll('\r\n', '\n'), root).syntaxCheck ?? 'not_applicable';
    const only = changes.length === 1 && !applied ? changes[0] : null;
    const removedFile = input.content === '' ? paths[0] : only?.to === null ? only.from : null;
    const removedNodes = removedFile === null ? [] : nodesInFile(graph, removedFile, root);
    const same = changes.every(change => !change.binary && change.from === change.to && change.before === change.after && change.from !== null);

    if (same) {
      await initParser();
      result.syntax_check = checkOf(paths[0], changes[0].after!);
      result.warnings.push(`The new content of ${paths.join(', ')} is the same as the old.`);
      result.cyclicGroupChanges = compareCyclicGroups(graph, graph);
      scored.after = [graph, root];
    } else if (removedFile !== null && removedNodes.length) {
      stage = `simulation (${removedFile})`;
      await initParser();
      result.syntax_check = checkOf(removedFile, '');
      const sim = new SimulationEngine(graph).simulate({ type: 'delete', target: removedFile }, { structuralOnly: true });
      // Reading the entire structural result belongs to the failure boundary too.
      assertTopology(sim.diff.cyclicGroupChanges.before); assertTopology(sim.diff.cyclicGroupChanges.after);
      const named = new Set<string>();
      const shared = new Set<string>();
      const gone = new Set(removedNodes);
      for (const target of removedNodes) for (const source of graph.inNeighbors(target)) {
        const { filePath, startLine, endLine } = graph.getNodeAttributes(source);
        const code = () => { const full = resolve(root, filePath); return existsSync(full) ? readFileSync(full, 'utf8').split('\n').slice(startLine - 1, endLine).join('\n') : ''; };
        if (onlyStandsFor(graph, source, target, code)) continue;
        const { name } = graph.getNodeAttributes(target);
        if (goesThroughType(graph, source, target, graph.outNeighbors(source).some(other => !gone.has(other) && graph.getNodeAttribute(other, 'name') === name))) shared.add(`${name}\n${filePath}`);
        else named.add(`${filePath}\n${name}`);
      }
      for (const bi of sim.diff.brokenImports) if (named.has(`${bi.file}\n${bi.importedSymbol}`)) result.broken_imports.push({ file: canonicalPath(bi.file, root), missing_symbol: bi.importedSymbol, reason: bi.reason });
      for (const entry of [...shared].sort()) {
        const [name, file] = entry.split('\n');
        unclear.push(`Can't tell: ${name} goes with ${removedFile}, and ${file} calls a method with that name`);
      }
      for (const node of sim.diff.affectedNodes) if (graph.hasNode(node)) affected.add(canonicalPath(graph.getNodeAttribute(node, 'filePath'), root));
      const after = sim.simulatedGraphInstance;
      // The engine also supports suffix targets; this API accepts an exact
      // canonical file path and must not certify deletion of sibling paths.
      const removed = graph.nodes().filter(node => !after.hasNode(node));
      if (removed.length !== removedNodes.length || removed.some(node => !removedNodes.includes(node))) {
        throw new Error('Simulation did not represent the exact proposed file deletion');
      }
      for (const { source, attemptedTarget } of droppedLinks(graph)) {
        const [file, target] = [source, attemptedTarget].map(id => id.slice(0, id.indexOf('::')));
        if (target === removedFile && file !== removedFile) result.broken_imports.push({ file, missing_symbol: attemptedTarget.slice(target.length + 2), reason: `${target} was deleted` });
      }
      const [fullBefore, fullAfter] = [withDroppedLinks(graph), withDroppedLinks(after)];
      result.cyclicGroupChanges = compareCyclicGroups(fullBefore, fullAfter, { sourceCoverage: isPartial(graph, ctx.sourceCoverage) });
      stage = 'project syntax census';
      census = await loadCensus();
      stage = `possible uses (${removedFile})`;
      const inGraph = ctx.parsedFiles ? graph : buildGraph(census.parsed, root);
      const users = new Set(nodesInFile(inGraph, removedFile, root).flatMap(node => openUses(inGraph, node)).map(use => use.source.split('::')[0]));
      if (users.size) unclear.push(`Can't tell: something in ${removedFile} may be used in ${listFiles(users)}`);
      unclear.push(...possibleLoads(removedFile, census.parsed, root, new Map([[removedFile, null]])));
      stage = 'health workspace';
      scored.after = [after, root];
      try { workspace = copyProject(root, new Map([[removedFile, null]])); scored.after = [after, workspace.root]; }
      catch (error) { result.health_status = 'error'; result.health_reason = failureReason('health workspace', error); }
    } else {
      // Addendum 10: read the project as it is on the other side of the change, and compare.
      const changedTexts = changes.filter(change => change.to !== null);
      const edited: string[] = [];
      for (const { from, to, before, after, binary } of changes) {
        const path = (to ?? from)!;
        if (from === null && to === null) { unclear.push(`Can't tell: ${paths[0]} does not exist`); continue; }
        if (from === null) result.warnings.push(`File ${path} is new (not in current graph)`);
        const readable = isSourceFile(basename(path)) && !path.split('/').slice(0, -1).some(isSkippedEntry);
        if (binary && readable) unclear.push(`Can't tell: the diff does not show the new content of ${path}`);
        else if (to !== null && before !== after && !readable && !holdsNoUses(path) && !READ_SETTINGS.test(path) && !changesOnlyNotes({ from, to, before, after, binary })) {
          if (!DATA.test(path) || SETTINGS.test(path)) unclear.push(`Can't tell: ${path} is not a file that Depwire reads`);
          else if (from !== null) edited.push(path);
        }
      }
      if (changedTexts.length) { stage = `parser (${changedTexts[0].to})`; await initParser(); }
      const errorsNow: { from: string | null; file: string; line: number; text: string }[] = [];
      for (const { from, to, after } of changedTexts) {
        if (after === null || !isSourceFile(basename(to!))) continue;
        stage = `parser (${to})`;
        const parser = getParserForFile(to!, after);
        if (!parser) throw new Error('No required parser available');
        const parsed = parser.parseFile(to!, after.replaceAll('\r\n', '\n'), root);
        if (result.syntax_check !== 'checked') result.syntax_check = parsed.syntaxCheck ?? null;
        if (parsed.syntaxErrors?.length) {
          const { file, line, text } = parsed.syntaxErrors[0];
          errorsNow.push({ from, file, line, text });
          if (applied || from === null) throw new Error(`Syntax error at ${file}:${line}: ${text}`);
        }
        const errors = (parsed as typeof parsed & { errors?: unknown[]; errorFiles?: unknown[] }).errors ?? (parsed as typeof parsed & { errorFiles?: unknown[] }).errorFiles;
        if (errors?.length) throw new Error(`Parser reported errors: ${JSON.stringify(errors)}`);
      }
      stage = 'project syntax census';
      const current = await loadCensus();
      const currentGraph = buildGraph(current.parsed, root);
      for (const { from, file, line, text } of errorsNow) {
        const old = current.parsed.find(item => canonicalPath(item.filePath, root) === from);
        stage = `parser (${file})`;
        if (!old?.syntaxErrors?.length) throw new Error(`Syntax error at ${file}:${line}: ${text}`);
        unclear.push(`Can't tell: ${file}:${line} has a syntax error, as the file had before the change: ${text}`);
      }
      if (!changedTexts.some(change => change.after !== null && isSourceFile(basename(change.to!)))) result.syntax_check = 'not_applicable';

      const other = new Map<string, string | null>();
      const [left, entered] = applied ? ['to', 'from'] as const : ['from', 'to'] as const;
      for (const change of changes) if (change[left] !== null && change[left] !== change[entered]) other.set(change[left], null);
      for (const change of changes) {
        const path = change[entered];
        if (path !== null && !(change.binary && existsSync(resolve(root, path)))) other.set(path, (applied ? change.before : change.after) ?? '');
      }
      const onlyNotes = changes.every(change => [change.from, change.to].every(path => path === null || holdsNoUses(path)) || changesOnlyNotes(change));
      stage = 'after-state workspace';
      let otherCensus: typeof current = current;
      let otherGraph = currentGraph;
      let otherRoot = root;
      if (!onlyNotes) {
        workspace = copyProject(root, other);
        otherRoot = workspace.root;
        stage = applied ? 'project parse before the change' : 'project parse after the change';
        otherCensus = await parseVerifyProject(otherRoot, { exclude, like: current.parsed });
        otherGraph = buildGraph(otherCensus.parsed, otherRoot);
      }
      const reader = (side: 'before' | 'after') => {
        const key = side === 'before' ? 'from' : 'to';
        const known = new Map(changes.filter(change => change[key] !== null).map(change => [change[key]!, change[side]]));
        return (path: string) => {
          if (known.has(path)) return known.get(path)!;
          const full = resolve(root, path);
          return existsSync(full) ? readFileSync(full, 'utf8') : null;
        };
      };
      const here = { graph: currentGraph, parsed: current.parsed };
      const there = { graph: otherGraph, parsed: otherCensus.parsed };
      const [before, after] = applied ? [there, here] : [here, there];
      census = applied ? current : otherCensus;
      scored = applied ? { before: [otherGraph, otherRoot], after: [currentGraph, root] } : { before: [ctx.graph, root], after: [otherGraph, otherRoot] };
      stage = 'comparison';
      const compared = compareStates({ ...before, read: reader('before') }, { ...after, read: reader('after') }, changes, root);
      result.broken_imports.push(...compared.broken);
      unclear.push(...compared.possible.map(text => `Can't tell: ${text}`));
      const filesOf = (state: DirectedGraph) => new Set(state.mapNodes((_id, attrs) => attrs.filePath as string));
      const [filesBefore, filesAfter] = [filesOf(before.graph), filesOf(after.graph)];
      const renames = Object.fromEntries(changes.filter(({ from, to }) => from && to && from !== to && filesBefore.has(from) && filesAfter.has(to)).map(({ from, to }) => [from!, to!]));
      const partial = isPartial(before.graph, ctx.sourceCoverage) === 'partial' || isPartial(after.graph, otherCensus.unparsedFiles.length ? 'partial' : 'complete') === 'partial';
      result.cyclicGroupChanges = compareCyclicGroups(withDroppedLinks(before.graph), withDroppedLinks(after.graph), { renames, sourceCoverage: partial ? 'partial' : ctx.sourceCoverage });
      const gonePaths = changes.filter(({ from, to }) => from !== null && from !== to).map(({ from }) => from!);
      const textsAfter = new Map<string, string | null>([...gonePaths.map(path => [path, null] as const), ...changedTexts.map(change => [change.to!, change.after] as const)]);
      stage = 'changed data';
      const readers = edited.length ? findPathMentions(edited, root, textsAfter, () => false) : new Map<string, string[]>();
      for (const [path, files] of readers) {
        const others = files.filter(file => file !== path);
        if (others.length) unclear.push(`Can't tell: ${path} changed, and is named in ${listFiles(others)}`);
      }
      for (const path of gonePaths) {
        stage = `possible loads (${path})`;
        unclear.push(...possibleLoads(path, census.parsed, root, textsAfter));
      }
      for (const { from } of changes) {
        if (from === null) continue;
        stage = `impact (${from})`;
        for (const node of nodesInFile(before.graph, from, root)) for (const impacted of getImpact(before.graph, node).affectedFiles) affected.add(impacted);
      }
    }
    for (const path of same ? [] : paths) {
      stage = `impact (${path})`;
      for (const node of nodesInFile(graph, path, root)) for (const impacted of getImpact(graph, node).affectedFiles) affected.add(canonicalPath(impacted, root));
    }
    stage = 'structural verdict';
    result.broken_imports = [...new Map(result.broken_imports.map(b => [JSON.stringify([b.file, b.missing_symbol]), b])).values()];
    result.affected_files = [...affected].sort(compareCanonical); result.blast_radius = result.affected_files.length;
    stage = 'project syntax census';
    census ??= await loadCensus();
    const records = new Map(census.parsed.map(file => [canonicalPath(file.filePath, root), file]));
    const skipRecords = new Map(census.skippedFiles.map(skip => [canonicalPath(skip.file, root), skip]));
    // Addendum 7/D2 nulling rule: oversized, path-containment and no-parser skips on a
    // SUPPORTED extension make the affected-set coverage check incomplete anywhere in
    // the project. Configured exclusions and no-parser skips on unsupported extensions
    // are listed in skipped_files only and do NOT null coverage_gaps. (A no-parser skip
    // on a supported extension cannot arise today: grammar-init failure short-circuits
    // before the parse loop and getParserForFile is static extension matching.)
    const nullingSkip = (skip: SkippedFileRecord) =>
      !skip.reason.startsWith('Excluded by')
      && !(skip.reason.startsWith('No parser') && !getParserForFile(skip.file));
    const censusIncomplete = census.skippedFiles.some(nullingSkip);
    const skipped = [...new Set([...census.unparsedFiles, ...(ctx.unparsedFiles ?? []),
      ...skipRecords.keys(),
      ...census.parsed.filter(file => file.syntaxCheck === undefined).map(file => canonicalPath(file.filePath, root))])].sort(compareCanonical);
    if (skipped.length && !result.warnings.some(w => w.startsWith('Syntax census incomplete;'))) result.warnings.push(`Syntax census incomplete; skipped files: ${skipped.join(', ')}`);
    result.skipped_files = [...skipRecords.values()].sort((a, b) => compareCanonical(a.file, b.file));
    // Proposed changed content was checked above; baseline records cover the rest.
    // Affected files skipped for a non-nulling reason (exclusion/unsupported) stay
    // covered; parsed-but-unchecked and unaccounted files keep the check incomplete.
    const uncheckedAffected = result.affected_files.filter(file => {
      if (paths.includes(file)) return false;
      const record = records.get(file);
      if (record) return record.syntaxCheck === undefined;
      const skip = skipRecords.get(file);
      return !skip || nullingSkip(skip);
    });
    const changedChecked = result.syntax_check !== null;
    if (changedChecked && !uncheckedAffected.length && !censusIncomplete) {
      result.coverage_gaps = result.affected_files.filter(file => !paths.includes(file)).flatMap(file => {
        const first = records.get(file)?.syntaxErrors?.[0];
        return first ? [{ file, reason: `Syntax error at ${file}:${first.line}: ${first.text}` }] : [];
      });
    }
    if (!skipped.length) result.syntax_errors_outside_affected_set = census.parsed.filter(file =>
      !affected.has(canonicalPath(file.filePath, root)) && file.syntaxErrors?.length).length;
    stage = 'structural verdict';
    result.risk_level = structuralVerdict(result.broken_imports, result.cyclicGroupChanges);
    if (result.risk_level === 'low' && (result.coverage_gaps?.length || skipped.length || uncheckedAffected.length)) result.risk_level = 'medium';
    result.warnings.push(...new Set(unclear));
    if (unclear.length && result.risk_level === 'low') result.risk_level = 'medium';
    result.safe = result.risk_level === 'low'; result.error_reason = null;
    const cycles = result.cyclicGroupChanges;
    if (cycles.status === 'not_comparable') result.warnings.push('after' in cycles && cycles.after.status === 'no_graph_files'
      ? 'After the change, no file is left that Depwire can read, so there is nothing to compare' : cycles.reason);
  } catch (error) {
    if (!valid) return verifyChangeError(stage, error);
    result.safe = false; result.risk_level = 'error'; result.error_reason = failureReason(stage, error);
    result.cyclicGroupChanges = { status: 'not_comparable', reason: result.error_reason };
    scored.after = null;
  }

  // recon/VERIFY-CHANGE-VERDICT-CONTRACT.md §§1,4: isolated informational
  // operations, one workspace scorer call per state, no history on any path.
  try {
    if (result.health_status === 'error') throw new Error(result.health_reason ?? '');
    const before = calculateHealthScore(...scored.before, { persistHistory: false }).overall;
    result.health_score_before = typeof before === 'number' && Number.isFinite(before) ? before : null;
    result.health_reason = 'No faithful scored after-state is available';
    if (scored.after) {
      const after = calculateHealthScore(...scored.after, { persistHistory: false }).overall;
      result.health_score_after = typeof after === 'number' && Number.isFinite(after) ? after : null;
      if (result.health_score_before !== null && result.health_score_after !== null && Number.isFinite(result.health_score_after - result.health_score_before)) {
        result.health_score_delta = result.health_score_after - result.health_score_before;
        result.health_status = 'computed'; result.health_reason = null;
      } else result.health_reason = 'Before or after graph has no finite health score';
    }
  } catch (error) {
    result.health_score_before = result.health_score_after = result.health_score_delta = null;
    result.health_status = 'error'; result.health_reason = failureReason('health scorer', error);
  } finally {
    if (workspace) {
      try { workspace.remove(); }
      catch (error) {
        result.health_score_before = result.health_score_after = result.health_score_delta = null;
        result.health_status = 'error'; result.health_reason = failureReason('health workspace cleanup', error);
      }
    }
  }

  try {
    const targets = paths.filter(file => isSourceFile(basename(file)));
    const missing = targets.length ? targets.find(file => !existsSync(resolve(root, file)) || !getParserForFile(file)) : paths[0];
    if (missing !== undefined) result.security_reason = `No parseable on-disk security target: ${missing}`;
    else {
      // One file is scanned alone. Several are taken from one scan of the project, not one scan each.
      const scan = await scanSecurity(root, ctx.graph, targets.length === 1 ? { target: targets[0], graphAware: true } : { graphAware: true, dependencyAudit: false });
      if (!scan || !Array.isArray(scan.findings) || scan.filesScanned === 0) result.security_reason = `Security scan unavailable for ${targets.join(', ')}`;
      else {
        result.security_findings = scan.findings.map(f => ({ severity: f.severity || 'low', description: f.description || f.title || '', file: canonicalPath(f.file || targets[0], root), line: typeof f.line === 'number' && Number.isInteger(f.line) && f.line >= 0 ? f.line : 0 }))
          .filter(finding => targets.length === 1 || targets.includes(finding.file));
        result.security_status = 'computed'; result.security_reason = null;
      }
    }
  } catch (error) {
    result.security_findings = null; result.security_status = 'error'; result.security_reason = failureReason('security scan', error);
  }
  if (result.health_status !== 'computed') result.warnings.push(`Health ${result.health_status}: ${result.health_reason}`);
  if (result.security_status !== 'computed') result.warnings.push(`Security ${result.security_status}: ${result.security_reason}`);
  return finish(result);
}
