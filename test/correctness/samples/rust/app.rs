struct Engine;

impl Engine {
    fn run(&self) -> i32 { 1 }
}

struct App { engine: Engine }

impl App {
    fn go(&self) -> i32 { self.engine.run() }
}

struct Table { step: fn(i32) -> i32 }

fn direct(x: i32) -> i32 { x }
fn passed(x: i32) -> i32 { x }
fn stored(x: i32) -> i32 { x }
fn unused(x: i32) -> i32 { x }

fn apply(step: fn(i32) -> i32, x: i32) -> i32 { step(x) }

fn main() {
    let table = Table { step: stored };
    let app = App { engine: Engine };
    let total = direct(1) + apply(passed, 1) + (table.step)(1) + app.go();
    std::process::exit(total);
}
