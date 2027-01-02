/**
 * Links that need a type, an import, a return value or a rule of the language to be followed,
 * in the languages without a type checker in Depwire.
 *
 * `a -> b` has to be a link, `!a -> b` must not be one, `?b` is listed as possibly used,
 * and `-b` is used by nothing.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { analyzeDeadCode } from '../src/dead-code/index.js';
import { buildGraph } from '../src/graph/index.js';
import { parseProject } from '../src/parser/index.js';
import type { TokenFacts } from '../src/parser/token-model.js';
import { resolveTokens } from '../src/parser/token-resolver.js';
import type { ParsedFile, SymbolNode } from '../src/parser/types.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

type Case = [what: string, files: Record<string, string> | string, expected: string[]];
const MAIN: Record<string, string> = { c: 'main.c', cpp: 'main.cpp', csharp: 'Main.cs', dart: 'main.dart', go: 'main.go', java: 'Main.java', kotlin: 'Main.kt', mojo: 'main.mojo', php: 'main.php', r: 'main.R', ruby: 'main.rb', rust: 'main.rs', swift: 'main.swift' };

const CASES: Record<string, Case[]> = {
  c: [
    ['a function kept in a struct', 'static int run(int a) { return a; }\nstruct ops { int (*call)(int); };\nstatic struct ops table = { .call = run };\nint main(void) { return table.call(1); }', ['?main', '__file__ -> run']],
    ['a function passed as a value', 'static int run(int a) { return a; }\nint apply(int (*f)(int)) { return f(1); }\nint main(void) { return apply(run); }', ['main -> run', 'main -> apply']],
    ['a function in the value of a macro', 'static int run(int a) { return a; }\n#define RUN(x) run(x)\nint main(void) { return RUN(1); }', ['RUN -> run', 'main -> RUN']],
    ['a static function of another file is another function', { 'a.c': 'static int run(void) { return 1; }\nint a(void) { return run(); }', 'b.c': 'static int run(void) { return 2; }\nint b(void) { return run(); }' }, ['a.c::a -> a.c::run', 'b.c::b -> b.c::run', '!a.c::a -> b.c::run']],
    ['a comment and a text are no uses', 'static int run(void) { return 1; }\n/* run() */\nint main(void) { return puts("run()"); }', ['-run']],
  ],
  cpp: [
    ['a method through a pointer', 'class Engine { public: int run() { return 1; } };\nint main() { Engine* e = new Engine(); return e->run(); }', ['main -> Engine.run']],
    ['a method through a smart pointer', '#include <memory>\nclass Engine { public: int run() { return 1; } };\nint go(std::unique_ptr<Engine> e) { return e->run(); }', ['go -> Engine.run']],
    ['a field of a field', 'class Engine { public: int run() { return 1; } };\nclass Car { public: Engine engine; };\nint go(Car& c) { return c.engine.run(); }', ['go -> Engine.run']],
    ['the same method of two classes', 'class A { public: int run() { return 1; } };\nclass B { public: int run() { return 2; } };\nint go(B& b) { return b.run(); }', ['go -> B.run', '!go -> A.run']],
  ],
  csharp: [
    ['a method through a field', 'class Engine { public int Run() => 1; }\nclass Car { private readonly Engine engine = new Engine(); public int Go() => engine.Run(); }', ['Car.Go -> Engine.Run']],
    ['var and a return value', 'class Engine { public int Run() => 1; }\nclass Car { static Engine Make() => new Engine(); int Go() { var e = Make(); return e.Run(); } }', ['Car.Go -> Engine.Run', 'Car.Go -> Car.Make']],
    ['an extension method', 'static class Texts { public static string Shout(this string s) => s; }\nclass Car { string Go(string a) => a.Shout(); }', ['Car.Go -> Texts.Shout']],
    ['an attribute', 'class MarkAttribute : System.Attribute { }\n[Mark] class Car { }', ['Car -> MarkAttribute']],
    ['an item of a list', 'using System.Collections.Generic;\nclass Engine { public int Run() => 1; }\nclass Car { void Go(List<Engine> all) { foreach (var e in all) e.Run(); } }', ['Car.Go -> Engine.Run']],
    ['a method given to an event', 'class Car { event System.Action Done; void Stop() { } void Go() { Done += Stop; } }', ['Car.Go -> Car.Stop']],
    ['two classes with one name in two namespaces', { 'A.cs': 'namespace A { public class Engine { public int Run() => 1; } }', 'B.cs': 'namespace B { public class Engine { public int Run() => 2; } }', 'Main.cs': 'using B;\nclass Car { int Go(Engine e) => e.Run(); }' }, ['Main.cs::Car.Go -> B.cs::Engine.Run', '!Main.cs::Car.Go -> A.cs::Engine.Run']],
  ],
  dart: [
    ['a method through a field', 'class Engine { int run() => 1; }\nclass Car { final Engine engine = Engine(); int go() => engine.run(); }', ['Car.go -> Engine.run']],
    ['a cascade', 'class Engine { void run() {} void stop() {} }\nvoid main() { Engine()..run()..stop(); }', ['main -> Engine.run', 'main -> Engine.stop']],
    ['an extension', 'extension Loud on String { String shout() => this; }\nvoid main() { print("a".shout()); }', ['main -> Loud.shout']],
    ['a named constructor', 'class Engine { Engine.fast(); int run() => 1; }\nvoid main() { Engine.fast().run(); }', ['main -> Engine.run']],
  ],
  go: [
    ['a method through a field', 'package main\ntype Engine struct{}\nfunc (e *Engine) Run() int { return 1 }\ntype Car struct{ engine *Engine }\nfunc (c *Car) Go() int { return c.engine.Run() }\nfunc main() { (&Car{}).Go() }', ['Car.Go -> Engine.Run', 'main -> Car.Go']],
    ['an embedded type', 'package main\ntype Engine struct{}\nfunc (e Engine) Run() int { return 1 }\ntype Car struct{ Engine }\nfunc main() { c := Car{}; c.Run() }', ['main -> Engine.Run']],
    ['an interface leads to every type that fits it', 'package main\ntype Runner interface{ Run() int }\ntype Engine struct{}\nfunc (e Engine) Run() int { return 1 }\nfunc do(r Runner) int { return r.Run() }\nfunc main() { do(Engine{}) }', ['do -> Engine.Run']],
    ['a use in a test file', { 'main.go': 'package main\nfunc helper() int { return 1 }\nfunc main() {}', 'main_test.go': 'package main\nfunc TestHelper(t *testing.T) { helper() }' }, ['?helper']],
  ],
  java: [
    ['a method through a field', { 'Engine.java': 'class Engine { int run() { return 1; } }', 'Car.java': 'class Car { private final Engine engine = new Engine(); int go() { return engine.run(); } }' }, ['Car.java::Car.go -> Engine.java::Engine.run']],
    ['a method reference', 'class Car { static int run(int a) { return a; } void go(java.util.List<Integer> all) { all.forEach(Car::run); } }', ['Car.go -> Car.run']],
    ['a method of an interface', 'interface Runner { int run(); }\nclass Engine implements Runner { public int run() { return 1; } }\nclass Car { int go(Runner r) { return r.run(); } }', ['Car.go -> Runner.run', 'Car.go -> Engine.run']],
    ['the arguments choose the method', 'class Engine { int run(int a) { return 1; } int run(int a, int b) { return 2; } }\nclass Car { int go(Engine e) { return e.run(1); } }', ['Car.go -> Engine.run']],
    ['a class without a name', 'interface Runner { int run(); }\nclass Car { int help() { return 1; } Runner go() { return new Runner() { public int run() { return help(); } }; } }', ['Car.go -> Runner']],
    ['a chain of calls', 'class Engine { Engine set() { return this; } int run() { return 1; } }\nclass Car { int go() { return new Engine().set().set().run(); } }', ['Car.go -> Engine.run', 'Car.go -> Engine.set']],
  ],
  kotlin: [
    ['a method through a property', 'class Engine { fun run() = 1 }\nclass Car(private val engine: Engine) { fun go() = engine.run() }', ['Car.go -> Engine.run']],
    ['an extension function', 'class Engine\nfun Engine.run() = 1\nfun go(e: Engine) = e.run()', ['go -> run']],
    ['a companion', 'class Engine { companion object { fun make() = Engine() }\n fun run() = 1 }\nfun go() = Engine.make().run()', ['go -> Engine.run']],
    ['apply and it', 'class Engine { fun run() = 1\n fun stop() = 2 }\nfun go(e: Engine) { e.apply { run() }\n e.let { it.stop() } }', ['go -> Engine.run', 'go -> Engine.stop']],
    ['a smart cast', 'class Engine { fun run() = 1 }\nfun go(a: Any) { if (a is Engine) a.run() }', ['go -> Engine.run']],
    ['a function reference', 'fun run(a: Int) = a\nfun go(all: List<Int>) = all.map(::run)', ['go -> run']],
  ],
  mojo: [
    ['a method through a field', 'struct Engine:\n    fn run(self) -> Int:\n        return 1\n\nstruct Car:\n    var engine: Engine\n    fn go(self) -> Int:\n        return self.engine.run()\n', ['Car.go -> Engine.run']],
    ['the trait that a type has to have', 'trait Runner:\n    fn run(self) -> Int: ...\n\nstruct Engine(Runner):\n    fn run(self) -> Int:\n        return 1\n\nfn go[T: Runner](r: T) -> Int:\n    return r.run()\n', ['go -> Engine.run', 'go -> Runner']],
    ['a name that the package passes on', { 'pkg/__init__.mojo': 'from .engine import run as start\n', 'pkg/engine.mojo': 'fn run() -> Int:\n    return 1\n', 'main.mojo': 'from pkg import start\nfn main():\n    print(start())\n' }, ['main.mojo::main -> pkg/engine.mojo::run']],
    ['a comptime value', 'comptime SIZE = 4\nstruct Engine:\n    fn run(self) -> Int:\n        return SIZE\n', ['Engine.run -> SIZE']],
    ['code in an f-string', 'fn run() -> Int:\n    return 1\nfn other() -> Int:\n    return 1\nfn main():\n    print(f"{run()}", "{other()}")\n', ['main -> run', '-other']],
  ],
  php: [
    ['a method through a typed property', '<?php\nclass Engine { public function run() { return 1; } }\nclass Car { public function __construct(private Engine $engine) {} public function go() { return $this->engine->run(); } }', ['Car.go -> Engine.run']],
    ['a static call and a static property', '<?php\nclass Engine { public static $count = 0; public static function run() { return self::$count; } }\nfunction go() { return Engine::run(); }', ['go -> Engine.run', 'Engine.run -> Engine.count']],
    ['a trait', '<?php\ntrait Runs { public function run() { return 1; } }\nclass Car { use Runs; public function go() { return $this->run(); } }', ['Car.go -> Runs.run']],
    ['a method that is given by name', '<?php\nclass Car { public function less($a) { return $a; } public function go($all) { return array_map([$this, "less"], $all); } }', ['Car.go -> Car.less']],
  ],
  r: [
    ['a function passed as a value', 'run <- function(a) a\ngo <- function(all) lapply(all, run)', ['go -> run']],
    ['an operator of the project', '`%or%` <- function(a, b) if (is.null(a)) b else a\ngo <- function(a) a %or% 1', ['go -> %or%']],
    ['an operator with its name in quotes', '"%or%" <- function(a, b) if (is.null(a)) b else a\ngo <- function(a) a %or% 1', ['go -> %or%']],
    ['a replacement function', '`part<-` <- function(x, value) { x$part <- value; x }\ngo <- function(x) { part(x) <- 1; x }', ['go -> part<-']],
    ['a comment and a text are no uses', 'run <- function() 1\n# run()\ngo <- function() "run()"', ['!go -> run']],
  ],
  ruby: [
    ['a method through a variable', 'class Engine\n  def run\n    1\n  end\nend\ndef go\n  e = Engine.new\n  e.run\nend', ['go -> Engine.run']],
    ['a class method', 'class Engine\n  def self.make\n    new\n  end\nend\ndef go\n  Engine.make\nend', ['go -> Engine.self.make']],
    ['a module that a class takes in', 'module Runs\n  def run\n    1\n  end\nend\nclass Car\n  include Runs\n  def go\n    run\n  end\nend', ['Car.go -> Runs.run']],
    ['a name that send is given', 'class Car\n  def run\n    1\n  end\n  def go\n    send(:run)\n  end\nend', ['?Car.run']],
    ['a method on something unknown', 'class Engine\n  def run\n    1\n  end\nend\ndef go(e)\n  e.run\nend', ['!go -> Engine.run', '?Engine.run']],
  ],
  rust: [
    ['a method through a field', 'struct Engine;\nimpl Engine { fn run(&self) -> i32 { 1 } }\nstruct Car { engine: Engine }\nimpl Car { fn go(&self) -> i32 { self.engine.run() } }', ['Car.go -> Engine.run']],
    ['a trait', 'trait Runner { fn run(&self) -> i32; }\nstruct Engine;\nimpl Runner for Engine { fn run(&self) -> i32 { 1 } }\nfn go<T: Runner>(r: T) -> i32 { r.run() }', ['go -> Runner.run']],
    ['a function of another module', { 'src/main.rs': 'mod engine;\nuse crate::engine::run;\nfn main() { run(); }', 'src/engine.rs': 'pub fn run() {}' }, ['src/main.rs::main -> src/engine.rs::run']],
    ['a value of an enum', 'enum Size { Small, Large }\nfn go(s: Size) -> i32 { match s { Size::Small => 1, Size::Large => 2 } }', ['go -> Size']],
  ],
  swift: [
    ['a method through a property', 'class Engine { func run() -> Int { 1 } }\nclass Car { let engine = Engine()\n func go() -> Int { engine.run() } }', ['Car.go -> Engine.run']],
    ['a value without its type', 'enum Size { case small\n case large }\nfunc pick(_ size: Size) {}\nfunc go() { pick(.small) }\nfunc all() -> [Size] { return [.large] }', ['go -> Size.small', 'all -> Size.large']],
    ['an extension of a type from outside', 'extension Comparable { func clamp(_ a: Self) -> Self { a } }\nfunc go(a: Double) -> Double { a.clamp(1) }', ['go -> Comparable.clamp']],
    ['a typealias of two types', 'protocol Runs { func run() }\nclass Base { func stop() {} }\ntypealias Part = Runs & Base\nfunc go(p: Part) { p.run()\n p.stop() }', ['go -> Runs.run', 'go -> Base.stop']],
    ['what Self also is', 'protocol Runs { func run() }\nprotocol Car {}\nextension Car where Self: Runs { func go() { run() } }', ['Car.go -> Runs.run']],
    ['the names of arguments', 'struct Point { let left: Int\n let right: Int }\nfunc go() { print(Point(left: 1, right: 2)) }', ['go -> Point.left', 'go -> Point.right']],
    ['a line of #if is no code', '#if os(iOS)\nfunc os() {}\n#endif\nfunc go() {}', ['-os']],
  ],
};

