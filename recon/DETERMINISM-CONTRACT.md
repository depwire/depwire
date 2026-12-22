# Determinism contract

**Approved on 22 December 2026, before any code was written.** The approved
definition fails on 1.29.3 when the language setting or the time zone changes.
This contract fixes that in two releases: release A corrects the output without
touching the graph format, and release B changes the format once. Release A's
results are in section 7. Release B has not started.

MUST and MUST NOT are requirements. Base: depwire main `b6ce9d3` (1.29.3).

## 1. The guarantee

Approved on 22 December 2026:

> The same file contents and relative paths, the same options and the same Depwire version give byte-identical output on every supported machine, operating system, language setting and time zone.

1. Every input MUST be named and hashed. This includes git history up to a stated commit, npm advisory data and any model file.
2. Run details (times, durations, the absolute folder path) MUST sit in a separate block outside the guarantee.
3. Facts and estimates MUST be labelled. An estimate MUST NOT add a graph edge, change the `safe` verdict or change the health score.

**Covered:** the saved graph, all JSON and SARIF output, every MCP answer, SDK return values, generated Markdown docs, and the data behind the visual pages.

**Not covered:** progress messages and log lines, how a visual page looks on screen, and claims and decisions, which record events and rightly carry a time and a random id.

## 2. What varies today

Tested on the published npm 1.29.3, on the CLI's own repository, one change at a time. Timestamps were removed before comparing.

| Change | Result | Verdict |
| --- | --- | --- |
| Folder location | Only `projectRoot` and `parsedAt` differ | Run details |
| Node 22 to Node 24 | Only the parse time in `ARCHITECTURE.md` differs | Run details |
| Time zone, main commands | Only the parse time in `ARCHITECTURE.md` differs | Run details |
| Time zone, `temporal --strategy monthly` | Different commits are chosen | Fails |
| Language setting (English to Lithuanian) | Order changes in the saved graph and `affected`; numbers and tables change in all 13 Markdown docs | Fails |

Health, dead code, security, query, verify-change and diff JSON were identical in every row above, apart from timestamps.

Three of these are wrong answers, not only unstable ones:

- **Temporal picks different history.** On a six-commit test project, UTC chose commits 1, 2, 4 and 6. Dubai time chose 1, 3 and 5.
- **A docs table sorts wrongly.** In Lithuanian, `CONVENTIONS.md` puts 6,684 variables at the bottom, because the code reads "6 684" back as 6.
- **`DEAD_CODE.md` states the wrong version.** It says "Depwire 0.9.7", or the version of whichever npm project launched it.

One related bug was reproduced: a `|` in a commit message cuts the message short and replaces the author's name in temporal snapshots.

## 3. Release A: correct the output, keep the format

Release A MUST NOT add, remove or change any node, edge, score or verdict. `formatVersion` stays 2 and `RESOLUTION_VERSION` stays 14, so stored Cloud graphs stay valid.

| Requirement | Where |
| --- | --- |
| Text MUST be sorted by code point with the existing `compareCanonical`. `localeCompare` MUST NOT be used for output. | 29 uses, including `src/graph/index.ts:24`, `src/graph/queries.ts:294,399`, `src/tools.ts:404`, `src/mcp/tools.ts:1208`, `src/commands/affected.ts:88` |
| Every sort MUST end in a unique key (path, then line, then id), above all before a list is cut short. | `src/graph/queries.ts:87,428`, `src/graph/dependency-paths.ts:87,92`, `src/mcp/tools.ts:1298,1361`, `src/security/scanner.ts:84,92`, `src/docs/*` |
| Numbers and dates in output MUST use one fixed English format, and dates MUST be UTC. | `src/docs/templates.ts:54,61`, `src/temporal/index.ts:110,137`, `src/mcp/tools.ts:1648`, `src/dead-code/display.ts:128,136` |
| Docs MUST sort on numbers, never on formatted text. | `src/docs/conventions.ts:396` |
| Weekly and monthly sampling MUST group commits in UTC. | `src/temporal/sampler.ts:61,62,103,131` |
| Git log fields MUST be split on a character that cannot appear in a message. | `src/temporal/git.ts:13` |
| Docs MUST show the running version. The date and parse time MUST move from the Markdown files to `metadata.json`. | `src/docs/dead-code.ts:35`, `src/docs/architecture.ts`, the other docs generators |

