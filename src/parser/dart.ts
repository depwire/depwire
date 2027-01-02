import { withSyntaxNotApplicable } from './syntax-errors.js';
import { canonicalPath } from '../graph/paths.js';
import { SymbolNode, SymbolEdge, ParsedFile, LanguageParser } from './types.js';
import { dirname, join, extname, resolve, basename } from 'path';
import { existsSync, readFileSync } from 'fs';
import { readDartDeclarations } from './dart-declarations.js';

/**
 * Dart Language Parser, without tree-sitter (there is no WASM grammar for Dart here).
 * dart-declarations.ts finds the declarations.
 * 
 * Dart is Google's language for Flutter mobile/web/desktop, server-side apps,
 * and the broader Google ecosystem. Uses .dart file extension.
 * Supports: class, mixin, extension, enum, sealed class, abstract class,
 * functions, constructors, imports/exports/part/library directives,
 * generic types, records, async/await, Flutter widgets, and call edges.
 */

interface Context {
  filePath: string;
  projectRoot: string;
  sourceCode: string;
  symbols: SymbolNode[];
  edges: SymbolEdge[];
  currentScope: string[];
  currentClass: string | null;
  imports: Map<string, string>;
}

function parseDartFileUnchecked(
  filePath: string,
  sourceCode: string,
  projectRoot: string
): ParsedFile {
  folders.clear();
  // Handle pubspec.yaml (dependency manifest)
  if (basename(filePath) === 'pubspec.yaml') {
    return parsePubspec(filePath, sourceCode, projectRoot);
  }

  const context: Context = {
    filePath,
    projectRoot,
    sourceCode,
    symbols: [],
    edges: [],
    currentScope: [],
    currentClass: null,
    imports: new Map(),
  };

  sourceCode.split('\n').forEach((line, index) => {
    if (/^\s*(?:import|export|part|library)\b/.test(line)) processDirectives(line.trim(), index + 1, context);
  });
  context.symbols.push(...readDartDeclarations(sourceCode, filePath));

  return {
    filePath,
    symbols: context.symbols,
    edges: context.edges,
  };
}

// ─── Directives ───────────────────────────────────────────────

function processDirectives(line: string, lineNum: number, context: Context): void {
  // import 'package:...'; or import '...' as ...; or import '...' show/hide ...;
  const importMatch = line.match(/^import\s+['"]([^'"]+)['"]\s*(?:as\s+(\w+))?\s*(?:show|hide)?/);
  if (importMatch) {
    const importPath = importMatch[1];
    const alias = importMatch[2];
    const symbolId = `${context.filePath}::import:${importPath}`;

    context.symbols.push({
      id: symbolId,
      name: importPath,
      kind: 'import',
      filePath: context.filePath,
      startLine: lineNum,
      endLine: lineNum,
      exported: false,
    });

    // Resolve relative imports
    if (!importPath.startsWith('dart:')) {
      const resolvedPath = resolveDartImport(importPath, context.filePath, context.projectRoot);
      if (resolvedPath) {
        context.edges.push({
          source: `${context.filePath}::__file__`,
          target: `${resolvedPath}::__file__`,
          kind: 'imports',
          filePath: context.filePath,
          line: lineNum,
        });
      }
    }

    if (alias) {
      context.imports.set(alias, importPath);
    }
    return;
  }

  // export 'path';
  const exportMatch = line.match(/^export\s+['"]([^'"]+)['"]/);
  if (exportMatch) {
    const exportPath = exportMatch[1];
    context.symbols.push({
      id: `${context.filePath}::export:${exportPath}`,
      name: exportPath,
      kind: 'import',
      filePath: context.filePath,
      startLine: lineNum,
      endLine: lineNum,
      exported: true,
    });

    if (!exportPath.startsWith('dart:')) {
      const resolvedPath = resolveDartImport(exportPath, context.filePath, context.projectRoot);
      if (resolvedPath) {
        context.edges.push({
          source: `${context.filePath}::__file__`,
          target: `${resolvedPath}::__file__`,
          kind: 'imports',
          filePath: context.filePath,
          line: lineNum,
        });
      }
    }
    return;
  }

  // part 'file.dart';
  const partMatch = line.match(/^part\s+['"]([^'"]+)['"]/);
  if (partMatch) {
    const partPath = partMatch[1];
    context.symbols.push({
      id: `${context.filePath}::part:${partPath}`,
      name: partPath,
      kind: 'import',
      filePath: context.filePath,
      startLine: lineNum,
      endLine: lineNum,
      exported: false,
    });

    const resolvedPath = resolveDartImport(partPath, context.filePath, context.projectRoot);
    if (resolvedPath) {
      context.edges.push({
        source: `${context.filePath}::__file__`,
        target: `${resolvedPath}::__file__`,
        kind: 'imports',
        filePath: context.filePath,
        line: lineNum,
      });
    }
    return;
  }

  // part of 'file.dart'; or part of library_name;
  const partOfMatch = line.match(/^part\s+of\s+(?:['"]([^'"]+)['"]|(\w+))/);
  if (partOfMatch) {
    const partOfTarget = partOfMatch[1] || partOfMatch[2];
    context.symbols.push({
      id: `${context.filePath}::partOf:${partOfTarget}`,
      name: partOfTarget,
      kind: 'import',
      filePath: context.filePath,
      startLine: lineNum,
      endLine: lineNum,
      exported: false,
    });
    return;
  }

  // library name;
  const libraryMatch = line.match(/^library\s+(\w[\w.]*)\s*;/);
  if (libraryMatch) {
    context.symbols.push({
      id: `${context.filePath}::library:${libraryMatch[1]}`,
      name: libraryMatch[1],
      kind: 'module',
      filePath: context.filePath,
      startLine: lineNum,
      endLine: lineNum,
      exported: true,
    });
    return;
  }
}