/** Cases that came up in real projects, where used code was called unused. */
const FOUND: Record<string, Case[]> = {
  c: [
    ["a prototype inside a function", "int init_a(int i) { return 1; }\nint go(int i) {\n  extern int init_a(int);\n  return init_a(i);\n}", ["go -> init_a"]],
    ["a macro that runs in front of an if", "int take(int a) { return a; }\nvoid go(int i) {\n  int size = 0;\n#define GET(stat) take(stat);\n  GET(size)\n  GET(i)\n  GET(size)\n  GET(i)\n#undef GET\n\n  if (i) {\n    take(i);\n  }\n  if (size) {\n    take(size);\n  }\n}", ["go -> GET", "GET -> take", "go -> take"]],
    ['a name that a macro puts together', 'static int fs__link(int* r) { return 1; }\nstatic int fs__other(int* r) { return 2; }\n#define RUN(lc) fs__##lc(r)\nint work(int* r) { return RUN(link); }', ['?fs__link', '-fs__other']],
    ['a name with the parameter in front', 'static int a_init(void) { return 1; }\n#define START(n) n##_init()\nint work(void) { return START(a); }', ['?a_init']],
    ['a macro that stands in for a function in some builds', { 'loop.h': '#ifdef __linux__\nint ring_close(int fd);\n#else\n#define ring_close(fd) 0\n#endif', 'linux.c': '#include "loop.h"\nint ring_close(int fd) { return fd; }', 'fs.c': '#include "loop.h"\nint stop(int fd) { return ring_close(fd); }' }, ['fs.c::stop -> linux.c::ring_close', 'fs.c::stop -> loop.h::ring_close']],
    ["a name that no include reaches", {"a.c": "#define LIMIT 4\nstatic int run(void) { return LIMIT; }\nint a(void) { return run(); }", "b.c": "int b(void) { return LIMIT; }", "c.c": "#include \"d.h\"\nint c(void) { return SIZE; }", "d.h": "#define SIZE 2"}, ["a.c::run -> a.c::LIMIT", "!b.c::b -> a.c::LIMIT", "c.c::c -> d.h::SIZE"]],
    ["a pointer to a function with the name of a function", "static int run(int a) { return a; }\nstatic int other(int a) { return a; }\nint main(void) { int (*other)(int) = run; return other(1); }", ["main -> run"]],
    ["a function that runs by itself", "__attribute__((constructor)) static void setup(void) { }\nstatic void gone(void) { }", ["?setup", "-gone"]],
    ["a header that C++ can read too", {"run.h": "#ifdef __cplusplus\nextern \"C\" {\n#endif\nint run(int a);\n#ifdef __cplusplus\n}\n#endif", "run.c": "#include \"run.h\"\nint run(int a) { return a; }", "main.c": "#include \"run.h\"\nint main(void) { return run(1); }"}, ["main.c::main -> run.c::run"]],
    ['a call through a header that is only read in part reaches the C file with the body', { 'include/lib.h': 'struct timer {\n   * By default, a timer, when it runs, is not starting\n   * (is ignoring) others in it\'s group.\n   * This flag will override this on systems that support it.\nAPI int size(char* text);\nAPI int open_it(void);', 'src/lib.c': '#include "lib.h"\nint size(char* text) { return 1; }', 'src/unix/os.c': '#include "lib.h"\nint open_it(void) { return 1; }', 'src/win/os.c': '#include "lib.h"\nint open_it(void) { return 2; }', 'main.c': '#include "lib.h"\nint main(void) { return size("a") + open_it(); }' }, ['main.c::main -> src/lib.c::size', '?src/unix/os.c::open_it', '?src/win/os.c::open_it']],
  ],
  cpp: [
    ["a test that runs in its class, at the top of a file", "int Repair(int a) { return a; }\nint Plain(int a) { return a; }\nclass Files { public: int Repair(int a) { return 1; } };\nTEST_F(Files, one) {\n  Repair(1);\n  Plain(1);\n}", ["!TEST_F -> Repair", "?Files.Repair", "TEST_F -> Plain"]],
    ["names in a template list of a value", "struct Mark {}; struct Third {};\nint first(int) { return 1; }\nint second(int) { return 1; }\ntemplate<class... A> struct Exact { static const int value = 1; };\ntemplate<int (*F)(int), int (*G)(int), class T> int run() { return F(1); }\nint go() { int v = Exact<int, Mark, Third>::value; auto w = run<first, second, int>(); return v + w; }", ["go -> Mark", "go -> Third", "go -> first", "go -> second"]],
    ["a call on a template parameter with a long name", "namespace { struct Dates { void on_date() {} void on_time() {} }; }\ntemplate <typename Handler> void read(Handler&& handler) { handler.on_date(); }\nvoid go() { auto f = [](auto&& x) { x.on_time(); }; }", ["?Dates.on_date", "?Dates.on_time"]],
    ["a name of a template parameter that is also a type elsewhere", "struct Args {};\nstruct Box { Args all; };\ntemplate <typename... Args> void make(Args&&... args) {}", ["!make -> Args"]],
    ["a test that runs in its class", "namespace db {\nvoid Repair(int a) {}\nclass Files { public: void Repair() { ::db::Repair(1); } };\nTEST_F(Files, One) {\n  Repair();\n}\n}", ["!db.TEST_F -> db.Repair", "?db.Files.Repair"]],
    ['a constant as the size of a field', 'static const int kCount = 4;\nclass Cache {\n  int parts_[kCount];\n public:\n  int size() { return kCount; }\n};', ['Cache.size -> kCount', '!Cache.size -> Cache.kCount']],
    ['a local variable with the name of a function', 'int out() { return 1; }\nint begin() { return 1; }\nint last() { return 1; }\nint go(int b) {\n  auto out = b;\n  auto* begin = &b;\n  int x = 1, last = 2;\n  return last;\n}\nint two(int b) {\n  auto x = b, last = x + 1;\n  return last;\n}', ['!go -> out', '!go -> begin', '!go -> last', '!two -> last']],
  ],
  dart: [
    ["an extension with only an operator", "extension _Minus on String { String operator -(String o) => o; }\nextension _Dead on int { int get never => 1; }\nvoid main() { print('a' - 'b'); }", ["?_Minus", "-_Dead"]],
    ["a call on a dynamic value", "class _A { void run() {} }\nvoid main() { dynamic a = _A(); a.run(); }", ["?_A.run"]],
    ['a constructor in a part file', { 'lib.dart': "part 'tick.dart';\nvoid go() { print(_Tick(1)); }", 'tick.dart': "part of 'lib.dart';\nclass _Tick {\n  const _Tick(this.a);\n  final int a;\n}" }, ['lib.dart::go -> tick.dart::_Tick']],
    ['a part that uses the library', { 'lib.dart': "part 'tick.dart';\nint _limit() => 1;", 'tick.dart': "part of 'lib.dart';\nint go() => _limit();" }, ['tick.dart::go -> lib.dart::_limit']],
    ['the keys of a map', 'const _one = 1;\nconst _two = 2;\nvoid go() { print({_one: 1, _two: 2}); }', ['go -> _one', 'go -> _two']],
    ['a private extension that is used through its members', 'extension _Let<T> on T { R let<R>(R Function(T) f) => f(this); }\nextension _Sum on List<int> { int total() => 0; }\nint go(int? a, List<int> b) { a?.let((x) => x); return b.total(); }', ['go -> _Sum', 'go -> _Sum.total', '?_Let', '?_Let.let']],
    ['a name after && and !', 'class Far {}\nclass R {\n  bool _a = false;\n  bool _b = false;\n  void reg(Object c) {\n    if (c is Far && !_a) { print(1); }\n    if (c is! Far && _b) { print(1); }\n  }\n}', ['R.reg -> R._a', 'R.reg -> R._b']],
    ['the constructor part of a class with its fields in the head', 'class Base { Base(this.a); final int a; }\nclass Sprite(final int region) extends Base {\n  this : super(_empty);\n  static final int _empty = 1;\n}', ['Sprite -> Sprite._empty']],
  ],
  go: [
    ["a function after a range with its name", "package main\nfunc gb(i int) int { return i }\nfunc main() { v := []int{1}; for _, gb := range v { _ = gb }; gb(2) }", ["main -> gb"]],
    ['the keys of a map, and not the fields of a struct', 'package main\nconst one = 1\nconst two = 2\nconst name = 3\ntype Names map[int]string\ntype User struct{ name string }\nfunc a() map[int]string { return map[int]string{one: "a"} }\nfunc b() Names { return Names{two: "b"} }\nfunc c() User { return User{name: "c"} }', ['a -> one', 'b -> two', '!c -> name', '-name']],
    ['a method that only makes a type fit an interface', 'package main\ntype look interface { error; look() }\ntype a struct{}\nfunc (x a) Error() string { return "" }\nfunc (x a) look() {}\nfunc Find() error { return a{} }\nfunc Is(e error) bool { _, ok := e.(look); return ok }', ['?a.look']],
  ],
  java: [
    ['a constant of an interface that holds a lambda', 'public interface Con {\n  Con NOP = t -> { };\n  static Con nop() { return NOP; }\n  void accept(int t);\n}', ['Con.nop -> Con.NOP']],
    ["a class that the system starts", "class Start {\n  public static void main(String[] args) { }\n}\nclass Gone { }", ["?Start", "-Gone"]],
    ["a class with a test", {"RunTest.java": "class RunTest {\n  @Test void works() { }\n}"}, ["?RunTest"]],
    ['a function in a variable whose value starts on the next line', 'import java.util.function.*;\npublic class A {\n  public static void go() {\n    Predicate<String> isMock =\n        t -> { return t.isEmpty(); };\n    Predicate<String> gone =\n        t -> { return false; };\n    run(isMock);\n  }\n  static void run(Object o) {}\n}', ['A.go -> A.isMock', '-gone']],
    ['a method that the base asks for', 'abstract class Base { abstract boolean can(); }\nclass Sub extends Base { @Override boolean can() { return true; } }', ['?Base.can', '?Sub.can']],
  ],
  kotlin: [
    ["names imported from a private object", {"A.kt": "package x\n\nimport x.Coll.Sup.NAME\nimport x.Coll.Sup.has\n\nclass Coll {\n    fun go(s: String): Boolean = s.has() && NAME == s\n    private object Sup {\n        const val NAME = \"a\"\n        fun String.has(): Boolean = true\n    }\n}"}, ["Coll.go -> Coll.Sup.NAME"]],
    ['functions named get, set and init', 'class Box {\n  operator fun get(key: Int): Int = key\n  operator fun set(key: Int, value: Int) {}\n  private fun init(name: String): Int = 1\n  val a = init("a")\n  val size: Int get() = 1\n  fun go(): Int { set(1, 2); return get(1) }\n}', ['Box.go -> Box.get', 'Box.go -> Box.set', 'Box -> Box.init']],
    ['a local variable with the name of a function', 'fun factory(): Int = 1\nfun make(): Int = 2\nfun two(): Int {\n  val factory = make()\n  return factory\n}', ['two -> make', '!two -> factory']],
  ],
  mojo: [
    ['the keys of a map', 'alias ONE = 1\nfn go():\n    var d = {ONE: 1}\n', ['go -> ONE']],
  ],
  rust: [
    ["a function after a closure with its name", "fn aa(b: u8) -> u8 { b }\nfn bb(b: u8) -> u8 { b }\npub fn a(v: Vec<u8>) -> u8 { let t = v.iter().map(|aa| *aa); aa(1) }\npub fn b(v: Vec<u8>) -> u8 { v.iter().for_each(|bb| { drop(bb); }); bb(1) }", ["a -> aa", "b -> bb"]],
    ["a function after a pattern with its name", "fn dd(b: u8) -> u8 { b }\nfn ee(b: u8) -> u8 { b }\npub fn d(v: Option<u8>) -> u8 { if let Some(dd) = v { return dd; } dd(1) }\npub fn e(v: Option<u8>) -> u8 { match v { Some(ee) => ee, None => ee(1) } }", ["d -> dd", "e -> ee"]],
    ["a variable with its value from a closure", "struct Info {}\nimpl Info { fn made(&self) {} }\nfn find(f: impl Fn(u8) -> bool) -> Info { Info {} }\npub fn go() { let one = find(|x| x == 1); one.made(); }", ["go -> Info.made"]],
    ["a value out of if let", "struct Info {}\nimpl Info { fn made(&self) {} }\nstruct Top { info: Option<Info> }\nimpl Top { pub fn go(&self) { let one = if let Some(ref info) = self.info { info } else { return; }; one.made(); } }", ["Top.go -> Info.made"]],
    ['a list that is written out', 'struct Set { all: Vec<i32> }\nimpl Set {\n  fn one(&self) -> i32 { 1 }\n  fn go(&self) -> bool { for s in [self, self].iter().cloned() { s.one(); } [1, 2].iter().any(|a| *a > 1) }\n}', ['Set.go -> Set.one']],
    ['a program that does not start in src', { 'Cargo.toml': '[package]\nname = "rg"\n[[bin]]\nname = "rg"\npath = "crates/core/begin.rs"', 'crates/core/begin.rs': 'mod flags;\nfn main() { flags::go(); }', 'crates/core/flags/mod.rs': 'mod low;\npub fn go() -> i32 { crate::flags::low::raw() }', 'crates/core/flags/low.rs': 'pub(super) fn raw() -> i32 { 1 }' }, ['crates/core/flags/mod.rs::go -> crates/core/flags/low.rs::raw', 'crates/core/begin.rs::main -> crates/core/flags/mod.rs::go']],
    ['a function passed on under another name', { 'src/main.rs': 'mod flags;\nfn main() { flags::build(); }', 'src/flags/mod.rs': 'pub(crate) use crate::flags::{\n  bash::make as build,\n};\nmod bash;', 'src/flags/bash.rs': 'pub(crate) fn make() {}' }, ['src/main.rs::main -> src/flags/bash.rs::make']],
    ['a name inside the text of a macro', 'const LIMIT: i32 = 1;\nconst WIDTH: usize = 2;\nfn id() {}\nfn go() { println!("{LIMIT} {0:>WIDTH$} {{id}}", 1); let _ = "/users/{id}"; }', ['go -> LIMIT', 'go -> WIDTH', '-id']],
    ["one function for each build", {"Cargo.toml": "[package]\nname = \"one\"", "src/lib.rs": "mod a;\npub fn start() { a::build(); }", "src/a.rs": "pub(crate) use inner::make;\npub fn build() { make(); }\n#[cfg(feature = \"x\")]\npub(crate) mod inner { pub(crate) fn make() {} }"}, ["src/a.rs::build -> src/a.rs::make"]],
    ["a check named in an attribute", "struct Opt {\n  #[arg(default_value = \"a\", value_parser = check)]\n  a: String,\n}\nfn check(s: &str) -> String { s.into() }\nfn default_value() { }", ["Opt -> check", "-default_value"]],
    ["a module with its own file name", {"Cargo.toml": "[package]\nname = \"one\"", "src/lib.rs": "#[path = \"unix.rs\"]\nmod imp;\npub fn go() { imp::open(); }", "src/unix.rs": "pub(crate) fn open() {}"}, ["src/lib.rs::go -> src/unix.rs::open"]],
    ["a name from a module that has another name here", {"Cargo.toml": "[package]\nname = \"one\"", "src/lib.rs": "mod run;\nmod user;", "src/run.rs": "pub(crate) fn plain() {}", "src/user.rs": "use crate::{run as task};\npub fn dump() { use task::plain; plain(); }"}, ["src/user.rs::dump -> src/run.rs::plain"]],
    ["a method behind NonNull", "use std::ptr::NonNull;\nstruct Block { a: i32 }\nimpl Block { fn close(&self) {} }\nstruct List { head: NonNull<Block> }\nimpl List { fn go(&self) { unsafe { self.head.as_ref().close() } } }", ["List.go -> Block.close"]],
    ['use inside a module for tests, next to the same use in the file', { 'src/lib.rs': 'mod a;\nmod utils;\npub fn top() { a::one(); }', 'src/utils.rs': 'pub(crate) fn assert_out(a: u8) {}', 'src/a.rs': 'use super::utils;\npub(crate) fn one() { utils::assert_out(1); }\n#[cfg(test)]\nmod tests {\n    use super::utils;\n    #[test]\n    fn two() {}\n}' }, ['src/a.rs::one -> src/utils.rs::assert_out']],
    ['another name for a module inside the file', 'mod deep { pub(crate) mod more { pub(crate) fn run1() {} } }\nuse deep::more as m;\npub fn r() { m::run1(); }', ['r -> run1']],
    ['a module with the name of a local variable', { 'src/lib.rs': 'mod headers;\npub fn add(te: u8) {\n    let headers = 1;\n    headers::is_it(te);\n}', 'src/headers.rs': 'pub(super) fn is_it(t: u8) -> bool { true }' }, ['src/lib.rs::add -> src/headers.rs::is_it']],
    ['what a method with a type of its own returns', 'pub struct Holder<W> { w: W }\nimpl<W> Holder<W> {\n    pub fn new(w: W) -> Holder<W> { Holder { w } }\n    pub fn take(self) -> Result<W, u8> { Ok(self.w) }\n}\nstruct Mark;\nimpl Mark { fn by_take(&self) {} }\npub fn t() {\n    let w = Holder::new(Mark);\n    w.take().unwrap().by_take();\n}', ['?Mark.by_take']],
    ['a choice of patterns is no closure', 'fn code(e: E) -> u8 {\n    match e {\n        E::A { .. } | E::B { .. } => { 1 }\n    }\n}\nfn four() {\n    fn handle(a: u8) {}\n    post(handle);\n}', ['four -> handle']],
    ['a trait for a type from outside', 'pub(crate) trait Mut<T> { fn with_mut(&mut self); }\nimpl<T> Mut<T> for AtomicPtr<T> { fn with_mut(&mut self) {} }\npub fn go(a: &mut AtomicPtr<u8>) { a.with_mut(); }', ['go -> AtomicPtr.with_mut', '?Mut.with_mut']],
  ],
  swift: [
    ['the keys of a map', 'struct A {\n  private let host = "a"\n  func go() -> Int { [host: 1].count }\n}', ['A.go -> A.host']],
    ['code inside a raw text', 'private let sep = ","\nprivate let other = ","\nprivate let last = ","\nfunc go() -> String { #"a "b" \\#(sep)"# }\nfunc more() -> String { #"""\n  it\'s "" \\#(other)\n  """# + last }', ['go -> sep', 'more -> other', 'more -> last']],
    ['a test that the library runs', '@Suite(.tags(.x), .serialized)\n@MainActor\nstruct CheckTests {\n  @Test(\n    "long name",\n    arguments: [1, 2]\n  )\n  func check(_ a: Int) {}\n}', ['?CheckTests', '?CheckTests.check']],
    ["a private value in a text with its own marks", "struct Gen {\n  private let one = \"1\"\n  private let two = \"2\"\n  func go() -> [String] { [#\"a \\(two) \\#(one)\"#] }\n}", ["Gen.go -> Gen.one"]],
  ],
  csharp: [
    ["a namespace that the project file imports", {"a.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <ItemGroup>\n    <!-- <Using Include=\"App.Old\" /> -->\n    <Using Include=\"App.Helpers\" />\n  </ItemGroup>\n</Project>", "e.cs": "namespace App.Helpers;\ninternal static class Ext { internal static int Size(this string p) => 1; }\ninternal static class Tool { internal static int Run() => 1; }", "s.cs": "namespace App.Specs;\npublic class S { public void Go(string s) { s.Size(); Tool.Run(); } }"}, ["s.cs::S.Go -> e.cs::Ext.Size", "s.cs::S.Go -> e.cs::Tool.Run"]],
    ["a method after a lambda with its name", "using System.Linq;\nclass A { static int Ja(int i) { return i; }\n  public int Go(int[] v) { var t = v.Select(Ja => Ja + 1); return Ja(1); } }", ["A.Go -> A.Ja"]],
    ["a call on a dynamic value", "class B { private class A { public void Run() {} }\n  public void Go() { dynamic a = new A(); a.Run(); } }", ["?B.A.Run"]],
    ['the values in braces after new belong to the new object', 'class Other { public string Name { get; set; } public Other Next { get; set; } }\nclass Box {\n  public string Name { get; set; }\n  private string Kept { get; set; }\n  public Other Make() { return new Other { Name = "a", Next = new Other { Name = "b" } }; }\n  public object Plain() { return new { Kept = 1 }; }\n  public Other Short() { Other o = new() { Name = "c" }; return o; }\n}', ['Box.Make -> Other.Name', 'Box.Make -> Other.Next', '!Box.Make -> Box.Name', '!Box.Short -> Box.Name', '?Other.Name', '-Kept']],
  ],
  ruby: [
    ["a variable before a slash", "class A\n  def go(all)\n    n = all\n    w = n /size\n    helper(w)\n    x = all /size\n    other(x)\n    y = 1\n  end\n  def more(z); \"a/b\"; end\n  def helper(a); a; end\n  def other(a); a; end\n  def size; 1; end\nend", ["A.go -> A.helper", "A.go -> A.other", "A.go -> A.size"]],
    ["a variable with the name of the method that fills it", "class A\n  def go\n    total = total()\n    puts total\n  end\n  private\n  def total; 1; end\n  def never; 1; end\nend", ["A.go -> A.total", "-never"]],
    ["a regular expression at the start of a line", "class B\n  def self.a(url)\n    /it's/.match(url)\n  end\n  def go\n    helper(1)\n    'it'\n  end\n  def helper(x); x; end\nend", ["B.go -> B.helper"]],
    ['a local variable with the name of a method', 'def app\n  1\nend\ndef make\n  2\nend\ndef go\n  app = lambda { |env| [app, make] }\n  app\nend\ntask :x do\n  app = make\n  puts app\nend\ndef other\n  app\nend', ['go -> make', '!go -> app', '!__file__ -> app', 'other -> app']],
  ],
};

