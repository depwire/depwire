using System;

class Engine
{
    public int Run() { return 1; }
}

class App
{
    private Engine engine = new Engine();

    public int Go() { return engine.Run(); }

    static int Direct(int x) { return x; }
    static int Passed(int x) { return x; }
    static int Stored(int x) { return x; }
    static int Unused(int x) { return x; }

    static int Apply(Func<int, int> step, int x) { return step(x); }

    static void Main()
    {
        Func<int, int>[] table = { Stored };
        App app = new App();
        Console.WriteLine(Direct(1) + Apply(Passed, 1) + table[0](1) + app.Go());
    }
}
