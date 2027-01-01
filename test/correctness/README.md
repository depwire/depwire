# Correctness checks

Each check compares Depwire's answers with the truth, and records what is still wrong. A new wrong answer fails, and so does a corrected one until its record is updated. The records only shrink on purpose.

| Check | Where the truth comes from | Record |
|---|---|---|
| `languages.test.ts` | Links written down by hand for the small programs in `samples/` | `known-gaps.json` |
| `safe-deletion.test.ts` | Files that another file still loads | `KNOWN_GAPS` in the test |
| `node scripts/check-correctness.mjs` | The TypeScript compiler, on two public repositories at fixed commits | `repositories.json` |
| `judge.test.ts` | Small projects in which the real links are known, to check that script itself | the test |

`npm test` runs the first two. CI runs the third as "Correct answers"; run `npm run build` before running it yourself. Record a new result with `--update`, and say in the pull request why it moved. The record lists every wrong answer, so one link lost and another gained still fails.

The compiler check covers functions, methods and "high" dead code in JavaScript and TypeScript. It does not cover other languages, links between services, or types.

The compiler decides which functions exist. One that Depwire has no symbol for counts as unknown, and links to it count as missing. Links that come from file level are checked only by whether the file refers to the target. Mentions in comments are not uses.