async function read(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'language-links-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const graph = buildGraph(await parseProject(root, { useCache: false }), root);
  const isOne = Object.keys(files).length === 1;
  const short = (id: string) => isOne ? id.slice(id.indexOf('::') + 2) : id;
  const possible = graph.filterNodes((_id, node) => node.metadata?.possibleUses || node.possibleUses).map(short);
  const dead = analyzeDeadCode(graph, root, { includeLowConfidence: true }).symbols.filter(symbol => symbol.confidence !== 'low').map(symbol => symbol.name);
  return { links: graph.edges().map(edge => `${short(graph.source(edge))} -> ${short(graph.target(edge))}`), possible, dead };
}

describe.each([...Object.entries(CASES), ...Object.entries(FOUND)])('links in %s', (language, cases) => {
  it.each(cases)('%s', async (_what, files, expected) => {
    const { links, possible, dead } = await read(typeof files === 'string' ? { [MAIN[language]]: files } : files);
    const found = expected.map(item => {
      if (item[0] === '!') return links.includes(item.slice(1)) ? item.slice(1) : item;
      if (item[0] === '?') return possible.some(id => id === item.slice(1) || id.endsWith(`::${item.slice(1)}`)) ? item : `not possible: ${item.slice(1)}`;
      if (item[0] === '-') return dead.includes(item.slice(1)) && !possible.includes(item.slice(1)) ? item : `used: ${item.slice(1)}`;
      return links.includes(item) ? item : `missing: ${item}`;
    });
    expect(found, `links: ${links.join(', ')}; possible: ${possible.join(', ')}; dead: ${dead.join(', ')}`).toEqual(expected);
  });
});

