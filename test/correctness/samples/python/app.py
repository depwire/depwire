from barrel import imported


class Engine:
    def run(self):
        return 1


class App:
    def __init__(self):
        self.engine = Engine()

    def go(self):
        return self.engine.run()


def _direct(x):
    return x


def _passed(x):
    return x


def _stored(x):
    return x


def _unused(x):
    return x


def main():
    table = {"step": _stored}
    app = App()
    return _direct(1) + list(map(_passed, [1]))[0] + table["step"](1) + app.go() + imported()


main()
