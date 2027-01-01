/** Links in Python that need a name, a type, an import or a return value to be followed. */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { analyzeDeadCode } from '../src/dead-code/index.js';
import { buildGraph } from '../src/graph/index.js';
import { parseProject } from '../src/parser/index.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

async function read(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'python-usage-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const graph = buildGraph(await parseProject(root, { useCache: false }), root);
  const links = graph.edges().map(edge => `${graph.source(edge)} -> ${graph.target(edge)}`).sort();
  const dead = analyzeDeadCode(graph, root, { includeLowConfidence: true }).symbols;
  return { graph, links, dead: dead.filter(symbol => symbol.confidence !== 'low').map(symbol => symbol.name).sort() };
}

const ENGINE = 'class Engine:\n    def run(self):\n        return 1\n';
const RUN = 'engine.py::Engine.run';
const FOLLOWED: Array<[name: string, files: Record<string, string>, link: string]> = [
  ['a parameter type', { 'engine.py': ENGINE, 'main.py': 'from engine import Engine\ndef go(e: Engine):\n    return e.run()' }, `main.py::go -> ${RUN}`],
  ['a parameter type written as text', { 'engine.py': ENGINE, 'main.py': 'from engine import Engine\ndef go(e: "Engine | None"):\n    return e.run()' }, `main.py::go -> ${RUN}`],
  ['a field set in the constructor', { 'engine.py': ENGINE, 'main.py': 'from engine import Engine\nclass Car:\n    def __init__(self):\n        self.engine = Engine()\n    def go(self):\n        return self.engine.run()' }, `main.py::Car.go -> ${RUN}`],
  ['a return value', { 'engine.py': ENGINE, 'main.py': 'from engine import Engine\ndef make():\n    return Engine()\ndef go():\n    return make().run()' }, `main.py::go -> ${RUN}`],
  ['an awaited return value', { 'engine.py': ENGINE, 'main.py': 'from engine import Engine\nasync def make():\n    return Engine()\nasync def go():\n    return (await make()).run()' }, `main.py::go -> ${RUN}`],
  ['an item of a list', { 'engine.py': ENGINE, 'main.py': 'from engine import Engine\ndef go(all: list[Engine]):\n    return [e.run() for e in all]' }, `main.py::go -> ${RUN}`],
  ['a value of a dictionary', { 'engine.py': ENGINE, 'main.py': 'from engine import Engine\ndef go(all: dict[str, Engine]):\n    for name, e in all.items():\n        e.run()' }, `main.py::go -> ${RUN}`],
  ['isinstance', { 'engine.py': ENGINE, 'main.py': 'from engine import Engine\ndef go(e):\n    if isinstance(e, Engine):\n        e.run()' }, `main.py::go -> ${RUN}`],
  ['a context manager', { 'engine.py': `${ENGINE}    def __enter__(self):\n        return self\n    def __exit__(self, *a): ...\n`, 'main.py': 'from engine import Engine\ndef go():\n    with Engine() as e:\n        e.run()' }, `main.py::go -> ${RUN}`],
  ['a function passed as a value', { 'main.py': 'def passed():\n    return 1\ndef go(use):\n    use(passed)' }, 'main.py::go -> main.py::passed'],
  ['a function kept in a table', { 'main.py': 'def stored():\n    return 1\ndef go():\n    return {"a": stored}' }, 'main.py::go -> main.py::stored'],
  ['an inherited method', { 'engine.py': ENGINE, 'main.py': 'from engine import Engine\nclass Fast(Engine):\n    def go(self):\n        return self.run()' }, `main.py::Fast.go -> ${RUN}`],
  ['super()', { 'engine.py': ENGINE, 'main.py': 'from engine import Engine\nclass Fast(Engine):\n    def run(self):\n        return super().run()' }, `main.py::Fast.run -> ${RUN}`],
  ['a property', { 'main.py': 'class Car:\n    @property\n    def speed(self):\n        return 1\n    def go(self):\n        return self.speed' }, 'main.py::Car.go -> main.py::Car.speed'],
  ['a decorator of the project', { 'main.py': 'def traced(f):\n    return f\n@traced\ndef go():\n    return 1' }, 'main.py::traced -> main.py::go'],
  ['a name that the package passes on', { 'pkg/__init__.py': 'from .engine import run as start', 'pkg/engine.py': 'def run():\n    return 1', 'main.py': 'from pkg import start\ndef go():\n    return start()' }, 'main.py::go -> pkg/engine.py::run'],
  ['a member of an imported module', { 'pkg/__init__.py': '', 'pkg/engine.py': 'def run():\n    return 1', 'main.py': 'import pkg.engine as e\ndef go():\n    return e.run()' }, 'main.py::go -> pkg/engine.py::run'],
  ['a star import', { 'engine.py': 'def run():\n    return 1', 'main.py': 'from engine import *\ndef go():\n    return run()' }, 'main.py::go -> engine.py::run'],
  ['a function inside a function', { 'main.py': 'def go():\n    def inner():\n        return 1\n    return inner()' }, 'main.py::go -> main.py::go.inner'],
];