it('functions that share a name can be used from outside when one of them can', async () => {
  const root = mkdtempSync(join(tmpdir(), 'language-links-'));
  roots.push(root);
  writeFileSync(join(root, 'A.java'), 'public class A {\n  static String[] frames(String text) { return null; }\n  public static String[] frames(Throwable t) { return frames("x"); }\n}');
  const graph = buildGraph(await parseProject(root, { useCache: false }), root);
  expect(graph.getNodeAttribute('A.java::A.frames', 'exported')).toBe(true);
});

it('one value that can\'t be followed does not stop the others', () => {
  const symbol = (name: string): SymbolNode => ({ id: `a.rs::${name}`, name, kind: 'function', filePath: 'a.rs', startLine: 1, endLine: 1, exported: false });
  const uses = [['a.rs::go', 1, ['member', ['typed', null], 'run'], true], ['a.rs::go', 1, ['name', 'help'], true]] as unknown as TokenFacts['uses'];
  const file: ParsedFile = { filePath: 'a.rs', symbols: [symbol('go'), symbol('run'), symbol('help')], edges: [], tokens: { language: 'rust', imports: [], packages: [], classes: {}, results: {}, extensions: [], open: [], uses } };
  expect(resolveTokens([file], tmpdir())).toMatchObject({ added: 1, failed: 1 });
  expect(file.edges.map(edge => edge.target)).toEqual(['a.rs::help']);
  expect(file.symbols[1].metadata?.possibleUses).toBe(1);
});

