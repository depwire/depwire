/**
 * Files that another file still loads. Deleting them must not be called safe.
 * KNOWN_GAPS still are. Move a case to FIXED when its answer is corrected.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildGraph } from '../../src/graph/index.js';
import { parseVerifyProject } from '../../src/core/verify-change-project.js';
import { verifyChange } from '../../src/core/verify-change.js';

type Case = [name: string, target: string, importer: string, source: string, extra?: Record<string, string>];
const paths = (value: object) => ({ 'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', ...value } }) });

const FIXED: Case[] = [
  ['static import', 'target.ts', 'main.ts', "import { run } from './target.js'; run();"],
  ['import()', 'target.ts', 'main.ts', "export const load = () => import('./target.js');"],
  ['tsconfig alias', 'src/target.ts', 'main.ts', "import { run } from '@/target'; run();", paths({ paths: { '@/*': ['./src/*'] } })],
  ['workspace package with src', 'packages/lib/src/index.ts', 'packages/app/src/main.ts', "import { run } from '@x/lib'; run();",
    { 'package.json': '{"workspaces":["packages/*"]}', 'packages/app/package.json': '{"name":"@x/app"}', 'packages/lib/package.json': '{"name":"@x/lib"}' }],
  ['tsconfig alias in a JavaScript file', 'src/target.ts', 'main.js', "import { run } from '@/target'; run();", paths({ allowJs: true, paths: { '@/*': ['./src/*'] } })],
];
const KNOWN_GAPS: Case[] = [
  ['alias known only to Vite', 'src/target.ts', 'main.ts', "import { run } from '@/target'; run();"],
  ['second folder of a paths entry', 'src/target.ts', 'main.ts', "import { run } from '@/target'; run();", paths({ paths: { '@/*': ['./gen/*', './src/*'] } })],
  ['baseUrl', 'src/target.ts', 'main.ts', "import { run } from 'src/target'; run();", paths({})],
  ['package.json imports', 'target.ts', 'main.ts', "import { run } from '#target'; run();", { 'package.json': '{"name":"a","imports":{"#target":"./target.ts"}}' }],
  ['own package name', 'target.ts', 'main.ts', "import { run } from 'mine/target'; run();", { 'package.json': '{"name":"mine","exports":{"./target":"./target.ts"}}' }],
  ['workspace package without src', 'packages/lib/lib/target.ts', 'packages/app/src/main.ts', "import { run } from '@x/lib'; run();",
    { 'package.json': '{"workspaces":["packages/*"]}', 'packages/app/package.json': '{"name":"@x/app"}', 'packages/lib/package.json': '{"name":"@x/lib","main":"lib/target.ts"}' }],
  ['folder with a package.json main', 'lib/entry.js', 'main.js', "require('./lib').run();", { 'lib/package.json': '{"main":"entry.js"}' }],
  ['Vue file', 'target.ts', 'App.vue', "<script setup lang=\"ts\">import { run } from './target'; run();</script>"],
  ['Svelte file', 'target.ts', 'App.svelte', "<script lang=\"ts\">import { run } from './target'; run();</script>"],
  ['script tag in HTML', 'src/target.ts', 'index.html', '<html><body><script type="module" src="/src/target.ts"></script></body></html>'],
  ['declaration file', 'target.ts', 'globals.d.ts', "declare global { interface Window { shape: import('./target').Shape } } export {};"],
  ['file in a hidden folder', 'target.ts', '.storybook/main.ts', "import { run } from '../target'; run();"],
  ['file in a build folder', 'target.js', 'build/pack.mjs', "import { run } from '../target.js'; run();"],
  ['worker import', 'target.ts', 'main.ts', "import Worker from './target?worker'; new Worker();"],
  ['import.meta.glob', 'target.ts', 'main.ts', "export const pages = import.meta.glob('./*.ts');"],
  ['require.context', 'target.ts', 'main.js', "const all = require.context('.', true, /ts$/);"],
  ['module.require', 'target.ts', 'main.ts', "export const load = () => module.require('./target');"],
  ['jest.requireActual', 'target.ts', 'main.test.ts', "const actual = jest.requireActual('./target');"],
  ['reference line', 'target.ts', 'main.ts', '/// <reference path="./target.ts" />\nexport const a = 1;'],
  ['new Worker', 'target.ts', 'main.ts', "new Worker(new URL('./target.ts', import.meta.url));"],
  ['require.resolve', 'target.ts', 'main.ts', "export const path = require.resolve('./target');"],
  ['default value in a JavaScript file', 'target.js', 'main.js', "export function use(load = () => import('./target.js')) { return load; }"],
];

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

async function isCalledSafe([, target, importer, source, extra]: Case): Promise<boolean> {
  const root = mkdtempSync(join(tmpdir(), 'safe-deletion-'));
  roots.push(root);
  const code = target.endsWith('.js') ? 'export function run() { return 1; }' : 'export function run() { return 1; }\nexport type Shape = { a: string };';
  const files = { 'package.json': '{"name":"sample"}', 'other.ts': 'export const other = 1;', ...extra, [target]: code, [importer]: source };
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const { parsed, ...coverage } = await parseVerifyProject(root);
  const result = await verifyChange({ file_path: target, new_content: '' },
    { graph: buildGraph(parsed, root), projectRoot: root, parsedFiles: parsed, ...coverage });
  expect(result.error_reason).toBeNull();
  return result.safe;
}

describe('deleting a file that is still loaded', () => {
  it.each(FIXED)('is not safe: %s', async (...item) => expect(await isCalledSafe(item)).toBe(false));
  it.each(KNOWN_GAPS)('is still wrongly called safe: %s', async (...item) => expect(await isCalledSafe(item)).toBe(true));
});
