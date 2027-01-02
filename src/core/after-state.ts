import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { affectsGraph } from '../parser/inputs.js';
import { isSkippedEntry, isSourceFile } from '../utils/files.js';

/** Never part of an answer: version history, Depwire's own cache, and installed packages. */
const LEFT_OUT = new Set(['.git', '.depwire', 'node_modules']);

const HOLDER = 'depwire-verify-';
const LEFTOVER_AGE = 10 * 60 * 1000;
/** Settings above the project, such as a shared tsconfig.json or a go.mod, are found up to here. */
const PARENTS = 4;

export interface Workspace { root: string; remove: () => void }

/** Removes the copies of runs that were stopped halfway, as with Ctrl-C. A copy belongs to the process in its name. */
function removeLeftovers(): void {
  let entries: string[];
  try { entries = readdirSync(tmpdir()); } catch { return; }
  for (const entry of entries) {
    const owner = Number(/^depwire-verify-(\d+)-/.exec(entry)?.[1]);
    if (!owner || owner === process.pid) continue;
    try { process.kill(owner, 0); continue; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
    try {
      const path = join(tmpdir(), entry);
      // The process may run elsewhere, such as in a container that shares this folder.
      if (Date.now() - lstatSync(path).mtimeMs > LEFTOVER_AGE) rmSync(path, { recursive: true, force: true });
    } catch { /* another run took it, or it belongs to someone else */ }
  }
}

/**
 * A copy of the project in a temporary folder, with some files replaced (or left out, when the text
 * is null). Files that are not replaced are linked where the system allows it, and nothing writes to
 * them. The folder keeps its name, because some languages name a project after its folder.
 */
export function copyProject(root: string, replaced: Map<string, string | null>): Workspace {
  removeLeftovers();
  const holder = mkdtempSync(join(tmpdir(), `${HOLDER}${process.pid}-`));
  const parents: string[] = [];
  for (let at = dirname(resolve(root)); parents.length < PARENTS && dirname(at) !== at; at = dirname(at)) parents.unshift(at);
  const target = join(holder, ...parents.map(parent => basename(parent)), basename(resolve(root)) || 'project');
  const remove = () => rmSync(holder, { recursive: true, force: true });
  const inside = (folder: string) => [...replaced.keys()].some(path => path.startsWith(`${folder}/`));
  let canLink = true;
  let canPoint = true;
  const point = (from: string, to: string, kind: 'junction' | 'file'): boolean => {
    if (!canPoint && kind === 'file') return false;
    try { symlinkSync(from, to, kind); return true; } catch { if (kind === 'file') canPoint = false; return false; }
  };
  const copy = (folder: string) => {
    const source = join(root, folder);
    mkdirSync(join(target, folder), { recursive: true });
    for (const entry of readdirSync(source)) {
      const path = folder ? `${folder}/${entry}` : entry;
      if (LEFT_OUT.has(entry) || replaced.has(path)) continue;
      const from = resolve(source, entry);
      const to = join(target, path);
      const stats = lstatSync(from);
      if (stats.isSymbolicLink()) {
        try { symlinkSync(readlinkSync(from), to); } catch { /* links are never analysed */ }
      } else if (stats.isDirectory()) {
        if (!isSkippedEntry(entry) || inside(path) || !point(from, to, 'junction')) copy(path);
      } else if (stats.isFile()) {
        if (!isSourceFile(entry) && point(from, to, 'file')) continue;
        if (canLink) { try { linkSync(from, to); continue; } catch { canLink = false; } }
        copyFileSync(from, to, constants.COPYFILE_FICLONE);
      }
    }
  };
  /** What stands beside the project and the folders around it can be looked at too, as links. */
  const copyAround = () => {
    let to = holder;
    parents.forEach((parent, index) => {
      mkdirSync(to = join(to, basename(parent)), { recursive: true });
      let entries;
      try { entries = readdirSync(parent, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (entry.name === basename(parents[index + 1] ?? resolve(root)) || entry.name.startsWith('.') || entry.name.startsWith(HOLDER) || LEFT_OUT.has(entry.name)) continue;
        const from = join(parent, entry.name);
        if (entry.isDirectory()) point(from, join(to, entry.name), 'junction');
        else if (entry.isFile() && affectsGraph(entry.name) && !isSourceFile(entry.name) && !point(from, join(to, entry.name), 'file')) copyFileSync(from, join(to, entry.name));
      }
    });
  };
  try {
    copyAround();
    copy('');
    for (const [path, text] of replaced) {
      if (text === null) continue;
      mkdirSync(dirname(join(target, path)), { recursive: true });
      writeFileSync(join(target, path), text);
    }
  } catch (error) { remove(); throw error; }
  return { root: target, remove };
}
