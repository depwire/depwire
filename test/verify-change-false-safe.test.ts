import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildGraph } from '../src/graph/index.js';
import { parseVerifyProject } from '../src/core/verify-change-project.js';
import { verifyChange } from '../src/core/verify-change.js';
import { parseProject } from '../src/parser/index.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'false-safe-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}
async function deleteFile(files: Record<string, string>, file: string) {
  const root = project(files);
  const { parsed, ...coverage } = await parseVerifyProject(root);
  return verifyChange({ file_path: file, new_content: '' },
    { graph: buildGraph(parsed, root), projectRoot: root, parsedFiles: parsed, ...coverage });
}
const target = 'export function run() { return 1; }\nexport type Shape = { a: string };\n';

describe('deleting a file that is loaded without an import statement', () => {
  it.each([
    ['awaited in a function', "export async function main() { const m = await import('./target.js'); return m.run(); }"],
    ['destructured', "export async function main() { const { run } = await import('./target.js'); return run(); }"],
    ['in a callback', "export const load = () => import('./target.js');"],
    ['at the top level', "await import('./target.js');"],
    ['inside a class', "export class Box { load() { return import('./target.js'); } }"],
    ['without an extension', "export const load = () => import('./target');"],
    ['template string with no values', 'export const load = () => import(`./target.js`);'],
    ['with a leading comment', "export const load = () => import(/* webpackChunkName: 'x' */ './target.js');"],
    ['with import attributes', "export const load = () => import('./target.js', { with: {} });"],
    ['require in an expression', "const lib = require('./target'); lib.run();"],
    ['require from createRequire', "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const lib = require('./target.js');"],
    ['as a type', "export type Shape = import('./target.js').Shape;"],
    ['as a parameter type', "export function use(shape: import('./target.js').Shape) { return shape; }"],
    ['as a return type', "export class Box { get(): Promise<import('./target.js').Shape> | null { return null; } }"],
    ['in a default value', "export function use(load = () => import('./target.js')) { return load(); }"],
    ['as typeof', "export let lib: typeof import('./target.js');"],
  ])('%s', async (_name, source) => {
    const result = await deleteFile({ 'target.ts': target, 'main.ts': source }, 'target.ts');
    expect(result.safe).toBe(false);
    expect(result.risk_level).toBe('high');
    expect(result.broken_imports.map(entry => entry.file)).toContain('main.ts');
    expect(result.affected_files).toContain('main.ts');
  });

  it('follows a path alias', async () => {
    const result = await deleteFile({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } } }),
      'src/target.ts': target, 'src/main.ts': "export const load = () => import('@/target');",
    }, 'src/target.ts');
    expect(result.risk_level).toBe('high');
  });

  it('records a type written as import() like `import type`, not as a load', async () => {
    const root = project({ 'target.ts': target, 'main.ts': "export let lib: typeof import('./target.js');\nexport const load = () => import('./target.js');" });
    const main = (await parseProject(root, { useCache: false })).find(file => file.filePath === 'main.ts')!;
    const link = { source: 'main.ts::__file__', target: 'target.ts::__file__', importSpecifier: './target.js' };
    expect(main.edges.filter(edge => edge.importSpecifier)).toEqual([
      expect.objectContaining({ ...link, kind: 'references-type', typeOnlyImport: true, line: 1 }),
      expect.objectContaining({ ...link, kind: 'imports', line: 2 }),
    ]);
  });
});

describe('.mts and .cts files', () => {
  it.each([
    ['main.mts', "import { run } from './target.js'; run();", 'target.ts'],
    ['main.cts', "import { run } from './target.js'; run();", 'target.ts'],
    ['main.ts', "import { run } from './target.mjs'; run();", 'target.mts'],
    ['main.ts', "import { run } from './target.cjs'; run();", 'target.cts'],
    ['main.ts', "import { run } from './target.mts'; run();", 'target.mts'],
    ['main.ts', "import './target.mjs';", 'target.mts'],
    ['main.ts', "export * from './target.mjs';", 'target.mts'],
    ['main.mts', "export const load = () => import('./target.mjs');", 'target.mts'],
  ])('%s: %s', async (importer, source, file) => {
    const result = await deleteFile({ [file]: target, [importer]: source }, file);
    expect(result.risk_level).toBe('high');
    expect(result.broken_imports.map(entry => entry.file)).toContain(importer);
  });

  it('reads them as TypeScript and leaves declaration files out', async () => {
    const root = project({ 'a.mts': target, 'b.cts': target, 'c.d.mts': target, 'd.d.cts': target, 'e.d.ts': target });
    const files = await parseProject(root, { useCache: false });
    expect(files.map(file => file.filePath).sort()).toEqual(['a.mts', 'b.cts']);
    expect(files.every(file => file.symbols.some(symbol => symbol.name === 'run' && symbol.exported))).toBe(true);
  });

  it('./target.mjs means target.mts, not target.ts', async () => {
    const result = await deleteFile({ 'target.ts': target, 'target.mts': target,
      'main.ts': "import { run } from './target.mjs'; run();" }, 'target.ts');
    expect(result.risk_level).toBe('low');
  });
});

