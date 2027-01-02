import { parseProject, type ParseMemory, type ParseProjectResult, type SkippedFile } from '../parser/index.js';
import { discoverJvmModuleRoots } from '../parser/jvm-modules.js';
import { initParser } from '../parser/wasm-init.js';
import { scanDirectory } from '../utils/files.js';
import { canonicalPath } from '../graph/paths.js';

const memories = new WeakMap<ParseProjectResult, ParseMemory>();

/** verify-change contract §2: inspect failures/coverage before accepting a loaded graph. */
export async function parseVerifyProject(projectRoot: string, options?: { exclude?: string[]; like?: readonly unknown[] }) {
  const discovered = scanDirectory(projectRoot);
  await initParser(); // parseProject can swallow initialization failure on an empty directory.
  const jvm = discoverJvmModuleRoots(projectRoot);
  if (jvm.errors.length) throw new Error(`JVM discovery: ${jvm.errors.map(e => `${e.path}: ${e.reason}`).join('; ')}`);
  // `like` is an earlier read of almost the same project; files that are the same are not read again.
  const memory: ParseMemory = new Map(memories.get(options?.like as ParseProjectResult));
  const parsed = await parseProject(projectRoot, { useCache: false, exclude: options?.exclude, memory });
  memories.set(parsed, memory);
  if (parsed.errorFiles.length) throw new Error(`Project parse: ${parsed.errorFiles.map(e => `${e.path}: ${e.reason}`).join('; ')}`);
  const found = new Set(parsed.map(f => canonicalPath(f.filePath, projectRoot)));
  // pubspec.lock and renv.lock only pin versions, so there is nothing in them to read.
  const unparsedFiles = discovered.filter(f => !found.has(f) && !f.endsWith('.lock'));
  const skippedFiles = parsed.skippedFiles.filter(skip => !skip.file.endsWith('.lock')).map(skip => ({ file: canonicalPath(skip.file, projectRoot), reason: skip.reason }));
  return { parsed, unparsedFiles, skippedFiles, sourceCoverage: unparsedFiles.length ? 'partial' as const : 'complete' as const };
}
export type { SkippedFile };
