class Engine {
public:
  int run() { return 1; }
};

class App {
  Engine engine;
public:
  int go() { return engine.run(); }
};

static int direct(int x) { return x; }
static int passed(int x) { return x; }
static int stored(int x) { return x; }
static int unused(int x) { return x; }

static int apply(int (*step)(int), int x) { return step(x); }

int main() {
  App app;
  int (*table[])(int) = { stored };
  return direct(1) + apply(passed, 1) + table[0](1) + app.go();
}
