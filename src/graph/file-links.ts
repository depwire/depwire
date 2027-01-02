import type { DirectedGraph } from 'graphology';

const MEMBERS = new Set(['method', 'property']);
const pairKey = (from: string, to: string) => JSON.stringify([from, to]);

/** A decorator leads to what it decorates, but it is the decorated code that needs the decorator. */
export function neededBy(kind: unknown, from: string, to: string): [string, string] {
  return kind === 'decorates' ? [to, from] : [from, to];
}

/**
 * Which links show that one file needs another. Two kinds of link don't show it alone, and count only
 * when the file also names something else of the other file:
 * - a link to a method or property. A call can reach a class that fits an interface, a callback or a
 *   stand-in, and the caller needs the interface and not that file.
 * - a link to a name that stands for several files at once: a Go package, or a module or namespace that
 *   several files open. It names no single file.
 * A method of such a module does, when the file names the module too, as in `App.log()`.
 */
export function createFileNeed(graph: DirectedGraph): (kind: unknown, line: unknown, from: string, to: string) => boolean {
  const fileOf = (id: string) => graph.getNodeAttribute(id, 'filePath') as string;
  // The files behind each name that can stand for several files, per place that uses it.
  const behind = new Map<string, Set<string>>();
  const placeOf = (kind: unknown, line: unknown, source: string, target: string): string | null => {
    const file = fileOf(target);
    const targetKind = graph.getNodeAttribute(target, 'kind');
    const name = targetKind === 'file' ? (file.endsWith('.go') ? file.slice(0, file.lastIndexOf('/') + 1) : null)
      : targetKind === 'module' ? target.slice(target.indexOf('::')) : null;
    return name === null ? null : JSON.stringify([fileOf(source), kind, line ?? null, name]);
  };
  graph.forEachEdge((_id, attrs, from, to) => {
    const [source, target] = neededBy(attrs.kind, from, to);
    const place = placeOf(attrs.kind, attrs.line, source, target);
    if (place === null) return;
    const files = behind.get(place);
    if (files) files.add(fileOf(target)); else behind.set(place, new Set([fileOf(target)]));
  });
  // The modules that each file names, to see whose method it calls.
  const modules = new Set<string>();
  graph.forEachEdge((_id, attrs, from, to) => {
    const [source, target] = neededBy(attrs.kind, from, to);
    if (graph.getNodeAttribute(target, 'kind') === 'module') modules.add(pairKey(fileOf(source), target));
  });
  const weak = (kind: unknown, line: unknown, source: string, target: string) => {
    if (MEMBERS.has(graph.getNodeAttribute(target, 'kind'))) {
      const module = `${target.slice(0, target.indexOf('::'))}::${graph.getNodeAttribute(target, 'scope')}`;
      return !modules.has(pairKey(fileOf(source), module));
    }
    const place = placeOf(kind, line, source, target);
    return place !== null && (behind.get(place)?.size ?? 0) > 1;
  };
  const named = new Set<string>();
  graph.forEachEdge((_id, attrs, from, to) => {
    const [source, target] = neededBy(attrs.kind, from, to);
    const file = fileOf(source);
    // Python code that names a class only for the type checker does not load its file.
    if (attrs.kind === 'references-type' && file.endsWith('.py')) return;
    if (!weak(attrs.kind, attrs.line, source, target)) named.add(pairKey(file, fileOf(target)));
  });
  return (kind, line, source, target) => !weak(kind, line, source, target) || named.has(pairKey(fileOf(source), fileOf(target)));
}
