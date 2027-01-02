import { readdirSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import type { FileChange } from './change-set.js';

const SCRIPT_ENDING = /^\.(?:(?:d|ios|android|native|web)\.)?(?:[cm]?[jt]sx?|json|node|vue|svelte|astro)$/;
/** Stubs and compiled modules, such as `fast.cpython-312-x86_64-linux-gnu.so`. */
const PYTHON_ENDING = /^\.(?:(?:[\w-]+\.)?(?:so|pyd)|pyi|pyx|pxd)$/;

/**
 * Finds files that an import can mean although Depwire does not link to them: another ending, a folder
 * with an index file or a `package.json`, a type file, a compiled module, or a name with `?raw` behind it.
 */
export function findOtherForms(root: string, changes: FileChange[]): (specifier: string, file: string) => boolean {
  const added = new Set(changes.flatMap(change => change.to ?? []));
  const gone = new Set(changes.flatMap(change => change.from !== null && !added.has(change.from) ? change.from : []));
  const folders = new Map<string, string[]>();
  const entriesOf = (folder: string): string[] => {
    if (!folders.has(folder)) {
      let onDisk: string[] = [];
      try { onDisk = readdirSync(resolve(root, folder)); } catch { /* no such folder */ }
      const names = new Set(onDisk.filter(name => !gone.has(posix.join(folder, name))));
      for (const path of added) if (posix.dirname(path) === posix.normalize(folder || '.')) names.add(posix.basename(path));
      folders.set(folder, [...names]);
    }
    return folders.get(folder)!;
  };
  const has = (path: string, ending: RegExp): boolean => {
    const [folder, name] = [posix.dirname(path), posix.basename(path)];
    return entriesOf(folder).some(entry => entry.startsWith(name) && ending.test(entry.slice(name.length)));
  };
  return (specifier, file) => {
    const here = posix.dirname(file);
    if (file.endsWith('.py')) {
      const dots = /^\.*/.exec(specifier)![0].length;
      const path = specifier.slice(dots).replaceAll('.', '/');
      if (!path) return false;
      if (dots) return has(posix.join(here, '../'.repeat(dots - 1), path), PYTHON_ENDING);
      const starts = ['.', 'src'];
      for (let folder = here; folder !== '.' && folder !== '/'; folder = posix.dirname(folder)) starts.push(folder);
      return starts.some(start => has(posix.join(start, path), PYTHON_ENDING));
    }
    const plain = specifier.replace(/[?#].*$/, '');
    const path = posix.join(here, plain).replace(/\/$/, '');
    if (path.startsWith('..')) return false;
    const inFolder = entriesOf(path);
    return (plain !== specifier && entriesOf(posix.dirname(path)).includes(posix.basename(path)))
      || has(path, SCRIPT_ENDING) || has(path.replace(/\.[cm]?[jt]sx?$/, ''), SCRIPT_ENDING)
      || inFolder.includes('package.json') || inFolder.some(entry => entry.startsWith('index') && SCRIPT_ENDING.test(entry.slice(5)));
  };
}