**What people will notice:** capital letters sort before small ones in lists. Regenerating docs on unchanged code gives no diff in the Markdown files.

## 4. Release B: one change to the graph format

Release B sets `formatVersion` to 3 and raises `RESOLUTION_VERSION`. It MUST ship together with the graph correctness fixes (step 2 of the plan), so stored graphs are re-parsed once, not twice.

### Saved graph, version 3

| Field | Rule |
| --- | --- |
| `formatVersion` | 3. Readers MUST reject other versions and ask for a re-parse, as they do today. |
| `receipt` | New, never null. See below. |
| `files`, `nodes`, `edges`, `reExportSites` | Same content, in code-point order. Nodes sort by id. Edges sort by source, target, kind, file, line. |
| `edges[].basis` | New, never null. `resolved`: the target was found by following the language's import and scope rules. `matched`: the target was chosen by comparing text, such as an API path with a route. |
| `externalRoots` | New array, empty by default. Lists each folder allowed by `--allow-external-roots`, with its reason. |
| `metadata` | Keeps the four counts. `parsedAt` leaves. |
| `run` | New, outside the guarantee: `parsedAt` and `projectRoot`. |

Health's `timestamp`, and the security scan's `scannedAt` and `projectRoot`, MUST move to a `run` block in the same way.

### Receipt

| Field | Rule |
| --- | --- |
| `depwireVersion` | The running version. |
| `inputHash` | SHA-256 over the sorted list of relative paths and the bytes of every source and configuration file read. |
| `options` | Only options that differ from the default, in sorted order. |
| `external` | One entry per outside input: name, SHA-256 and, for git history, the commit. Empty when none was used. |

- The absolute path MUST NOT enter `inputHash`. The existing cache fingerprint in `src/parser/inputs.ts` includes it, so it cannot be reused as it is.
- Configuration read from above the project, such as a parent `go.mod` or an extended `tsconfig`, MUST be hashed under its relative path.
- `connect_repo` and the saved graph MUST carry the full receipt. Other MCP answers MUST carry only the version and the first 16 characters of the hash, to save tokens.

### Graph rules

- Folder listings that decide a target MUST be sorted first: `src/parser/go.ts:470`, `kotlin.ts:798`, `java.ts:903`, `swift.ts:642`, `csharp.ts:670`, `workspace.ts:115,156`.
- Import paths MUST match file names exactly, including capitals, on every operating system.
- Files outside the project MUST NOT be read as source unless `--allow-external-roots` names the folder (roadmap 16).
- Two declarations MUST NOT share one id (roadmap 17).
- Before coding, every parser MUST be listed with the basis of each edge it creates. An edge whose basis is unclear MUST be `matched`.
- `basis` MUST NOT change scores or verdicts in this release.

### Who has to change

Every consumer that reads a moved field, and every stored graph, which needs one
re-parse. The list is kept with the release plan.

## 5. Gates and predictions

### Gates

1. CI MUST hash every covered output for a fixed set of test projects on Linux, Windows and macOS. All hashes MUST match. macOS is not in CI today.
2. On Linux, CI MUST repeat the check in English and Lithuanian, in UTC and Asia/Dubai, and with and without the parse cache.
3. In release A, only the declared run fields may be removed before hashing. In release B, only the `run` block may be removed.
4. A test MUST fail if `localeCompare`, `toLocaleString`, `toLocaleDateString` or local-time date calls return to code that produces output.
5. A separate verifier MUST pass the pull request on a fresh clone, as for 1.29.3.

### Predictions, fixed before any code

Measured on `b6ce9d3` with the same method as section 2. A miss MUST be explained before merge.

