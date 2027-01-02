/** recon/VERIFY-CHANGE-VERDICT-CONTRACT.md, addendum 10: the verdict judges the code after the change. */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { copyProject } from '../src/core/after-state.js';
import { buildGraph } from '../src/graph/index.js';
import { parseVerifyProject } from '../src/core/verify-change-project.js';
import { verifyChange, type VerifyChangeInput } from '../src/core/verify-change.js';

type Files = Record<string, string | null>;
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function write(root: string, files: Files) {
  for (const [name, content] of Object.entries(files)) {
    if (content === null) { rmSync(join(root, name)); continue; }
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
}
function project(files: Files): string {
  const root = mkdtempSync(join(tmpdir(), 'after-state-'));
  roots.push(root);
  write(root, files);
  return root;
}
async function verify(root: string, input: VerifyChangeInput) {
  const { parsed, ...coverage } = await parseVerifyProject(root);
  return verifyChange(input, { graph: buildGraph(parsed, root), projectRoot: root, parsedFiles: parsed, ...coverage });
}
const git = (root: string, ...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' });
/** A real diff from git, with the files left as they were before it. */
function diffOf(root: string, change: () => void, ...options: string[]): string {
  git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'a');
  change();
  git(root, 'add', '-A');
  const diff = git(root, 'diff', '--cached', '-M', ...options);
  git(root, 'reset', '-q', '--hard');
  rmSync(join(root, '.git'), { recursive: true, force: true });
  return diff;
}
/** Judges the same change three ways: as a diff to apply, and as a diff that the files already hold. */
async function judge(files: Files, change: Files) {
  const root = project(files);
  const diff = diffOf(root, () => write(root, change));
  const result = await verify(root, { unified_diff: diff });
  write(root, change);
  const applied = await verify(root, { unified_diff: diff });
  expect({ ...applied, warnings: [], relevant_warnings: [], syntax_check: null, unrelated_context: null, security_findings: null, security_status: null, security_reason: null, affected_files: applied.affected_files })
    .toMatchObject({ safe: result.safe, risk_level: result.risk_level, broken_imports: result.broken_imports, health_score_before: result.health_score_before, health_score_after: result.health_score_after });
  expect(applied.warnings.join(' ')).toContain('already hold this diff');
  if (!result.safe) expect(result.broken_imports.length + result.warnings.filter(text => text.startsWith("Can't tell:")).length
    + ('newlyCyclicFiles' in result.cyclicGroupChanges ? result.cyclicGroupChanges.newlyCyclicFiles.length : 0), 'a reason').toBeGreaterThan(0);
  return result;
}
const lib = 'export function run(a: number) {\n  return a + 1;\n}\nexport function spare() { return 2; }\n';
const main = "import { run } from './lib.js';\nexport function main() {\n  return run(1);\n}\n";
const base: Files = { 'lib.ts': lib, 'main.ts': main };

describe('safe: nothing that stood before the change is broken', () => {
  it.each<[string, Files, Files]>([
    ['a comment', base, { 'lib.ts': `// a note\n${lib}` }],
    ['a new body', base, { 'lib.ts': lib.replace('a + 1', 'a + 2') }],
    ['a new function', base, { 'lib.ts': `${lib}export function more() { return 3; }\n` }],
    ['an unused function removed', base, { 'lib.ts': lib.replace(/export function spare.*\n/, '') }],
    ['a rename with its user', base, { 'lib.ts': lib.replace('run', 'go'), 'main.ts': main.replaceAll('run', 'go') }],
    ['a new parameter with its user', base, { 'lib.ts': lib.replace('a: number', 'a: number, b: number'), 'main.ts': main.replace('run(1)', 'run(1, 2)') }],
    ['a moved file with its user', base, { 'lib.ts': null, 'src/lib.ts': lib, 'main.ts': main.replace('./lib', './src/lib') }],
    ['a new file', base, { 'new.ts': "import { run } from './lib.js';\nexport const two = () => run(2);\n" }],
    ['a deleted file that nothing uses', { ...base, 'old.ts': 'export const old = 1;\n' }, { 'old.ts': null }],
    ['a deleted user', base, { 'main.ts': null }],
    ['a text file', { ...base, 'README.md': 'see `lib.ts`\n' }, { 'README.md': 'see it\n' }],
    ['a version number', { ...base, 'package.json': '{"name":"a","version":"1.0.0"}\n' }, { 'package.json': '{"name":"a","version":"1.0.1"}\n' }],
    ['a method moved to the base class', { 'a.ts': 'export class A {}\nexport class B extends A { go() { return 1; } }\n', 'main.ts': "import { B } from './a.js';\nexport const x = () => new B().go();\n" },
      { 'a.ts': 'export class A { go() { return 1; } }\nexport class B extends A {}\n' }],
    ['a Dart file in a project with a lock file', { 'pubspec.yaml': 'name: a\n', 'pubspec.lock': 'packages: {}\n', 'lib/a.dart': 'int go() => 1;\n' }, { 'lib/a.dart': 'int go() => 2;\n' }],
    ['a local variable replaced', { 'a.ts': 'export function go() {\n  let i = 0;\n  const fail = () => { throw new Error(`${i}`); };\n  while (i < 3) i++;\n  fail();\n}\n' },
      { 'a.ts': 'export function go() {\n  const fail = () => { throw new Error("i"); };\n  for (let i = 0; i < 3; i++) fail();\n}\n' }],
    ['a new optional parameter', base, { 'lib.ts': lib.replace('a: number', 'a: number, b?: number') }],
    ['data that no code names', { ...base, '.github/workflows/ci.yml': 'on: push\n' }, { '.github/workflows/ci.yml': 'on: pull_request\n' }],
    ['a stand-in in a test', { 'a.ts': 'export interface Store { read(): string }\nexport const show = (store: Store) => store.read();\n' },
      { 'a.test.ts': "import { show, type Store } from './a.js';\nconst store: Store = { read: () => 'x' };\nshow(store);\n" }],
    ['text with an ampersand in JSX', { 'a.tsx': 'export const A = () => <p>one</p>;\n' }, { 'a.tsx': 'export const A = () => <p>one & two</p>;\n' }],
    ['one of two objects that go to a package removed', { 'a.ts': "import { serve, stop } from 'pkg';\nstop({\n  go: () => 1,\n});\nserve({\n  go: () => 2,\n});\n" }, { 'a.ts': "import { serve, stop } from 'pkg';\nserve({\n  go: () => 2,\n});\n" }],
    ['a function moved behind the same import', { ...base, 'main.ts': main }, { 'lib.ts': "export { run } from './inner.js';\nexport function spare() { return 2; }\n", 'inner.ts': 'export function run(a: number) {\n  return a + 1;\n}\n' }],
  ])('%s', async (_name, files, change) => {
    const result = await judge(files, change);
    expect(result.warnings.filter(text => text.startsWith("Can't tell:"))).toEqual([]);
    expect(result).toMatchObject({ safe: true, risk_level: 'low', broken_imports: [], health_status: 'computed', error_reason: null });
  });
});

describe('high: a use is broken', () => {
  it.each<[string, Files, Files, string, string]>([
    ['a used function removed', base, { 'lib.ts': lib.slice(lib.indexOf('export function spare')) }, 'main.ts', 'run'],
    ['a used function renamed', base, { 'lib.ts': lib.replace('run', 'go') }, 'main.ts', 'run'],
    ['no longer exported', base, { 'lib.ts': lib.replace('export function run', 'function run') }, 'main.ts', 'run'],
    ['a used file moved', base, { 'lib.ts': null, 'src/lib.ts': lib }, 'main.ts', './lib.js'],
    ['a used file deleted with another change', base, { 'lib.ts': null, 'other.ts': 'export const o = 1;\n' }, 'main.ts', './lib.js'],
    ['a used method removed', { 'a.ts': 'export class A {\n  go() { return 1; }\n  stop() { return 2; }\n}\n', 'main.ts': "import { A } from './a.js';\nexport const x = () => new A().go();\n" },
      { 'a.ts': 'export class A {\n  stop() { return 2; }\n}\n' }, 'main.ts', 'go'],
    ['a new import of a file that does not exist', base, { 'main.ts': `import './gone.js';\n${main}` }, 'main.ts', './gone.js'],
    ['a helper removed but still called in the same file', { 'a.ts': 'function help() { return 1; }\nexport function run() { return help(); }\n' }, { 'a.ts': 'export function run() { return help(); }\n' }, 'a.ts', 'help'],
    ['a function renamed but still named in an object of the same file', { 'a.ts': 'export function parse() { return 1; }\nexport const parser = {\n  parse: parse,\n};\n' }, { 'a.ts': 'export function read() { return 1; }\nexport const parser = {\n  parse: parse,\n};\n' }, 'a.ts', 'parse'],
    ['a Python function removed', { 'lib.py': 'def run():\n    return 1\n\ndef spare():\n    return 2\n', 'main.py': 'from lib import run\n\ndef main():\n    return run()\n' },
      { 'lib.py': 'def spare():\n    return 2\n' }, 'main.py', 'run'],
    ['a Go function renamed', { 'go.mod': 'module a\n', 'a.go': 'package a\n\nfunc Run() int { return 1 }\n', 'b.go': 'package a\n\nfunc Main() int { return Run() }\n' },
      { 'a.go': 'package a\n\nfunc Go() int { return 1 }\n' }, 'b.go', 'Run'],
    ['a Java method removed', { 'A.java': 'public class A { public int go() { return 1; } public int stop() { return 2; } }\n', 'B.java': 'public class B { int x(A a) { return a.go(); } }\n' },
      { 'A.java': 'public class A { public int stop() { return 2; } }\n' }, 'B.java', 'go'],
  ])('%s', async (_name, files, change, file, symbol) => {
    const result = await judge(files, change);
    expect(result).toMatchObject({ safe: false, risk_level: 'high', error_reason: null });
    expect(result.broken_imports).toContainEqual(expect.objectContaining({ file, missing_symbol: symbol }));
  });

  it('a new cycle', async () => {
    const result = await judge(base, { 'lib.ts': `import { main } from './main.js';\n${lib.replace('a + 1', 'a + main()')}` });
    expect(result).toMatchObject({ safe: false, risk_level: 'high', broken_imports: [], cyclicGroupChanges: { newlyCyclicFiles: ['lib.ts', 'main.ts'] } });
  });
});

describe("medium: Depwire can't tell, and names the reason", () => {
  const shape = { 'a.ts': 'export interface Shape { a: string; b: string }\nexport const api = { go: 1, stop: 2 };\n', 'main.ts': "import { api, type Shape } from './a.js';\nexport const x = (s: Shape) => s.a + api.go;\n" };
  it.each<[string, Files, Files, string]>([
    ['a new parameter without its user', base, { 'lib.ts': lib.replace('a: number', 'a: number, b: number') }, 'run in lib.ts: its declaration changed, but not its use in main.ts'],
    ['no return value any more', base, { 'lib.ts': lib.replace('return a + 1', 'a + 1') }, 'run in lib.ts: it no longer returns a value, but not its use in main.ts'],
    ['a changed interface', shape, { 'a.ts': shape['a.ts'].replace('a: string', 'a: number') }, 'Shape in a.ts: its declaration changed, but not its use in main.ts'],
    ['a member that left an object', shape, { 'a.ts': shape['a.ts'].replace('go: 1, ', '') }, 'go left api in a.ts, and may be read in main.ts'],
    ['a constructor that asks for more', { 'a.ts': 'export class A {\n  constructor() {}\n}\n', 'main.ts': "import { A } from './a.js';\nexport const a = () => new A();\n" }, { 'a.ts': 'export class A {\n  constructor(name: string) {}\n}\n' }, 'constructor in a.ts: its declaration changed, but not its use in main.ts'],
    ['a method removed that may be used', { 'a.ts': 'export class A {\n  go() { return 1; }\n}\n', 'main.ts': "import './a.js';\nexport const x = (a: any) => a.go();\n" }, { 'a.ts': 'export class A {\n}\n' }, 'go in a.ts was removed, and may be used in main.ts'],
    ['data that code names', { ...base, 'main.ts': `${main}export const file = 'data/list.json';\n`, 'data/list.json': '[1]\n' }, { 'data/list.json': '[2]\n' }, 'data/list.json changed, and is named in main.ts'],
    ['an import from a build folder', base, { 'main.ts': `import './dist/x.js';\n${main}` }, './dist/x.js could not be resolved after the change in main.ts'],
    ['one of two classes behind an interface', { 'a.ts': 'export interface Store { read(): string }\nexport class One implements Store { read() { return "1"; } }\n', 'b.ts': 'import type { Store } from "./a.js";\nexport class Two implements Store { read() { return "2"; } }\n', 'main.ts': 'import type { Store } from "./a.js";\nexport const show = (store: Store) => store.read();\n' }, { 'b.ts': null }, 'read goes with b.ts, and main.ts calls a method with that name'],
    ['a renamed function of an object that goes to a package', { 'a.ts': "import { serve } from 'pkg';\nserve({\n  start: () => 1,\n  stop() { return 2; },\n});\n" }, { 'a.ts': "import { serve } from 'pkg';\nserve({\n  begin: () => 1,\n  stop() { return 2; },\n});\n" }, 'start left an object that may be used outside the project, in a.ts'],
    ['a deleted test with the only stand-in', { 'a.ts': 'export interface Store { read(): string }\nexport const show = (store: Store) => store.read();\n', 'a.test.ts': "import { show, type Store } from './a.js';\nconst store: Store = { read: () => 'x' };\nshow(store);\n" }, { 'a.test.ts': null }, 'read goes with a.test.ts, and a.ts calls a method with that name'],
    ['a file type that is not read', { ...base, 'App.vue': '<script>1</script>\n' }, { 'App.vue': '<script>2</script>\n' }, 'App.vue is not a file that Depwire reads'],
    ['settings', { ...base, 'package.json': '{"name":"a"}\n' }, { 'package.json': '{"name":"a","type":"module"}\n' }, 'package.json is not a file that Depwire reads'],
    ['a deleted picture that a page names', { ...base, 'logo.png': 'x\n', 'index.html': '<img src="logo.png">\n' }, { 'logo.png': null }, 'the path of logo.png is named in index.html'],
    ['a deleted Python module that a setting names', { 'app/tasks.py': 'def run():\n    return 1\n', 'keep.py': 'x = 1\n', 'pyproject.toml': '[project.scripts]\ngo = "app.tasks:run"\n' }, { 'app/tasks.py': null }, 'the path of app/tasks.py is named in pyproject.toml'],
  ])('%s', async (_name, files, change, reason) => {
    const result = await judge(files, change);
    expect(result).toMatchObject({ safe: false, risk_level: 'medium', broken_imports: [], error_reason: null });
    expect(result.warnings).toContain(`Can't tell: ${reason}`);
  });
});

describe('the input', () => {
  it('unchanged content is safe', async () => {
    expect(await verify(project(base), { file_path: 'lib.ts', new_content: lib })).toMatchObject({ safe: true, risk_level: 'low', health_score_delta: 0 });
  });
  it('settings above the project count after the change too', async () => {
    const top = project({ 'tsconfig.base.json': '{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["app/src/*"]}}}\n', 'app/tsconfig.json': '{"extends":"../tsconfig.base.json"}\n',
      'app/src/lib.ts': lib, 'app/src/main.ts': main.replace('./lib.js', '@app/lib') });
    expect(await verify(join(top, 'app'), { file_path: 'src/lib.ts', new_content: lib.replace('a + 1', 'a + 2') })).toMatchObject({ safe: true });
    expect(await verify(join(top, 'app'), { file_path: 'src/lib.ts', new_content: lib.replace('run', 'go') })).toMatchObject({ risk_level: 'high' });
  });
  it('a file and a diff with the same change give the same answer', async () => {
    const root = project(base);
    const text = lib.replace('run', 'go');
    const diff = diffOf(root, () => write(root, { 'lib.ts': text }));
    expect(await verify(root, { file_path: 'lib.ts', new_content: text })).toEqual(await verify(root, { unified_diff: diff }));
  });
  it('a deletion in a diff is the same as empty content', async () => {
    const root = project(base);
    const diff = diffOf(root, () => write(root, { 'lib.ts': null }));
    expect(await verify(root, { unified_diff: diff })).toEqual(await verify(root, { file_path: 'lib.ts', new_content: '' }));
  });
  it('names that git writes in quotes, and names with spaces', async () => {
    // Windows has no file names with a quotation mark.
    const name = process.platform === 'win32' ? 'größe a' : 'größe "a"';
    const files = { [`${name}.ts`]: lib, 'with space.ts': 'export const a = 1;\n', 'main.ts': `import { run } from './${name}.js';\nexport const x = () => run(1);\n` };
    const root = project(files);
    const diff = diffOf(root, () => write(root, { [`${name}.ts`]: lib.replace('run', 'go'), 'with space.ts': 'export const a = 2;\n' }));
    expect(diff).toContain('\\303\\266');
    const result = await verify(root, { unified_diff: diff });
    expect(result.error_reason).toBeNull();
    expect(result.affected_files).toEqual(expect.arrayContaining([`${name}.ts`, 'with space.ts']));
    expect(result.broken_imports.map(item => item.file)).toEqual(['main.ts']);
  });
  it('renames, mode changes, empty files and binary files', async () => {
    const root = project({ ...base, 'old.ts': 'export const old = 1;\n', 'logo.png': 'a\0b', 'run.sh': 'echo\n' });
    const diff = diffOf(root, () => {
      renameSync(join(root, 'old.ts'), join(root, 'ünew.ts'));
      writeFileSync(join(root, 'logo.png'), 'a\0c'); writeFileSync(join(root, 'icon.png'), 'd\0'); writeFileSync(join(root, 'empty.ts'), '');
      git(root, 'add', '-A'); git(root, 'update-index', '--chmod=+x', 'run.sh');
    });
    expect(diff).toContain('Binary files'); expect(diff).toContain('rename from');
    const result = await verify(root, { unified_diff: diff });
    expect(result).toMatchObject({ safe: true, risk_level: 'low', error_reason: null });
    expect((await verify(root, { unified_diff: diffOf(root, () => writeFileSync(join(root, 'logo.png'), 'z\0'), '--binary') })).safe).toBe(true);
  });
  it('binary content for a source file is not judged', async () => {
    const root = project(base);
    const diff = diffOf(root, () => writeFileSync(join(root, 'lib.ts'), 'a\0c'));
    const result = await verify(root, { unified_diff: diff });
    expect(result.risk_level).toBe('medium');
    expect(result.warnings.join(' ')).toContain('does not show the new content of lib.ts');
  });
  it('Windows line ends on disk', async () => {
    const root = project(base);
    const diff = diffOf(root, () => write(root, { 'lib.ts': lib.replace('run', 'go') }));
    write(root, { 'lib.ts': lib.replaceAll('\n', '\r\n') });
    expect((await verify(root, { unified_diff: diff })).broken_imports.map(item => item.missing_symbol)).toContain('run');
  });
  it('lines that moved since the diff was made, and text added at the end', async () => {
    const root = project(base);
    const diff = diffOf(root, () => write(root, { 'lib.ts': `${lib}export const end = 1;\n` }));
    write(root, { 'lib.ts': `// one\n// two\n${lib}` });
    expect(await verify(root, { unified_diff: diff })).toMatchObject({ safe: true });
    write(root, { 'lib.ts': `${lib}export const end = 1;\n` });
    expect((await verify(root, { unified_diff: diff })).warnings.join(' ')).toContain('already hold this diff');
  });
  it('a diff that fits neither way is an error that names the place', async () => {
    const root = project(base);
    const diff = diffOf(root, () => write(root, { 'lib.ts': lib.replace('run', 'go') }));
    write(root, { 'lib.ts': 'export const other = 1;\n' });
    const result = await verify(root, { unified_diff: diff });
    expect(result).toMatchObject({ safe: false, risk_level: 'error' });
    expect(result.error_reason).toContain('does not fit lib.ts: line 1');
  });
  it('an old syntax error is a reason, a new one is an error', async () => {
    const files = { ...base, 'bad.ts': 'export const a = 1;\nexport function broken( { !!!\n' };
    const old = await verify(project(files), { file_path: 'bad.ts', new_content: files['bad.ts'].replace('a = 1', 'a = 2') });
    expect(old).toMatchObject({ safe: false, risk_level: 'medium' });
    expect(old.warnings.join(' ')).toContain('as the file had before the change');
    expect((await verify(project(base), { file_path: 'lib.ts', new_content: files['bad.ts'] })).risk_level).toBe('error');
  });
  it('leaves the project and the temporary folder as they were', async () => {
    const root = project({ ...base, 'dist/out.js': 'x', 'asset.bin': 'b' });
    const before = readdirSync(tmpdir()).filter(name => name.startsWith('depwire-verify-'));
    await verify(root, { file_path: 'lib.ts', new_content: '' });
    await verify(root, { file_path: 'lib.ts', new_content: lib.replace('run', 'go') });
    await verify(root, { file_path: 'lib.ts', new_content: 'export function (' });
    expect(readdirSync(tmpdir()).filter(name => name.startsWith('depwire-verify-') && !before.includes(name))).toEqual([]);
    expect(readdirSync(root).filter(name => name !== '.depwire').sort()).toEqual(['asset.bin', 'dist', 'lib.ts', 'main.ts']);
    expect(readFileSync(join(root, 'lib.ts'), 'utf8')).toBe(lib);
    expect(existsSync(join(root, 'dist/out.js'))).toBe(true);
  });
});

interface Case { name: string; files: Files; path?: string; text?: string; diff?: string; risk: string; broken: string[]; notCovered?: true }
const cases: Case[] = JSON.parse(readFileSync(new URL('./fixtures/verify-change-cases.json', import.meta.url), 'utf8'));
describe('small changes in every language', () => {
  // `notCovered` marks real breaks that addendum 10 lists as not covered: a test that fails there may be good news.
  it.each(cases.map(item => [`${item.name}: ${item.risk}${item.notCovered ? ' (not covered)' : ''}`, item] as const))('%s', async (_name, item) => {
    const result = await verify(project(item.files), item.diff !== undefined ? { unified_diff: item.diff } : { file_path: item.path, new_content: item.text });
    expect({ risk: result.risk_level, broken: result.broken_imports.map(entry => `${entry.file}:${entry.missing_symbol}`).sort() }, result.warnings.join('\n')).toEqual({ risk: item.risk, broken: item.broken });
    expect(result.safe).toBe(item.risk === 'low');
    if (!result.safe) expect(result.broken_imports.length + result.warnings.length + ('newlyCyclicFiles' in result.cyclicGroupChanges ? result.cyclicGroupChanges.newlyCyclicFiles.length : 0), 'a reason').toBeGreaterThan(0);
  });
  it('says so when no file is left to compare', async () => {
    const result = await verify(project({ 'a.ts': 'export const a = 1;\n' }), { file_path: 'a.ts', new_content: '' });
    expect(result.warnings.join(' ')).toContain('no file is left that Depwire can read');
  });
});

it('removes the copy of a run that was stopped halfway, and no other', () => {
  const gone = execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim();
  const make = (owner: string | number, hours: number) => {
    const folder = mkdtempSync(join(tmpdir(), `depwire-verify-${owner}-`));
    writeFileSync(join(folder, 'a.ts'), '');
    const time = new Date(Date.now() - hours * 3600_000);
    utimesSync(folder, time, time);
    roots.push(folder);
    return folder;
  };
  const [stopped, fresh, running] = [make(gone, 2), make(gone, 0), make(process.ppid, 2)];
  copyProject(project({ 'a.ts': '' }), new Map()).remove();
  expect([stopped, fresh, running].map(folder => existsSync(folder))).toEqual([false, true, true]);
});
