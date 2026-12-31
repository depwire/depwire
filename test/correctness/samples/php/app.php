<?php

class Engine
{
    public function run(): int { return 1; }
}

class App
{
    private Engine $engine;

    public function __construct() { $this->engine = new Engine(); }

    public function go(): int { return $this->engine->run(); }
}

function direct(int $x): int { return $x; }
function passed(int $x): int { return $x; }
function stored(int $x): int { return $x; }
function unused(int $x): int { return $x; }

function main(): int
{
    $table = ['step' => stored(...)];
    $app = new App();
    return direct(1) + array_map('passed', [1])[0] + $table['step'](1) + $app->go();
}

main();
