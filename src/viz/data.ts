import { DirectedGraph } from 'graphology';
import { basename } from 'path';
import { getCrossFileEdges, getFileSummary } from '../graph/queries.js';
import { countGraphSymbols } from '../graph/counts.js';
import type { VizData, VizFile, VizArc } from './types.js';
import { compareCanonical } from '../graph/order.js';

export function prepareVizData(graph: DirectedGraph, projectRoot: string): VizData {
  const fileSummary = getFileSummary(graph);
  const crossFileEdges = getCrossFileEdges(graph);
  
  // Build files array
  const files: VizFile[] = fileSummary.map(f => ({
    path: f.filePath,
    directory: f.filePath.includes('/') ? f.filePath.substring(0, f.filePath.lastIndexOf('/')) : '.',
    symbolCount: f.symbolCount,
    incomingCount: f.incomingRefs,
    outgoingCount: f.outgoingRefs,
  }));
  
  // Sort files by directory then by filename
  files.sort((a, b) => {
    if (a.directory !== b.directory) {
      return compareCanonical(a.directory, b.directory);
    }
    return compareCanonical(a.path, b.path);
  });
  
  // Aggregate edges at file level
  const arcMap = new Map<string, VizArc>();
  
  for (const edge of crossFileEdges) {
    const key = `${edge.sourceFile}::${edge.targetFile}`;
    
    if (arcMap.has(key)) {
      const arc = arcMap.get(key)!;
      arc.edgeCount++;
      if (!arc.edgeKinds.includes(edge.kind)) {
        arc.edgeKinds.push(edge.kind);
      }
      // Mark as cross-language if any edge has crossLanguage attribute
      if (edge.crossLanguage) {
        arc.crossLanguage = true;
        arc.edgeType = edge.edgeType || arc.edgeType;
      }
    } else {
      arcMap.set(key, {
        sourceFile: edge.sourceFile,
        targetFile: edge.targetFile,
        edgeCount: 1,
        edgeKinds: [edge.kind],
        crossLanguage: edge.crossLanguage || false,
        edgeType: edge.edgeType,
      });
    }
  }
  
  const arcs = Array.from(arcMap.values());
  
  // Get project name from path
  const projectName = basename(projectRoot);
  
  return {
    files,
    arcs,
    stats: {
      totalFiles: files.length,
      totalSymbols: countGraphSymbols(graph),
      totalEdges: graph.size,
      totalCrossFileEdges: arcs.reduce((sum, arc) => sum + arc.edgeCount, 0),
    },
    projectName,
  };
}
