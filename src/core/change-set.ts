import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalPath, isWithinRoot } from '../graph/paths.js';

interface Hunk { start: number; newStart: number; lines: string[]; line: number }
interface FilePatch { from: string | null; to: string | null; hunks: Hunk[]; binary: boolean }

/** One file before and after a change. A null path or text means that the file does not exist. */
export interface FileChange {
  from: string | null;
  to: string | null;
  before: string | null;
  after: string | null;
  /** The change gives no text to judge. */
  binary: boolean;
}
export interface ChangeSet {
  changes: FileChange[];
  /** The files on disk already hold the change. */
  applied: boolean;
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** Git writes a name with special characters in quotes, with its bytes as octal numbers. */
function readQuoted(text: string): { name: string; length: number } | null {
  const bytes: number[] = [];
  for (let i = 1; i < text.length; i++) {
    if (text[i] === '"') return { name: Buffer.from(bytes).toString('utf8'), length: i + 1 };
    if (text[i] !== '\\') { bytes.push(...Buffer.from(String.fromCodePoint(text.codePointAt(i)!))); if (text.codePointAt(i)! > 0xffff) i++; continue; }
    const octal = /^[0-3][0-7]{2}/.exec(text.slice(i + 1));
    if (octal) { bytes.push(parseInt(octal[0], 8)); i += 3; }
    else if (text[i + 1] in ESCAPES) bytes.push(ESCAPES[text[++i]]);
    else return null;
  }
  return null;
}

/** The two names of a `diff --git` line. Only names that are equal on both sides can be read without quotes. */
function headerNames(line: string): [string, string] | null {
  const rest = line.slice('diff --git '.length);
  if (rest.includes('"')) {
    const first = rest.startsWith('"') ? readQuoted(rest) : { name: rest.slice(0, rest.indexOf(' "')), length: rest.indexOf(' "') };
    if (!first) return null;
    const tail = rest.slice(first.length + 1);
    const second = tail.startsWith('"') ? readQuoted(tail)?.name : tail;
    return second ? [first.name, second] : null;
  }
  const half = (rest.length - 1) / 2;
  const names: [string, string] = [rest.slice(0, half), rest.slice(half + 1)];
  return rest[half] === ' ' && names[0].slice(2) === names[1].slice(2) ? names : null;
}

/** Reads a unified diff, and fails on anything that it does not understand. */
function readPatches(diff: string): FilePatch[] {
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  let i = 0;
  const fail = (): never => { throw new Error(`Malformed or unsupported unified diff near line ${i + 1}`); };
  const clean = (name: string): string => !name.trim() || name.includes('\0') ? fail() : canonicalPath(name);
  const strip = (name: string, side: 0 | 1): string => (side ? /^[bwi]\// : /^[aico]\//).test(name) ? clean(name.slice(2)) : fail();
  const unquote = (text: string): string => text.startsWith('"') ? readQuoted(text)?.name ?? fail() : text.includes('"') ? fail() : text;
  const marked = (line: string, side: 0 | 1) => {
    const text = line.slice(4);
    const name = text.startsWith('"') ? unquote(text) : unquote(text.split('\t')[0]);
    return name === '/dev/null' ? null : strip(name, side);
  };
  const patches: FilePatch[] = [];
  while (i < lines.length) {
    const patch: FilePatch = { from: null, to: null, hunks: [], binary: false };
    let complete = false;
    let renamed = false;
    if (lines[i].startsWith('diff --git ')) {
      const names = headerNames(lines[i++]);
      if (names) { patch.from = strip(names[0], 0); patch.to = strip(names[1], 1); }
      let created = false; let deleted = false;
      for (; i < lines.length; i++) {
        const line = lines[i];
        if (/^(?:index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?|(?:dis)?similarity index \d+%)$/.test(line)) continue;
        if (/^(?:old|new) mode \d+$/.test(line)) { complete = true; continue; }
        if (/^new file mode \d+$/.test(line)) { created = complete = true; continue; }
        if (/^deleted file mode \d+$/.test(line)) { deleted = complete = true; continue; }
        const move = /^rename (from|to) (.+)$/.exec(line);
        if (!move) break;
        renamed = complete = true;
        patch[move[1] as 'from' | 'to'] = clean(unquote(move[2]));
      }
      if (created) patch.from = null;
      if (deleted) patch.to = null;
      if (lines[i]?.startsWith('Binary files ') && lines[i].endsWith(' differ')) { i++; patch.binary = complete = true; }
      else if (lines[i] === 'GIT binary patch') {
        while (i < lines.length && !lines[i].startsWith('diff --git ')) i++;
        patch.binary = complete = true;
      }
      if (patch.from === null && patch.to === null && !lines[i]?.startsWith('--- ')) fail();
    }
    if (lines[i]?.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ') && !patch.binary) {
      const from = marked(lines[i++], 0);
      const to = marked(lines[i++], 1);
      if ((!from && !to) || (from && to && from !== to && !renamed)) fail();
      patch.from = from; patch.to = to;
      while (i < lines.length && lines[i].startsWith('@@')) {
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/.exec(lines[i++]) ?? fail();
        let oldCount = Number(m[2] ?? 1), newCount = Number(m[4] ?? 1);
        const start = Number(m[1]), newStart = Number(m[3]);
        if (![start, newStart, oldCount, newCount].every(Number.isSafeInteger) ||
            (oldCount > 0 && start === 0) || (newCount > 0 && newStart === 0) ||
            (oldCount === 0 && newCount === 0)) fail();
        if ((!from && oldCount !== 0) || (!to && newCount !== 0)) fail();
        const hunk: Hunk = { start, newStart, lines: [], line: i };
        while (i < lines.length && (oldCount > 0 || newCount > 0)) {
          const line = lines[i++];
          if (line === '\\ No newline at end of file') continue;
          if (line.startsWith(' ')) { oldCount--; newCount--; }
          else if (line.startsWith('-')) oldCount--;
          else if (line.startsWith('+')) newCount--;
          else fail();
          if (oldCount < 0 || newCount < 0) fail();
          hunk.lines.push(line);
        }
        if (oldCount || newCount) fail();
        if (lines[i] === '\\ No newline at end of file') i++;
        patch.hunks.push(hunk);
      }
      if (!patch.hunks.length) fail();
    } else if (!complete) fail();
    patches.push(patch);
  }
  if (!patches.length) fail();
  return patches;
}

/** Validates a unified diff and gives the files that it names. */
export function parseVerifyDiff(diff: string): string[] {
  return [...new Set(readPatches(diff).map(patch => (patch.to ?? patch.from)!))];
}

class DoesNotFit extends Error {}

/**
 * Applies the hunks as git does: at the named line, or at the nearest place with the same lines.
 * A hunk without lines after its change belongs at the end of the file, unless `loose`.
 */
function applyHunks(path: string, text: string, hunks: Hunk[], reverse: boolean, loose: boolean): string {
  const ending = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const closed = lines.at(-1) === '';
  if (closed) lines.pop();
  const [oldMark, newMark] = reverse ? ['+', '-'] : ['-', '+'];
  const hasContext = hunks.some(hunk => hunk.lines.some(line => line.startsWith(' ')));
  const result: string[] = [];
  let taken = 0;
  let drift = 0;
  for (const hunk of hunks) {
    const old = hunk.lines.filter(line => line[0] === ' ' || line[0] === oldMark).map(line => line.slice(1));
    const next = hunk.lines.filter(line => line[0] === ' ' || line[0] === newMark).map(line => line.slice(1));
    const start = reverse ? hunk.newStart : hunk.start;
    const wanted = (old.length ? start - 1 : start) + drift;
    const last = lines.length - old.length;
    const fits = (at: number) => at >= taken && at <= last && old.every((line, i) => lines[at + i] === line);
    const atStart = hasContext && !loose && start <= 1;
    const atEnd = hasContext && !loose && !hunk.lines.at(-1)?.startsWith(' ');
    let place = -1;
    if (!hasContext) place = fits(wanted) ? wanted : -1;
    else if (atStart || atEnd) { const at = atStart ? 0 : last; place = fits(at) && (!atEnd || at === last) ? at : -1; }
    else for (let away = 0; away <= lines.length && place < 0; away++) {
      if (fits(wanted + away)) place = wanted + away;
      else if (fits(wanted - away)) place = wanted - away;
    }
    if (place < 0) throw new DoesNotFit(`The diff does not fit ${path}: line ${start} is not what the diff expects`);
    result.push(...lines.slice(taken, place), ...next);
    taken = place + old.length;
    drift = place - (old.length ? start - 1 : start);
  }
  result.push(...lines.slice(taken));
  return result.length ? result.join(ending) + (closed || !text ? ending : '') : '';
}

/** Works out both texts of every file, in one direction, from what is on disk. */
function applyPatches(patches: FilePatch[], root: string, reverse: boolean, loose = false): FileChange[] {
  return patches.map(({ from, to, hunks, binary }) => {
    const [have, want] = reverse ? [to, from] : [from, to];
    const onDisk = (path: string) => existsSync(resolve(root, path));
    if (have !== null && !onDisk(have)) throw new DoesNotFit(`The diff does not fit: ${have} does not exist`);
    if (want !== null && want !== have && onDisk(want)) throw new DoesNotFit(`The diff does not fit: ${want} already exists`);
    if (binary) return { from, to, before: null, after: null, binary };
    const text = have === null ? '' : readFileSync(resolve(root, have), 'utf8');
    const changed = applyHunks((have ?? want)!, text, hunks, reverse, loose);
    if (want === null && changed !== '') throw new DoesNotFit(`The diff does not fit: it deletes ${have} but leaves text in it`);
    const [before, after] = reverse ? [changed, text] : [text, changed];
    return { from, to, before: from === null ? null : before, after: to === null ? null : after, binary };
  });
}

/** Reads a diff against the files on disk, whether or not they already hold the change. */
export function readDiff(diff: string, root: string): ChangeSet {
  const patches = readPatches(diff);
  const named = patches.flatMap(patch => [patch.from, patch.to].filter(path => path !== null));
  if (named.some(path => !isWithinRoot(resolve(root, path), resolve(root)))) throw new Error('Change path must be inside the project');
  for (const side of ['from', 'to'] as const) {
    const paths = patches.map(patch => patch[side]).filter(path => path !== null);
    if (new Set(paths).size !== paths.length) throw new Error('The diff names one file more than once');
  }
  let first: unknown;
  for (const [reverse, loose] of [[false, false], [true, false], [false, true]]) {
    try { return { changes: applyPatches(patches, root, reverse, loose), applied: reverse }; }
    catch (error) {
      if (!(error instanceof DoesNotFit)) throw error;
      first ??= error;
    }
  }
  throw first;
}

/** A replacement for one file. Empty content means that the file is deleted. */
export function readReplacement(path: string, content: string, root: string): ChangeSet {
  const full = resolve(root, path);
  const before = existsSync(full) ? readFileSync(full, 'utf8') : null;
  const after = content === '' ? null : content;
  return { applied: false, changes: [{ from: before === null ? null : path, to: after === null ? null : path, before, after, binary: false }] };
}
