import { formatCyclicGroups } from './cyclic-groups.js';
import { DirectedGraph } from 'graphology';
import { dirname } from 'path';
import { header, generatedBy, table, formatNumber, impactEmoji, codeBlock, unorderedList } from './templates.js';
import { analyzeDependencyPaths } from '../graph/dependency-paths.js';
import { countGraphSymbols, isCountableSymbol } from '../graph/counts.js';
import { compareCanonical, compareCounts } from '../graph/order.js';

/**
 * Generate DEPENDENCIES.md
 */
export function generateDependencies(
  graph: DirectedGraph,
  projectRoot: string,
  version: string
): string {
  let output = '';
  
  // Header
  const fileCount = getFileCount(graph);
  output += generatedBy(version, fileCount, countGraphSymbols(graph));
  
  output += header('Dependency Map');
  output += 'Complete dependency mapping showing what connects to what.\n\n';
  
  // 1. Module Dependency Matrix
  output += header('Module Dependency Matrix', 2);
  output += generateModuleDependencyMatrix(graph);
  
  // 2. High-Impact Symbols
  output += header('High-Impact Symbols', 2);
  output += generateHighImpactSymbols(graph);
  
  // 3. Isolated Files
  output += header('Isolated Files', 2);
  output += generateIsolatedFiles(graph);
  
  // 4. Most Connected File Pairs
  output += header('Most Connected File Pairs', 2);
  output += generateConnectedFilePairs(graph);

  output += header('Type References', 2);
  output += generateTypeReferences(graph);
  
  // 5. Dependency Chains
  output += header('Longest Dependency Chains', 2);
  output += generateDependencyChains(graph);
  
  // 6. Cyclic Dependency Groups
  output += header('Cyclic Dependency Groups (Detailed)', 2);
  output += generateCircularDependenciesDetailed(graph);
  
  return output;
}

function generateTypeReferences(graph: DirectedGraph): string {
  const rows: string[][] = [];
  graph.forEachEdge((_edge, attrs, source, target) => {
    if (attrs.kind !== 'references-type') return;
    const sourceAttrs = graph.getNodeAttributes(source);
    const targetAttrs = graph.getNodeAttributes(target);
    rows.push([
      `\`${sourceAttrs.name}\``,
      `\`${targetAttrs.name}\``,
      'type reference',
      `\`${attrs.filePath}:${attrs.line}\``,
    ]);
  });
  if (rows.length === 0) return 'No project-local type references detected.\n\n';
  rows.sort((a, b) => compareCanonical(a.join('\0'), b.join('\0')));
  return table(['Source', 'Target', 'Relationship', 'Location'], rows.slice(0, 100));
}

function getFileCount(graph: DirectedGraph): number {
  const files = new Set<string>();
  graph.forEachNode((node, attrs) => {
    files.add(attrs.filePath);
  });
  return files.size;
}

function generateModuleDependencyMatrix(graph: DirectedGraph): string {
  // Build directory-to-directory edges
  const dirEdges = new Map<string, Map<string, number>>();
  const allDirs = new Set<string>();
  
  graph.forEachEdge((edge, attrs, source, target) => {
    const sourceAttrs = graph.getNodeAttributes(source);
    const targetAttrs = graph.getNodeAttributes(target);
    
    if (sourceAttrs.filePath !== targetAttrs.filePath) {
      const sourceDir = getTopLevelDir(sourceAttrs.filePath);
      const targetDir = getTopLevelDir(targetAttrs.filePath);
      
      if (sourceDir && targetDir && sourceDir !== targetDir) {
        allDirs.add(sourceDir);
        allDirs.add(targetDir);
        
        if (!dirEdges.has(sourceDir)) {
          dirEdges.set(sourceDir, new Map());
        }
        
        const targetMap = dirEdges.get(sourceDir)!;
        targetMap.set(targetDir, (targetMap.get(targetDir) || 0) + 1);
      }
    }
  });
  
  if (allDirs.size === 0) {
    return 'No module structure detected (flat or single-directory project).\n\n';
  }
  
  // Calculate total edge count per directory
  const dirTotalEdges = new Map<string, number>();
  for (const [sourceDir, targets] of dirEdges.entries()) {
    let total = 0;
    for (const count of targets.values()) {
      total += count;
    }
    dirTotalEdges.set(sourceDir, total);
  }
  
  // Sort directories by total edge count and take top 15
  const sortedDirs = Array.from(allDirs)
    .sort((a, b) => (dirTotalEdges.get(b) || 0) - (dirTotalEdges.get(a) || 0) || compareCanonical(a, b))
    .slice(0, 15);
  
  if (sortedDirs.length === 0) {
    return 'No cross-module dependencies detected.\n\n';
  }
  
  // Build matrix table
  const headers = ['From / To', ...sortedDirs];
  const rows: string[][] = [];
  
  for (const sourceDir of sortedDirs) {
    const row: string[] = [sourceDir];
    
    for (const targetDir of sortedDirs) {
      if (sourceDir === targetDir) {
        row.push('-');
      } else {
        const count = dirEdges.get(sourceDir)?.get(targetDir) || 0;
        row.push(count > 0 ? count.toString() : '✗');
      }
    }
    
    rows.push(row);
  }
  
  return table(headers, rows);
}

/**
 * Get top-level directory (e.g., "src/parser/typescript.ts" -> "src/parser")
 * Filters out test fixtures and common non-source directories
 */