describe('an import that cannot be followed', () => {
  it.each([
    ['main.ts', 'export const load = (name: string) => import(`./${name}.js`);'],
    ['main.ts', 'export const load = (name: string) => import(name);'],
    ['main.ts', "export const load = (name: string) => require('./' + name);"],
    ['main.mts', 'export const load = (name: string) => import(name);'],
    ['main.js', 'module.exports = name => require(name);'],
  ])('withholds safe for %s: %s', async (importer, source) => {
    const result = await deleteFile({ 'target.ts': target, [importer]: source }, 'target.ts');
    expect(result).toMatchObject({ safe: false, risk_level: 'medium', broken_imports: [], error_reason: null });
    expect(result.warnings.filter(text => text.includes(importer) && text.includes('built at run time'))).toHaveLength(1);
  });

  it.each([
    ['a JavaScript file, no extension', 'target.js', 'main.ts', "import { run } from './target'; run();"],
  ])('withholds safe when the unresolved name could be %s', async (_name, file, importer, source) => {
    const result = await deleteFile({ [file]: 'export function run() { return 1; }', [importer]: source }, file);
    expect(result).toMatchObject({ safe: false, risk_level: 'medium' });
    expect(result.warnings.some(text => text.includes(importer) && text.includes('could not be resolved'))).toBe(true);
  });

  it.each([
    ['a TypeScript file, no extension', 'target.ts', 'main.js', "import { run } from './target'; run();"],
    ['a TypeScript file, .js name', 'target.ts', 'main.js', "import { run } from './target.js'; run();"],
    ['a folder index', 'lib/index.ts', 'main.js', "const lib = require('./lib'); lib.run();"],
  ])('follows an import from a JavaScript file to %s', async (_name, file, importer, source) => {
    const result = await deleteFile({ [file]: 'export function run() { return 1; }', [importer]: source }, file);
    expect(result).toMatchObject({ safe: false, risk_level: 'high' });
    expect(result.broken_imports.some(item => item.file === importer)).toBe(true);
  });

  it('names a few files and counts the rest', async () => {
    const files: Record<string, string> = { 'target.ts': target };
    for (let i = 0; i < 9; i++) files[`load${i}.ts`] = 'export const load = (name: string) => import(name);';
    const result = await deleteFile(files, 'target.ts');
    expect(result.warnings.find(text => text.includes('built at run time'))).toMatch(/load0\.ts.*and 4 more/);
  });
});

describe('safe is still given when the evidence is complete', () => {
  it.each([
    ['nothing loads the file', { 'main.ts': "export const load = () => import('./other.js');", 'other.ts': target }],
    ['only the deleted file builds a path', { 'main.ts': 'export const main = 1;' }],
    ['packages and unrelated missing files', { 'main.ts': "import x from 'left-pad'; import y from './gone.js'; export const load = () => import('node:fs');" }],
  ])('%s', async (name, files) => {
    const content = name.startsWith('only') ? 'export const load = (n: string) => import(n);' : target;
    const result = await deleteFile({ ...files, 'target.ts': content }, 'target.ts');
    expect(result).toMatchObject({ safe: true, risk_level: 'low' });
  });

  it('a run-time JavaScript import does not affect a Python file', async () => {
    const result = await deleteFile({ 'tool.py': 'def run():\n    return 1\n', 'main.ts': 'export const load = (n: string) => import(n);' }, 'tool.py');
    expect(result.safe).toBe(true);
  });
});