// ─── Classes ──────────────────────────────────────────────────

// ─── Pubspec.yaml parsing ─────────────────────────────────────

function parsePubspec(
  filePath: string,
  sourceCode: string,
  projectRoot: string
): ParsedFile {
  const symbols: SymbolNode[] = [];
  const edges: SymbolEdge[] = [];
  const lines = sourceCode.split('\n');

  // Extract project name
  const nameMatch = sourceCode.match(/^name:\s*(\w+)/m);
  const projectName = nameMatch ? nameMatch[1] : 'pubspec';

  symbols.push({
    id: `${filePath}::${projectName}`,
    name: projectName,
    kind: 'module',
    filePath,
    startLine: 1,
    endLine: lines.length,
    exported: true,
  });

  // Extract dependencies
  let inDependencies = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    if (/^(?:dependencies|dev_dependencies|dependency_overrides)\s*:/.test(line)) {
      inDependencies = true;
      continue;
    }

    if (inDependencies && /^\S/.test(line)) {
      inDependencies = false;
    }

    if (inDependencies) {
      const depMatch = line.match(/^\s{2}(\w[\w_-]*):/);
      if (depMatch) {
        symbols.push({
          id: `${filePath}::dep:${depMatch[1]}`,
          name: depMatch[1],
          kind: 'import',
          filePath,
          startLine: lineNum,
          endLine: lineNum,
          exported: false,
        });
      }
    }
  }

  return { filePath, symbols, edges };
}

// ─── Helpers ──────────────────────────────────────────────────

/** What `packageFolder` found for the file that is being read. */
const folders = new Map<string, string | null>();

/** The folder of a package of this project: the nearest one up, or one beside or below those. */
function packageFolder(name: string, from: string, projectRoot: string): string | null {
  for (let dir = from; ; dir = dirname(dir)) {
    if (packageName(dir) === name) return dir;
    for (const near of [join(dir, name), join(dir, 'packages', name), join(dir, 'pkgs', name)]) if (packageName(near) === name) return near;
    if (dir === projectRoot || dirname(dir) === dir || !dir.startsWith(projectRoot)) return null;
  }
}

function packageName(folder: string): string | undefined {
  const file = join(folder, 'pubspec.yaml');
  if (!existsSync(file)) return undefined;
  return /^name:\s*['"]?(\w+)/m.exec(readFileSync(file, 'utf8'))?.[1];
}

function resolveDartImport(importPath: string, currentFile: string, projectRoot: string): string | null {
  const dir = dirname(join(projectRoot, currentFile));
  const inPackage = /^package:([^/]+)\/(.+)$/.exec(importPath);
  if (inPackage) {
    if (!folders.has(inPackage[1])) folders.set(inPackage[1], packageFolder(inPackage[1], dir, projectRoot));
    const folder = folders.get(inPackage[1]);
    const target = folder && join(folder, 'lib', inPackage[2]);
    return target && existsSync(target) ? canonicalPath(target, projectRoot) : null;
  }
  const candidate = join(dir, importPath);
  if (existsSync(candidate)) {
    return canonicalPath(candidate, projectRoot);
  }

  // Try lib/ directory
  const libCandidate = join(projectRoot, 'lib', importPath);
  if (existsSync(libCandidate)) {
    return canonicalPath(libCandidate, projectRoot);
  }

  return null;
}

// Export as LanguageParser interface
export const dartParser: LanguageParser = {
  name: 'dart',
  extensions: ['.dart', 'pubspec.yaml'],
  parseFile: parseDartFile,
};

export function parseDartFile(filePath: string, sourceCode: string, projectRoot: string): ParsedFile {
  return withSyntaxNotApplicable(parseDartFileUnchecked(filePath, sourceCode, projectRoot));
}