describe('Python', () => {
  it.each(FOLLOWED)('follows %s', async (_name, files, link) => {
    expect((await read(files)).links).toContain(link);
  });

  it('uses the class nearest to the object for a value that a subclass replaces', async () => {
    const { links } = await read({ 'main.py': [
      'class Slow:', '    def run(self):', '        return 1',
      'class Fast:', '    def run(self):', '        return 2',
      'class Base:', '    def setup(self):', '        self.kind = Slow',
      'class Car(Base):', '    def setup(self):', '        self.kind = Fast', '    def go(self):', '        return self.kind().run()'].join('\n') });
    expect(links).toContain('main.py::Car.go -> main.py::Fast.run');
    expect(links).not.toContain('main.py::Car.go -> main.py::Slow.run');
  });

  it('does not link an object made on the spot to a class that extends it', async () => {
    const { links } = await read({ 'main.py': 'class Base:\n    def run(self):\n        return 1\nclass Sub(Base):\n    def run(self):\n        return 2\ndef made():\n    return Base().run()\ndef given(b: Base):\n    return b.run()' });
    expect(links).toContain('main.py::made -> main.py::Base.run');
    expect(links).not.toContain('main.py::made -> main.py::Sub.run');
    expect(links).toContain('main.py::given -> main.py::Sub.run');
  });

  it('does not link a name to another function with the same name', async () => {
    const { links } = await read({ 'a.py': 'def run():\n    return 1', 'b.py': 'def run():\n    return 2', 'main.py': 'from a import run\ndef go(run_it):\n    run()\ndef other(run):\n    return run()' });
    expect(links.filter(link => link.endsWith('::run') && link.startsWith('main.py::') && !link.includes('__file__'))).toEqual(['main.py::go -> a.py::run']);
  });

  it('lists a use on a value of unknown type as possible, and does not call the method dead', async () => {
    const { graph, links, dead } = await read({ 'engine.py': `${ENGINE}    def _stop(self):\n        return 2\n`, 'main.py': 'def go(e):\n    return e._stop()' });
    expect(links).not.toContain('main.py::go -> engine.py::Engine._stop');
    expect(graph.getNodeAttribute('engine.py::Engine._stop', 'metadata')).toMatchObject({ possibleUses: 1 });
    expect(dead).not.toContain('_stop');
  });

  it('does not call a method dead that Python or a decorator calls', async () => {
    const { dead } = await read({ 'main.py': 'from web import app\nclass _Car:\n    def __len__(self):\n        return 1\n@app.route("/")\ndef _index():\n    return len(_Car())\ndef _unused():\n    return 1' });
    expect(dead).toEqual(['_unused']);
  });

  it('lists a class that fits a Protocol without naming it as a possible use', async () => {
    const { graph, links, dead } = await read({
      'saver.py': 'from typing import Protocol\nclass Saver(Protocol):\n    name: str\n    def _save(self, x: int) -> None: ...\n    def _close(self) -> None: ...\ndef run(saver: Saver):\n    saver._save(1)',
      'disk.py': 'class Disk:\n    name = "disk"\n    def _save(self, x):\n        return x\n    def _close(self):\n        return 1',
      'base.py': 'class Base:\n    def __init__(self):\n        self.name = "tape"\n    def _save(self, x):\n        return x\nclass Tape(Base):\n    def _close(self):\n        return 1',
      'other.py': 'class Half:\n    def _save(self, x):\n        return x',
    });
    expect(links).toContain('saver.py::run -> saver.py::Saver._save');
    for (const id of ['disk.py::Disk._save', 'base.py::Base._save']) {
      expect(graph.getNodeAttribute(id, 'metadata'), id).toMatchObject({ possibleUses: 1, possibleUseSites: [{ source: 'saver.py::run', line: 7 }] });
      expect(links).not.toContain(`saver.py::run -> ${id}`);
    }
    // It has no `_close`, so it does not fit.
    expect(graph.getNodeAttribute('other.py::Half._save', 'metadata')?.possibleUses).toBeUndefined();
    expect(dead).toContain('_save');
  });

  it('reads code that goes on after a backslash', async () => {
    const { links } = await read({ 'main.py': 'def one():\n    return 1\ndef two():\n    return 2\ndef go():\n    return one() \\\n        + two()' });
    expect(links).toContain('main.py::go -> main.py::two');
  });

  it('keeps what `and` and `or` prove about a name', async () => {
    const { links } = await read({ 'engine.py': ENGINE, 'main.py': 'from engine import Engine\ndef both(e, ok):\n    return ok and isinstance(e, Engine) and ok and e.run()\ndef either(e, ok):\n    return not isinstance(e, Engine) or ok or e.run()\ndef mixed(e, ok):\n    return (ok or isinstance(e, Engine)) and e.run()' });
    expect(links).toContain(`main.py::both -> ${RUN}`);
    expect(links).toContain(`main.py::either -> ${RUN}`);
    expect(links).not.toContain(`main.py::mixed -> ${RUN}`);
  });

  it.each([
    ['a sum', Array(3000).fill('one()').join(' + ')],
    ['a chain of calls', `make()${'.a().b()'.repeat(1500)}`],
    ['a chain of `and`', Array(1500).fill('isinstance(q, Q)').join(' and ')],
    ['a chain of `or`', Array(3000).fill('one()').join(' or ')],
    ['a chain of `[0]`', `q${'[0]'.repeat(1500)}`],
  ])('reads %s with thousands of parts', async (_, long) => {
    const { links } = await read({ 'main.py': `class Q:\n    def a(self):\n        return self\n    def b(self):\n        return self\nq = Q()\ndef one():\n    return 1\ndef make():\n    return Q()\ndef go():\n    return ${long}\ndef after():\n    return one()` });
    expect(links).toContain('main.py::after -> main.py::one');
  });

  it('reads a type made of thousands of others', async () => {
    const { links } = await read({ 'main.py': `class Q:\n    def a(self):\n        return 1\ndef go(q: ${Array(1500).fill('Q').join(' | ')}):\n    return q.a()` });
    expect(links).toContain('main.py::go -> main.py::Q.a');
  });

  it('sees a file that was added after the last read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'python-usage-'));
    roots.push(root);
    writeFileSync(join(root, 'main.py'), 'from tool import help_me\ndef go():\n    return help_me()');
    await parseProject(root, { useCache: false });
    writeFileSync(join(root, 'tool.py'), 'def help_me():\n    return 1');
    const graph = buildGraph(await parseProject(root, { useCache: false }), root);
    expect(graph.hasEdge('main.py::go', 'tool.py::help_me')).toBe(true);
  });
});
