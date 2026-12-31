package main

type Engine struct{}

func (e *Engine) Run() int { return 1 }

type App struct{ engine *Engine }

func (a *App) Go() int { return a.engine.Run() }

func direct(x int) int { return x }
func passed(x int) int { return x }
func stored(x int) int { return x }
func unused(x int) int { return x }

func apply(step func(int) int, x int) int { return step(x) }

func main() {
	table := map[string]func(int) int{"step": stored}
	app := &App{engine: &Engine{}}
	println(direct(1) + apply(passed, 1) + table["step"](1) + app.Go())
}
