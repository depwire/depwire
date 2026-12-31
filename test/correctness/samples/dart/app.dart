class Engine {
  int run() {
    return 1;
  }
}

class App {
  final Engine engine = Engine();

  int go() {
    return engine.run();
  }
}

int _direct(int x) {
  return x;
}

int _passed(int x) {
  return x;
}

int _stored(int x) {
  return x;
}

int _unused(int x) {
  return x;
}

int _apply(int Function(int) step, int x) {
  return step(x);
}

void main() {
  final table = {'step': _stored};
  final app = App();
  print(_direct(1) + _apply(_passed, 1) + table['step']!(1) + app.go());
}
