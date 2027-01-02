# Coupling and dead-code numbers in the health score

For 1.30.0. Atef approved the definition with the plan of 31 December 2026, and the score (C3) and the
rule for cycles (C2, last paragraph) on 2 January 2027.

## C1. What is counted

Coupling is the average number of other project files that a file is linked to.

- Two files are linked when one of them needs the other at run time. A pair counts once, whatever the
  number, kind or direction of the links between them.
- Links for types alone and possible uses don't count.
- Test files are left out, both as files and as the other end of a link. A test file is one in a test
  folder or with `.test.`, `.spec.` or `_spec.` in its name, as in `find_dead_code`. Go's `_test.go` and
  Python's `test_*.py` outside a test folder are not recognised yet and count as normal files.
- A file without links counts as 0.

## C2. When a link shows that one file needs another

Two kinds of link don't show it alone. They count only when the file also names something else of the
other file, and a type is enough:

- a link to a method or property. A call can reach a class through an interface or a callback, and the
  caller needs the interface and not that class. This is amendment 4 of the cycle contract.
- a link to a name that stands for several files at once: a Go package, or a module or namespace that
  several files open, as in Ruby and Kotlin. It names no single file. A method of such a module does:
  when the file names the module and calls its method, as in `App.log()`, it needs the file with the method.

A decorator counts from the decorated code.

The cycle dimension uses the same rule. The part about names that stand for several files is new there.

## C3. The score

`score = max(0, round(100 - 5 * average))`

| Linked files on average | 0 | 2 | 4 | 6 | 10 | 20 |
|---|---|---|---|---|---|---|
| Score | 100 | 90 | 80 | 70 | 50 | 0 |

There are no steps and no extra penalties for the largest file or for folders. The weight stays 25%.
The report gives the average, the largest number, the number of linked pairs and the number of files.

## C4. Dead code

The health score uses the number that `find_dead_code` gives at its default level, which is high plus
medium. Its share is taken from all symbols, as the other commands count them.
Code without a file system, such as `depwire-cli/graph`, can't run that search. It counts exported
functions, classes, enums and variables without a use or a possible use. Interfaces and type aliases are
left out, because `find_dead_code` never gives them more than low.

## C5. Versions

`dimensions_v` changes, so older history is not compared across this release. The changelog says that
scores move although the code did not change.

## Measured on 39 projects

| | 1.29.5 | New links, old formulas | This definition |
|---|---|---|---|
| Mean health score | 68.8 | 47.7 | 58.5 |

Most projects have 2 to 13 linked files per file. With the old formula, 25 of 39 projects get 20 points
or less for coupling, so it no longer tells them apart. The dead-code number of the health score was
higher than that of `find_dead_code` in 34 of 39 projects.
