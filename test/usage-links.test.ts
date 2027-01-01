/** Links that need a name, a type or a return value to be followed, and uses that cannot be proven. */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { analyzeDeadCode } from '../src/dead-code/index.js';
import { buildGraph } from '../src/graph/index.js';
import { parseProject } from '../src/parser/index.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

async function read(files: Record<string, string>, useCache = false, root = mkdtempSync(join(tmpdir(), 'usage-links-'))) {
  if (!roots.includes(root)) roots.push(root);
  for (const [name, content] of Object.entries({ 'package.json': '{"name":"sample"}', ...files })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const parsed = await parseProject(root, { useCache });
  const graph = buildGraph(parsed, root);
  const links = graph.edges().map(edge => `${graph.source(edge)} -> ${graph.target(edge)}`).sort();
  return { root, parsed, graph, links };
}

const ENGINE = 'export class Engine { run() { return 1; } stop() { return 2; } }\n';
const FOLLOWED: Array<[name: string, files: Record<string, string>, link: string]> = [
  ['a parameter type', { 'engine.ts': ENGINE, 'main.ts': "import type { Engine } from './engine.js';\nexport function go(e: Engine) { return e.run(); }" }, 'main.ts::go -> engine.ts::Engine.run'],
  ['a constructor parameter that is a field', { 'engine.ts': ENGINE, 'main.ts': "import { Engine } from './engine.js';\nexport class Car { constructor(private engine: Engine) {} go() { return this.engine.run(); } }" }, 'main.ts::Car.go -> engine.ts::Engine.run'],
  ['a return value', { 'engine.ts': ENGINE, 'main.ts': "import { Engine } from './engine.js';\nfunction make() { return new Engine(); }\nexport function go() { return make().run(); }" }, 'main.ts::go -> engine.ts::Engine.run'],
  ['an awaited return value', { 'engine.ts': ENGINE, 'main.ts': "import { Engine } from './engine.js';\nasync function make() { return new Engine(); }\nexport async function go() { return (await make()).run(); }" }, 'main.ts::go -> engine.ts::Engine.run'],
  ['an array element', { 'engine.ts': ENGINE, 'main.ts': "import type { Engine } from './engine.js';\nexport function go(all: Engine[]) { return all.map(e => e.run()); }" }, 'main.ts::go -> engine.ts::Engine.run'],
  ['an interface', { 'main.ts': 'interface Runs { run(): number }\nclass Fast implements Runs { run() { return 1; } }\nexport const fast: Runs = new Fast();\nexport function go(r: Runs) { return r.run(); }' }, 'main.ts::go -> main.ts::Fast.run'],
  ['a re-export under another name', { 'engine.ts': 'export function run() { return 1; }', 'index.ts': "export { run as start } from './engine.js';", 'main.ts': "import { start } from './index.js';\nexport function go() { return start(); }" }, 'main.ts::go -> engine.ts::run'],
  ['a function passed as a value', { 'main.ts': 'function passed() { return 1; }\nexport function go(use: (f: () => number) => void) { use(passed); }' }, 'main.ts::go -> main.ts::passed'],
  ['a function set on a CommonJS export', { 'lib.js': 'exports.run = function run() { return 1; };', 'main.js': "const lib = require('./lib');\nfunction go() { return lib.run(); }\nmodule.exports = go;" }, 'main.js::go -> lib.js::run'],
  ['an overloaded function', { 'engine.ts': ENGINE, 'main.ts': "import { Engine } from './engine.js';\nfunction make(a: string): Engine;\nfunction make(a: number): Engine;\nfunction make(a: unknown) { return new Engine(); }\nexport function go() { return make(1).run(); }" }, 'main.ts::go -> engine.ts::Engine.run'],
  ['a generator function', { 'main.js': 'function one() { return 1; }\nfunction* all() { yield one(); }\nmodule.exports = all;' }, 'main.js::all -> main.js::one'],
  ['a type in a comment', { 'engine.js': 'class Engine { run() { return 1; } }\nmodule.exports = Engine;', 'main.js': "/** @param {import('./engine')} e */\nfunction go(e) { return e.run(); }\nmodule.exports = go;" }, 'main.js::go -> engine.js::Engine.run'],
  ['a typedef in a comment', { 'engine.js': 'class Engine { run() { return 1; } }\nmodule.exports = Engine;', 'main.js': "/** @typedef {import('./engine')} Motor */\n/** @param {Motor} e */\nfunction go(e) { return e.run(); }\nmodule.exports = go;" }, 'main.js::go -> engine.js::Engine.run'],
  ['a function after a `this` parameter', { 'engine.ts': ENGINE, 'main.ts': "import type { Engine } from './engine.js';\nexport function go(this: unknown, e: Engine) { return e.run(); }" }, 'main.ts::go -> engine.ts::Engine.run'],
  ['the type of `this`', { 'engine.ts': ENGINE, 'main.ts': "import type { Engine } from './engine.js';\nexport function go(this: Engine) { return [1].map(() => this.run()); }" }, 'main.ts::go -> engine.ts::Engine.run'],
  ['a getter below its use', { 'main.js': 'module.exports = {\n  go() { return this.url; },\n  get url() { return 1; },\n  set url(value) {}\n};' }, 'main.js::exports.go -> main.js::exports.url'],
  ['a setter', { 'main.js': 'module.exports = {\n  go() { this.url = 1; },\n  get url() { return 1; },\n  set url(value) {}\n};' }, 'main.js::exports.go -> main.js::exports.url'],
  // The patterns of issue 52.
  ['a name after `exports = module.exports =`', { 'lib.js': 'exports = module.exports = create;\nfunction create() { return 1; }', 'main.js': "const create = require('./lib');\nfunction go() { return create(); }\nmodule.exports = go;" }, 'main.js::go -> lib.js::create'],
  ['a function that a file exports without a name', { 'lib.js': 'module.exports = function (a) { return a; };', 'main.js': "require('./lib')(1);" }, 'main.js::__file__ -> lib.js::default'],
  ['a function inside a nested object', { 'main.js': 'const app = { errors: {} };\napp.errors.show = function () { return 1; };\nfunction go() { return app.errors.show(); }\nmodule.exports = go;' }, 'main.js::go -> main.js::app.errors.show'],
  ['a name taken out of a require, called in an object', { 'tools.js': 'function gen() {}\nmodule.exports = { gen };', 'main.js': "const { gen } = require('./tools');\nconst table = { error: hook => gen(hook) };\nmodule.exports = table;" }, 'main.js::table.error -> tools.js::gen'],
  ['a name taken out of a require, passed as a value', { 'tools.js': 'function noop() {}\nmodule.exports = { noop };', 'main.js': "const { noop } = require('./tools');\nfunction go(x) { x.y = noop; }\nmodule.exports = go;" }, 'main.js::go -> tools.js::noop'],
  ['a name taken out of a require under another name', { 'tools.js': 'function noop() {}\nmodule.exports = { noop };', 'main.js': "const { noop: idle } = require('./tools');\nfunction go(x) { x.y = idle; }\nmodule.exports = go;" }, 'main.js::go -> tools.js::noop'],
  ['a variable for one export', { 'tools.js': 'exports.compile = function () {};', 'main.js': "var compile = require('./tools').compile;\nfunction go() { return compile(); }\nmodule.exports = go;" }, 'main.js::go -> tools.js::compile'],
  ['a default import of a file that sets `exports`', { 'tools.cjs': 'exports.clean = function () {};', 'main.js': "import tools from './tools.cjs';\nexport function go() { return tools.clean(); }" }, 'main.js::go -> tools.cjs::clean'],
  ['a method taken out of an object', { 'main.ts': 'const engine = { run() { return 1; } };\nexport function go() { const { run } = engine; return () => run(); }' }, 'main.ts::go -> main.ts::engine.run'],
  ['a function given to `.bind`', { 'main.js': 'function log() { return 1; }\nfunction go() { return log.bind(null); }\nmodule.exports = go;' }, 'main.js::go -> main.js::log'],
  ['a function chosen in a switch', { 'main.js': 'function one() { return 1; }\nfunction go(k) {\n  let f;\n  switch (k) { case 1: f = one; break; }\n  return f;\n}\nmodule.exports = go;' }, 'main.js::go -> main.js::one'],
  ['a function set on an object', { 'app.js': 'const app = module.exports = {};\napp.init = function init() { return this.start(); };\napp.start = function start() { return 1; };' }, 'app.js::app.init -> app.js::app.start'],
];

describe('uses that can be followed', () => {
  it.each(FOLLOWED)('%s', async (_name, files, link) => expect((await read(files)).links).toContain(link));

  it('gives the same links from the parse cache', async () => {
    const files = FOLLOWED[1][1];
    const first = await read(files, true);
    const second = await read(files, true, first.root);
    expect(second.links).toEqual(first.links);
    expect(second.parsed.every(file => !('usage' in file))).toBe(true);
  });
});

describe('uses that must not become links', () => {
  it('does not link a method of another class with the same name', async () => {
    const { links } = await read({ 'main.ts': 'class A { run() { return 1; } }\nclass B { run() { return 2; } }\nexport const b = new B();\nexport function go(a: A) { return a.run(); }' });
    expect(links).toContain('main.ts::go -> main.ts::A.run');
    expect(links).not.toContain('main.ts::go -> main.ts::B.run');
  });

  it('does not link a name hidden by a local one', async () => {
    const { links } = await read({ 'main.ts': 'export function run() { return 1; }\nexport function go(run: () => number) { return run(); }' });
    expect(links).not.toContain('main.ts::go -> main.ts::run');
  });

  it('does not take setting a function on an object for a use of it', async () => {
    const { links } = await read({ 'app.js': 'const app = {};\napp.start = function start() { return 1; };' });
    expect(links).not.toContain('app.js::__file__ -> app.js::app.start');
  });
});

describe('symbols', () => {
  it('has one symbol for an overloaded function, at its body', async () => {
    const { graph } = await read({ 'main.ts': 'export function make(a: string): number;\nexport function make(a: number): number;\nexport function make(a: unknown) { return 1; }' });
    expect(graph.nodes().filter(id => id.includes('make'))).toEqual(['main.ts::make']);
    expect(graph.getNodeAttributes('main.ts::make').startLine).toBe(3);
  });

  it('has one symbol for a function in an exported object, and for `var f = (exports.f = function)`', async () => {
    const { graph } = await read({ 'a.js': 'module.exports = {\n  noop: () => {},\n  idle() {}\n};', 'b.js': 'var color = (exports.color = function () {});' });
    expect(graph.nodes().filter(id => /noop|idle|color/.test(id))).toEqual(['a.js::noop', 'a.js::exports.idle', 'b.js::color']);
  });

  it('has one symbol for a getter and setter pair', async () => {
    const { graph, links } = await read({ 'main.js': 'function read() {}\nfunction write() {}\nmodule.exports = {\n  get url() { return read(); },\n  set url(value) { write(); }\n};' });
    expect(graph.nodes().filter(id => id.includes('url'))).toEqual(['main.js::exports.url']);
    expect(links).toEqual(expect.arrayContaining(['main.js::exports.url -> main.js::read', 'main.js::exports.url -> main.js::write']));
  });

  it('takes Object.defineProperty for a use only when it changes the member that exists', async () => {
    const code = (descriptor: string) => `class A { get x() { return 1; } }\nObject.defineProperty(A.prototype, 'x', ${descriptor});\nmodule.exports = A;`;
    expect((await read({ 'a.js': code('{ enumerable: true }') })).links).toContain('a.js::__file__ -> a.js::A.x');
    expect((await read({ 'a.js': code('{ value: 2 }') })).links).not.toContain('a.js::__file__ -> a.js::A.x');
  });
});

describe('possible uses', () => {
  const files = { 'main.ts': 'class A {\n  run() { return 1; }\n  idle() { return 2; }\n}\nexport const a = new A();\nexport function go(thing: any) { return thing.run(); }' };

  it('are listed with their place, and are no link', async () => {
    const { graph, links } = await read(files);
    expect(links).not.toContain('main.ts::go -> main.ts::A.run');
    expect(graph.getNodeAttributes('main.ts::A.run').metadata).toMatchObject({ possibleUses: 1, possibleUseSites: [{ source: 'main.ts::go', line: 6 }] });
    expect(graph.getNodeAttributes('main.ts::A.idle').metadata?.possibleUses).toBeUndefined();
  });

  it('include a name that the object itself does not have', async () => {
    const { graph } = await read({ 'main.ts': 'class A { run() { return 1; } }\nfunction go(this: any) { return this.run(); }\nfunction old() { return this.run(); }\nexport const all = [A, go, old];' });
    expect(graph.getNodeAttributes('main.ts::A.run').metadata?.possibleUses).toBe(2);
  });

  it('include every member that a name built at run time can reach', async () => {
    const { graph } = await read({ 'main.ts': 'class Base { go(name: "a") { return this[name](); } }\nexport class Sub extends Base { a() { return 1; } }\nexport const s = new Sub();' });
    expect(graph.getNodeAttributes('main.ts::Sub.a').metadata?.possibleUses).toBe(1);
  });

  it('keep a symbol off the dead code list', async () => {
    const { graph, root } = await read(files);
    const report = analyzeDeadCode(graph, root, { confidence: 'low' });
    const names = report.symbols.map(symbol => symbol.name);
    expect(names).not.toContain('run');
    expect(names).toContain('idle');
  });
});
