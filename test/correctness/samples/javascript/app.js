import { imported, renamed as other } from './barrel.js';

class Engine {
  run() { return 1; }
}

class App {
  constructor() { this.engine = new Engine(); }
  go() { return this.engine.run(); }
}

function direct(x) { return x; }
function passed(x) { return x; }
function stored(x) { return x; }
function bound(x) { return x; }
function unused(x) { return x; }

function main() {
  const table = { step: stored, bound: bound.bind(null) };
  const app = new App();
  return direct(1) + [1].map(passed)[0] + table.step(1) + app.go() + imported() + other();
}

main();
