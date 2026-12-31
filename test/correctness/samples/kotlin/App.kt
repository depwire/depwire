class Engine {
    fun run(): Int { return 1 }
}

class App {
    private val engine: Engine = Engine()

    fun go(): Int { return engine.run() }
}

private fun direct(x: Int): Int { return x }
private fun passed(x: Int): Int { return x }
private fun stored(x: Int): Int { return x }
private fun unused(x: Int): Int { return x }

private fun apply(step: (Int) -> Int, x: Int): Int { return step(x) }

fun main() {
    val table = mapOf("step" to ::stored)
    val app = App()
    println(direct(1) + apply(::passed, 1) + table["step"]!!(1) + app.go())
}
