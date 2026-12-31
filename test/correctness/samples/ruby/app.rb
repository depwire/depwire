class Engine
  def run
    1
  end
end

class App
  def initialize
    @engine = Engine.new
  end

  def go
    @engine.run
  end
end

def direct(x)
  x
end

def passed(x)
  x
end

def stored(x)
  x
end

def unused(x)
  x
end

def main
  table = { step: method(:stored) }
  app = App.new
  direct(1) + [1].map(&method(:passed)).first + table[:step].call(1) + app.go
end

main