| Prediction | Release |
| --- | --- |
| 8,912 nodes and 5,302 edges, unchanged, with the same ids | A |
| `reExportSites` keeps the same 92 entries; only their order may move | A |
| Health scores and the 91 security findings are unchanged; finding numbers may move | A |
| Both time zones choose commits 1, 2, 4 and 6 on the six-commit project | A |
| English and Lithuanian outputs are byte-identical, docs included | A |
| All 6 `rest-api` edges are `matched` | B |
| The 411 shared ids on Drizzle fall to 0, so its node count rises | B |
| Health scores on this repository do not move because of the format change alone | B |

## 6. Rulings included in the approval

Approving the contract accepts these four recommendations.

| Question | Recommendation | Reason |
| --- | --- | --- |
| One release or two? | Two | Release A fixes wrong answers now, with no Cloud re-parse. The plan had proposed one. |
| Follow the user's language in numbers and dates? | No, one fixed English format | Output that follows the computer's language cannot be identical. |
| Put a receipt in every MCP answer? | Yes, the short form | An agent can prove which code and version an answer came from. |
| Match import capitals exactly on macOS and Windows? | Yes | Otherwise a Mac may show an edge that Linux does not. |

### Not in this contract

- Matching mistakes themselves. Example: this repository's `temporal.js` is linked to a Python test fixture. Release B labels such edges; the correctness fixes remove them.
- False "unused" results in `find_dead_code`, which belong to the correctness fixes.
- Error flags on MCP answers. The three failed calls tested did not set `isError`. That needs its own small change.
- Evidence from git history and duplicate detection, which are later steps.

### Limits of the evidence

- **Not run:** macOS, Windows, the live npm audit, weekly sampling, the visual pages, and languages other than English and Lithuanian.
- **From reading the code only:** the folder-listing risk, and the claim that capitals resolve differently on macOS and Windows. On Linux, importing `./foo` when the file is `Foo.ts` gave no edge.
- **Cut-off lists:** a different language could in principle change which search results are shown. 30 searches showed no such case.
- The 411 figure for Drizzle comes from the roadmap and was not measured again.

## 7. Release A: results

Measured on a clone of `b6ce9d3` with this change built, against npm 1.29.3.

| Prediction | Result |
| --- | --- |
| 8,912 nodes and 5,302 edges, same ids | Held. Both lists are identical, order included. |
| Same 92 `reExportSites` entries | Held. Only their order moved. |
| Health scores and 91 security findings | Held. Health differs only in its timestamp. |
| Commits 1, 2, 4 and 6 in both time zones | Held. The snapshot files are identical. |
| English and Lithuanian identical, docs included | Held, with the time zone changed to Asia/Dubai as well. |

Dead code, affected, query, verify-change and diff JSON are identical to 1.29.3.

### Addition to section 3

`HEALTH.md` listed earlier health checks, so each run changed the file, and so
did deleting `.depwire`. A record of runs cannot sit inside the guarantee. The
table is gone from `HEALTH.md`; `depwire health` still compares with the previous
check, and `.depwire/health-history.json` still keeps them all.

### Changes in the docs that follow from the rules

- `CURRENT.md` and `DEPENDENCIES.md` cut long lists at 100 rows. Sorting first by
  code point means some lists now show other rows. The totals are the same.
- Where two dependency chains or two cluster names tie, `DEPENDENCIES.md`,
  `HISTORY.md` and `ONBOARDING.md` can now show the other one.
- The title of `DEAD_CODE.md` was "1.29.3 - Dead Code Analysis". It is now "Dead
  Code Analysis", with the running version in the header.

### How the gates are met

- Gates 1 to 3: `scripts/check-determinism.mjs` and the `determinism` jobs in CI.
  Until release B, the script also removes the project path before hashing.
  It covers the JSON commands, docs, temporal snapshots, page data, MCP answers
  and library values, and fails when an MCP tool has no check. The one covered
  tool left out is `update_project_docs`, which always fails in the built server.
  Durations and the address a page is served on are run details, so they are
  left out too.
- Gate 4: `test/determinism.test.ts`.