function getTopLevelDir(filePath: string): string | null {
  const parts = filePath.split('/');
  
  // Skip single-file projects
  if (parts.length < 2) {
    return null;
  }
  
  // For src/ structure with subdirectories, return src/subdirectory
  if (parts[0] === 'src' && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  
  // For src/ with file directly in src/, skip (e.g., src/index.ts)
  if (parts[0] === 'src' && parts.length === 2) {
    return null;
  }
  
  // For non-src structure, return first directory if not a test/fixture/example dir
  const firstDir = parts[0];
  if (firstDir.includes('test') || firstDir.includes('fixture') || 
      firstDir.includes('example') || firstDir.includes('__tests__') ||
      firstDir === 'node_modules' || firstDir === 'dist' || firstDir === 'build') {
    return null;
  }
  
  // Return first two levels for reasonable grouping
  if (parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  
  return parts[0];
}

function generateHighImpactSymbols(graph: DirectedGraph): string {
  const symbolImpact: Array<{
    name: string;
    filePath: string;
    kind: string;
    dependentCount: number;
  }> = [];
  
  graph.forEachNode((node, attrs) => {
    const inDegree = graph.inDegree(node);
    if (inDegree > 0 && isCountableSymbol(attrs.kind)) {
      symbolImpact.push({
        name: attrs.name,
        filePath: attrs.filePath,
        kind: attrs.kind,
        dependentCount: inDegree,
      });
    }
  });
  
  // Sort by dependent count descending
  symbolImpact.sort((a, b) => b.dependentCount - a.dependentCount
    || compareCanonical(a.filePath, b.filePath) || compareCanonical(a.name, b.name));
  
  const top = symbolImpact.slice(0, 15);
  
  if (top.length === 0) {
    return 'No high-impact symbols detected.\n\n';
  }
  
  const headers = ['Symbol', 'File', 'Kind', 'Dependents', 'Impact'];
  const rows = top.map(s => {
    const impact = s.dependentCount >= 20 ? `${impactEmoji(s.dependentCount)} Critical` :
                   s.dependentCount >= 10 ? `${impactEmoji(s.dependentCount)} High` :
                   s.dependentCount >= 5 ? `${impactEmoji(s.dependentCount)} Medium` :
                   `${impactEmoji(s.dependentCount)} Low`;
    
    return [
      `\`${s.name}\``,
      `\`${s.filePath}\``,
      s.kind,
      formatNumber(s.dependentCount),
      impact,
    ];
  });
  
  return table(headers, rows);
}

function generateIsolatedFiles(graph: DirectedGraph): string {
  const fileConnections = new Map<string, { incoming: number; outgoing: number }>();
  
  // Count connections per file
  graph.forEachNode((node, attrs) => {
    if (!fileConnections.has(attrs.filePath)) {
      fileConnections.set(attrs.filePath, { incoming: 0, outgoing: 0 });
    }
  });
  
  graph.forEachEdge((edge, attrs, source, target) => {
    const sourceAttrs = graph.getNodeAttributes(source);
    const targetAttrs = graph.getNodeAttributes(target);
    
    if (sourceAttrs.filePath !== targetAttrs.filePath) {
      const sourceConn = fileConnections.get(sourceAttrs.filePath);
      const targetConn = fileConnections.get(targetAttrs.filePath);
      
      if (sourceConn) sourceConn.outgoing++;
      if (targetConn) targetConn.incoming++;
    }
  });
  
  // Find isolated files (zero incoming edges)
  const isolated: string[] = [];
  
  for (const [file, conn] of fileConnections.entries()) {
    if (conn.incoming === 0) {
      isolated.push(file);
    }
  }
  
  if (isolated.length === 0) {
    return 'No isolated files detected. All files are connected.\n\n';
  }
  
  let output = `Found ${isolated.length} file${isolated.length === 1 ? '' : 's'} with no incoming dependencies:\n\n`;
  
  if (isolated.length <= 20) {
    output += unorderedList(isolated.map(f => `\`${f}\``));
  } else {
    output += unorderedList(isolated.slice(0, 20).map(f => `\`${f}\``));
    output += `... and ${isolated.length - 20} more.\n\n`;
  }
  
  output += 'These files could be entry points, standalone scripts, or dead code.\n\n';
  
  return output;
}

function generateConnectedFilePairs(graph: DirectedGraph): string {
  const filePairEdges = new Map<string, number>();
  
  graph.forEachEdge((edge, attrs, source, target) => {
    const sourceAttrs = graph.getNodeAttributes(source);
    const targetAttrs = graph.getNodeAttributes(target);
    
    if (sourceAttrs.filePath !== targetAttrs.filePath) {
      const pair = [sourceAttrs.filePath, targetAttrs.filePath].sort(compareCanonical).join(' <-> ');
      filePairEdges.set(pair, (filePairEdges.get(pair) || 0) + 1);
    }
  });
  
  const pairs = Array.from(filePairEdges.entries())
    .sort(compareCounts)
    .slice(0, 10);
  
  if (pairs.length === 0) {
    return 'No cross-file dependencies detected.\n\n';
  }
  
  const headers = ['File 1', 'File 2', 'Edges'];
  const rows = pairs.map(([pair, count]) => {
    const [file1, file2] = pair.split(' <-> ');
    return [`\`${file1}\``, `\`${file2}\``, formatNumber(count)];
  });
  
  return table(headers, rows);
}

function generateDependencyChains(graph: DirectedGraph): string {
  const chains = analyzeDependencyPaths(graph, 5).paths;
  
  if (chains.length === 0) {
    return 'No significant dependency chains detected.\n\n';
  }
  
  let output = 'Cycles are collapsed into dependency clusters for ranking; displayed chains are expanded into real file-to-file dependency paths.\n\n';
  
  for (let i = 0; i < chains.length; i++) {
    const chain = chains[i];
    output += `**Chain ${i + 1}** (${chain.length} files):\n\n`;
    output += codeBlock(chain.join(' →\n'), '');
  }
  
  return output;
}

function generateCircularDependenciesDetailed(graph: DirectedGraph): string {
  return formatCyclicGroups(graph, 5);
}
