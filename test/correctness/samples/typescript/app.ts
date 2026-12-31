import { imported, renamed as other } from './barrel.js';

class Engine {
  run(): number { return 1; }
}

class App {
  private engine: Engine = new Engine();
  go(): number { return this.engine.run(); }
}

function direct(x: number): number { return x; }
function passed(x: number): number { return x; }
function stored(x: number): number { return x; }
function bound(x: number): number { return x; }
function unused(x: number): number { return x; }

function main(): number {
  const table = { step: stored, bound: bound.bind(null) };
  const app = new App();
  return direct(1) + [1].map(passed)[0] + table.step(1) + app.go() + imported() + other();
}

main();
