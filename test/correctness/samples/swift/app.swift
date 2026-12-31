class Engine {
    func run() -> Int { return 1 }
}

class App {
    private let engine: Engine = Engine()

    func go() -> Int { return engine.run() }
}

private func direct(_ x: Int) -> Int { return x }
private func passed(_ x: Int) -> Int { return x }
private func stored(_ x: Int) -> Int { return x }
private func unused(_ x: Int) -> Int { return x }

private func start() -> Int {
    let table: [String: (Int) -> Int] = ["step": stored]
    let app = App()
    return direct(1) + [1].map(passed)[0] + table["step"]!(1) + app.go()
}

print(start())
