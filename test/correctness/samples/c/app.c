typedef int (*Step)(int);
struct Table { Step step; };

static int direct(int x) { return x; }
static int passed(int x) { return x; }
static int stored(int x) { return x; }
static int unused(int x) { return x; }

static int apply(Step step, int x) { return step(x); }

int main(void) {
  struct Table table = { .step = stored };
  return direct(1) + apply(passed, 1) + table.step(1);
}
