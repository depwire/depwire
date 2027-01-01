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

  it('does not take the label of a tuple for a name', async () => {
    const { links } = await read({
      'b.ts': 'export function redirect() { return 1; }\nexport interface Kind { a: number }',
      'a.ts': "import { redirect, type Kind } from './b';\nexport const go = () => redirect();\nexport type Outcome = [kind: Kind, redirect?: string, ...redirect: string[]];",
    });
    expect(links).toContain('a.ts::Outcome -> b.ts::Kind');
    expect(links).not.toContain('a.ts::Outcome -> b.ts::redirect');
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

describe('code that leads back to itself', () => {
  it('reads a name that is set from its own member', async () => {
    const { links } = await read({
      'mock.js': 'function withMock(api, run) {\n  const { get, post } = api;\n  run();\n  api.get = get;\n  api.post = post;\n}\nmodule.exports = { withMock };',
      'main.js': "const { withMock } = require('./mock');\nfunction go() { withMock({}, () => 1); }\nmodule.exports = { go };",
    });
    expect(links).toContain('main.js::go -> mock.js::withMock');
  });

  it('reads files that export each other, and names that are set from each other', async () => {
    const { links } = await read({
      'a.js': "module.exports = require('./b');\n",
      'b.js': "module.exports = require('./a');\n",
      'main.js': "const a = require('./a');\nfunction go() { a.run(); }\nlet x = y; var y = x;\nfunction stop() { x.run(); go(); }\nmodule.exports = { stop };",
    });
    expect(links).toContain('main.js::stop -> main.js::go');
  });

  it('follows a name that goes up from parent to parent until there is none', async () => {
    const { links } = await read({ 'main.js': 'class Help { show() { return 1; } }\nclass Command {\n  constructor() { this.parent = null; }\n  add(other) { other.parent = this; }\n  createHelp() { return new Help(); }\n  go() { let command = this; do { command.createHelp().show(); command = command.parent; } while (command); }\n}\nmodule.exports = { Command };' });
    expect(links).toContain('main.js::Command.go -> main.js::Help.show');
  });

  it('follows the answer of an async function that calls itself', async () => {
    const { links } = await read({ 'main.ts': `${ENGINE}async function find(n: number) { if (n) return find(n - 1); return new Engine(); }\nexport async function go() { (await find(2)).run(); }` });
    expect(links).toContain('main.ts::go -> main.ts::Engine.run');
  });

  it('follows functions that call each other, from every one of them', async () => {
    const count = 30;
    const functions = Array.from({ length: count }, (_, i) => `function f${i}(x: number) { if (x === 1) return f${(i + 1) % count}(x); if (x === 2) return f${(i + 2) % count}(x); if (x === 3) return f${(i * 7 + 3) % count}(x); ${i === 17 ? 'return new Engine();' : 'return f0(x);'} }`);
    const users = Array.from({ length: count }, (_, i) => `export function use${i}() { f${i}(0).run(); }`);
    const { links } = await read({ 'main.ts': ENGINE + [...functions, ...users].join('\n') });
    for (let i = 0; i < count; i++) expect(links).toContain(`main.ts::use${i} -> main.ts::Engine.run`);
  }, 10_000);

  it('reads a very long chain of calls', async () => {
    const functions = Array.from({ length: 3000 }, (_, i) => `function f${i}() { return f${i + 1}(); }`);
    const { links } = await read({ 'main.ts': `${ENGINE}${functions.join('\n')}\nfunction f3000() { return new Engine(); }\nexport function far() { f0().run(); }\nexport function near() { f2950().run(); }` });
    expect(links).toContain('main.ts::near -> main.ts::Engine.run');
  }, 20_000);
});

describe('names and files that were lost', () => {
  it('follows another name for module.exports from another file', async () => {
    const { links } = await read({
      'common.js': 'var Common = module.exports;\nCommon.warn = function (text) { return text; };\nCommon.both = function () { return Common.warn(1); };\nCommon.sink = {};\nCommon.sink.mode = function () { return 1; };',
      'main.js': "var Common = require('./common');\nfunction go() { Common.warn(2); }\nfunction stop() { Common.sink.mode(); }\nmodule.exports = { go, stop };",
    });
    expect(links).toContain('common.js::both -> common.js::warn');
    expect(links).toContain('main.js::go -> common.js::warn');
    expect(links.some(link => /^main\.js::stop -> common\.js::.*mode$/.test(link))).toBe(true);
  });

  it('has one symbol for a variable and a member set to the same function', async () => {
    const { parsed } = await read({ 'main.js': "var exports = module.exports = function () { return new Charm(); };\nvar Charm = exports.Charm = function Charm() { return this; };" });
    expect(parsed[0].symbols.filter(symbol => symbol.name === 'Charm').map(symbol => symbol.id)).toEqual(['main.js::Charm']);
  });

  it('reads `class` on an element, in the places where the file has it', async () => {
    const { graph, links } = await read({ 'main.jsx': 'function used() { return 1; }\nfunction click() { return 1; }\nexport function App() {\n  return <div class="x" onClick={click}>{used()}<b class={click} /></div>;\n}\nclass After { run() { return 1; } }\nexport const after = new After();' });
    expect(links).toContain('main.jsx::App -> main.jsx::used');
    expect(links).toContain('main.jsx::App -> main.jsx::click');
    expect(graph.getNodeAttributes('main.jsx::After.run').startLine).toBe(6);
  });

  it('reads other reserved words on an element', async () => {
    const { links } = await read({ 'main.jsx': 'function change() { return 1; }\nfunction used() { return 1; }\nexport function App() {\n  return <div><label for="x" onClick={change}>{used()}</label><feGaussianBlur in="SourceGraphic" /><track default /></div>;\n}' });
    expect(links).toContain('main.jsx::App -> main.jsx::change');
    expect(links).toContain('main.jsx::App -> main.jsx::used');
  });

  it('links `super.run()` to the base and not to another subclass', async () => {
    const { links } = await read({ 'main.ts': 'class Base { run() { return 1; } }\nexport class A extends Base { run() { return super.run(); } }\nexport class B extends Base { run() { return 2; } }' });
    expect(links).toContain('main.ts::A.run -> main.ts::Base.run');
    expect(links).not.toContain('main.ts::A.run -> main.ts::B.run');
  });

  it('reads very long unions and sums', async () => {
    const texts = Array.from({ length: 2000 }, (_, i) => `'a${i}'`);
    const { links } = await read({
      'union.ts': `export type Name = ${texts.join(' | ')};\nfunction f() { return 1; }\nexport function g() { f(); }`,
      'sum.js': `function f() { return 1; }\nexport const text = ${texts.join(' + ')} + f();`,
    });
    expect(links).toContain('union.ts::g -> union.ts::f');
    expect(links).toContain('sum.js::text -> sum.js::f');
  });

  it('follows what the callback of map and then gives', async () => {
    const { links } = await read({ 'main.ts': `${ENGINE}export function all(names: string[]) { names.map(() => new Engine()).forEach(item => item.run()); }\nexport function later(work: Promise<number>) { work.then(() => new Engine()).then(item => item.stop()); }` });
    expect(links).toContain('main.ts::all -> main.ts::Engine.run');
    expect(links).toContain('main.ts::later -> main.ts::Engine.stop');
  });

  it('takes a member set on an unknown value for a possible use', async () => {
    const { graph } = await read({ 'main.ts': 'class Item { ready = false; done = false; }\nexport const item = new Item();\nexport function go(thing: any, list: Map<string, number>) { thing.ready = true; (list as any).size; }' });
    expect(graph.getNodeAttributes('main.ts::Item.ready').metadata?.possibleUses).toBe(1);
    expect(graph.getNodeAttributes('main.ts::Item.done').metadata?.possibleUses).toBeUndefined();
  });

  it('takes setting a function on a name with a written type for a use, and a name between brackets too', async () => {
    const { links } = await read({ 'main.ts': "class Cursor { static readonly CLOSE = 'close'; transform: (() => number) | null = null; }\nexport function go(cursor: Cursor) { cursor.transform = () => 1; }\nexport interface Events { [Cursor.CLOSE](): void }" });
    expect(links).toContain('main.ts::go -> main.ts::Cursor.transform');
    expect(links).toContain('main.ts::Events -> main.ts::Cursor.CLOSE');
  });

  it('takes a class that fits an interface without naming it for a possible use', async () => {
    const { graph } = await read({ 'main.ts': `interface Saver { save(x: number): void; close?(): void }
class DiskSaver { save(x: number): void {} close(): void {} open(): void {} }
class Other { close(): void {} }
function run(saver: Saver) { saver.save(1); saver.close?.(); }
export const go = () => run(new DiskSaver());` });
    const uses = (name: string) => graph.getNodeAttributes(`main.ts::${name}`).metadata?.possibleUses;
    expect([uses('DiskSaver.save'), uses('DiskSaver.close'), uses('DiskSaver.open'), uses('Other.close')]).toEqual([1, 1, undefined, undefined]);
  });
});
