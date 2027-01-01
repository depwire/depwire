import { afterAll, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The check itself can be wrong: a use that it leaves out makes every result look better than it is.
const script = resolve(import.meta.dirname, '../../scripts/check-correctness.mjs');
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** How many real links between functions the check counts in a small project. */
function realLinks(files: Record<string, string>): number {
  const project = mkdtempSync(join(tmpdir(), 'depwire-judge-'));
  dirs.push(project);
  mkdirSync(join(project, 'src'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(project, 'src', name), text);
  const report = execFileSync(process.execPath, [script, '--repo', project], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return Number(/real links between functions found: +\d+ of (\d+)/.exec(report)![1]);
}

it('counts a call to a field as a use of the function that the constructor puts there', () => {
  expect(realLinks({
    'base.ts': 'export class Base {\n  use: (path: string) => number;\n  constructor() {\n    this.use = (path) => path.length;\n  }\n}\nexport class App extends Base {}',
    'main.ts': "import { App } from './base';\nexport function build() {\n  const app = new App();\n  return app.use('/x');\n}",
  })).toBe(1);
}, 60_000);

it('leaves out a call to a field of another class with the same interface', () => {
  expect(realLinks({
    'types.ts': 'export interface Runner { use: (path: string) => number }',
    'a.ts': "import type { Runner } from './types';\nexport class A implements Runner {\n  use: (path: string) => number;\n  constructor() {\n    this.use = (path) => path.length;\n  }\n}",
    'b.ts': "import type { Runner } from './types';\nexport class B implements Runner {\n  use: (path: string) => number;\n  constructor() {\n    this.use = (path) => path.length + 1;\n  }\n}",
    'main.ts': "import { A } from './a';\nexport function build() {\n  const a = new A();\n  return a.use('/x');\n}",
  })).toBe(1);
}, 60_000);

it('leaves out `this.run()` in one subclass as a use of the `run` of another', () => {
  expect(realLinks({
    'base.ts': 'export class Base { run() { return 1; } }',
    'a.ts': "import { Base } from './base';\nexport class A extends Base {\n  run() { return 2; }\n  go() { return this.run(); }\n}",
    'b.ts': "import { Base } from './base';\nexport class B extends Base {\n  run() { return 3; }\n}",
  })).toBe(1);
}, 60_000);

it('leaves out `super.run()` in one subclass as a use of the `run` of another', () => {
  expect(realLinks({
    'base.ts': 'export class Base { run() { return 1; } }',
    'a.ts': "import { Base } from './base';\nexport class A extends Base {\n  run() { return super.run(); }\n}",
    'b.ts': "import { Base } from './base';\nexport class B extends Base {\n  run() { return 3; }\n}",
  })).toBe(1);
}, 60_000);
