struct Engine:
    fn run(self) -> Int:
        return 1


struct App:
    var engine: Engine

    fn go(self) -> Int:
        return self.engine.run()


fn direct(x: Int) -> Int:
    return x


fn passed(x: Int) -> Int:
    return x


fn stored(x: Int) -> Int:
    return x


fn unused(x: Int) -> Int:
    return x


fn apply(step: fn (Int) -> Int, x: Int) -> Int:
    return step(x)


fn main():
    var table = stored
    var app = App()
    print(direct(1) + apply(passed, 1) + table(1) + app.go())