it('the same links come from files with Windows line ends', async () => {
  const code = '#define TWICE(x) \\\n  ((x) * 2)\n#define RUN run\nstatic int run(int a) { return TWICE(a); }\nint main(void) { return RUN(1); }\n';
  const graphs = [];
  for (const source of [code, code.replaceAll('\n', '\r\n')]) {
    const root = mkdtempSync(join(tmpdir(), 'depwire-lines-'));
    roots.push(root);
    writeFileSync(join(root, 'main.c'), source);
    const graph = buildGraph(await parseProject(root, { useCache: false }), root);
    graphs.push({ edges: graph.mapEdges((_, attributes, from, to) => [from, to, attributes.kind, attributes.line]), nodes: graph.mapNodes((id, attributes) => [id, attributes.startLine, attributes.endLine]) });
  }
  expect(graphs[0].edges.length).toBeGreaterThan(2);
  expect(graphs[1]).toEqual(graphs[0]);
});

it('words in the text of a Swift attribute do not make a type private', async () => {
  const root = mkdtempSync(join(tmpdir(), 'language-links-'));
  roots.push(root);
  writeFileSync(join(root, 'A.swift'), '@available(*, deprecated, message: "private = old") public struct Pub { }');
  const graph = buildGraph(await parseProject(root, { useCache: false }), root);
  expect(graph.getNodeAttribute('A.swift::Pub', 'exported')).toBe(true);
});
