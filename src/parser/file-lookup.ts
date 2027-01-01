import { statSync } from 'fs';

type Found = 'file' | 'folder' | undefined;

let known: Map<string, Found> | undefined;
let answers: Map<string, string | null> | undefined;
let readers = 0;

/**
 * Remembers what is on the disk while a project is read, because every import of every file asks
 * for the same few places. Nothing is kept afterwards, so a later read sees new files.
 */
export async function rememberLookups<T>(read: () => Promise<T>): Promise<T> {
  known = new Map();
  answers = new Map();
  readers++;
  try {
    return await read();
  } finally {
    if (--readers === 0) known = answers = undefined;
  }
}

function lookUp(path: string): Found {
  if (known?.has(path)) return known.get(path);
  const stats = statSync(path, { throwIfNoEntry: false });
  const found: Found = stats?.isFile() ? 'file' : stats?.isDirectory() ? 'folder' : undefined;
  known?.set(path, found);
  return found;
}

/** Remembers a path that was worked out from lookups, for as long as the lookups themselves. */
export function rememberPath(key: string, find: () => string | null): string | null {
  const answer = answers?.get(key);
  if (answer !== undefined) return answer;
  const found = find();
  answers?.set(key, found);
  return found;
}

export const isFile = (path: string): boolean => lookUp(path) === 'file';
export const isFolder = (path: string): boolean => lookUp(path) === 'folder';
