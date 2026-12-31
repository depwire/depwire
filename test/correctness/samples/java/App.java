import java.util.List;
import java.util.function.IntUnaryOperator;

class Engine {
  int run() { return 1; }
}

public class App {
  private final Engine engine = new Engine();

  int go() { return engine.run(); }

  private static int direct(int x) { return x; }
  private static int passed(int x) { return x; }
  private static int stored(int x) { return x; }
  private static int unused(int x) { return x; }

  private static int apply(IntUnaryOperator step, int x) { return step.applyAsInt(x); }

  public static void main(String[] args) {
    IntUnaryOperator table = App::stored;
    App app = new App();
    System.out.println(direct(1) + apply(App::passed, 1) + table.applyAsInt(1) + app.go());
  }
}
