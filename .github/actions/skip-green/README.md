# `skip-green` — do not re-run what this pull request already proved

Selection (`affected-plan`) is cumulative on purpose: every push diffs against
the merge base with the default branch, so only the latest run gates the merge
button. The cost is that push 3 of a PR re-runs push 1's tests even when push 3
changed nothing those tests can see. This action is the complement: a test that
an earlier **green** run of the same lane on the same PR passed **with identical
inputs** is reported as skipped and does not run.

## How it decides

1. `affected-plan` hashes each selected test's **inputs** into the plan
   (`inputs: { test: hash }`, `lib/inputs.mjs`): the test file plus its
   transitive **value** import closure, and the lane's declared **global**
   inputs (`lanes.<lane>.skipGreen.globals` in the consumer's config — the
   lockfile, the workspace manifest, vitest configs, setup files, a database
   lane's migrations). Each file enters as `<mode> <blob sha> <path>` from
   `git ls-tree` of the PULL REQUEST HEAD (`inputs-ref`, FUT-4549), never the
   merge commit, so a merge to main the PR did not make retires no proof; a
   file only the merge commit has (main's alone) is left out, a declared global
   that is not a module and that only the head still has (main deleted or
   renamed it) stays in (FUT-8908), and a main-only
   break is the daily full run's to catch. Two trees with identical counted
   entries hash alike.
   A test whose closure reaches an unresolvable import gets `null`: no hash,
   never skippable.
   A committed file the plan ROUTES to a suite (one it reads off disk with
   `readFileSync` — a manifest, a YAML, a ledger) joins that suite's inputs
   too: the closure cannot see it, the route says the suite's verdict depends
   on it. So does every migration, for a test the consumer's `database` block
   names as a migration reader, carrier or always-run file, and every schema
   file for a schema reader (the 2026-09-30 audit, F1).
   A global that is itself a **module** — a setup file, a vitest config, the
   runner script — brings its own transitive import closure along (F3b); a
   module global the graph cannot reach, or whose closure is blind, withholds
   EVERY hash of the lane. And a change to a global that nothing routes plans
   the **full** suite (F3a): selection walks imports, and nothing imports a
   setup file. The manifest names the construction its hashes came from
   (`inputs: <inputsVersion>`); a wider construction retires older manifests
   rather than matching them.
2. **`filter`** (in the plan job, before the matrix is sized) reads the
   manifest an earlier green run left in the Actions cache and drops every
   planned test whose hash matches its recorded one — unless the test is on the
   consumer's **always-run** list. The plan document is rewritten in place:
   `tests` shrinks, `skipped: [{ test, greenAt, greenRun }]` says what was
   skipped and which run earned it, `mode` becomes `none` when nothing is
   left, and `counts.shardTotal` is re-sized by the plan's own rule.
3. **`record`** (after the matrix, in a lane whose result is `success`) merges
   the run's hashes into the manifest and the workflow saves it under
   `green-<lane>-<key>-pr<N>-<run_id>`; the next run restores by the
   `green-<lane>-<key>-pr<N>-` prefix, so the newest green manifest of the PR
   wins. `<key>` is the workflow's hash of how the lane runs: its Node
   version, its commands, the repository variables, and the engine's
   execution identity. That last part is `lane-verdict`'s `scoped-identity`
   for `monorepo-tests.yml` (FUT-4550): that workflow, the actions it names
   transitively (without their tests and docs) and the modules they import,
   with the caller's workflows read at the PR head (FUT-4549). Changing how
   the lane runs therefore retires every entry, and nothing else does (see
   [What retires a manifest](#what-retires-a-manifest)).
4. **`shard`** (inside each shard, after its tests — FUT-4548) keeps a lane
   that did NOT pass from throwing its green shards away. A shard whose test
   step exited 0 writes the hashes of the files of its OWN list (the
   lane-timings leg, or the plan at one shard; a shard split by the runner's
   `--shard` cannot name its files and writes nothing) that its JUnit shows
   RUNNING — at least one executed test case, no failure or error (FUT-4563: a
   planned file the runner never collected exits 0 too, and used to be
   recorded green). Green lanes record from these shard records as well, never
   from the plan's whole list; a shard whose test step FAILED writes an
   eviction of its whole list. When the matrix failed or was cancelled,
   `<lane>-green-shards` merges them (`record` with `shard-records`): green
   lists are recorded, and evicted entries are DELETED — on a failed lane also
   the leg of every shard that left no record — so a test green at an earlier
   head and red now is never skipped on that old proof.

   The real-PostgreSQL job is one shard and records in the job itself: green
   from its plan, red through the same `shard` and `record` modes, so what did
   not run clean loses its entry there too. It uploads no shard record.

One limit, the same in every lane: an eviction counts only once it is SAVED. If
the cache save fails, or an earlier attempt of the run already saved that key (a
cache key is written once), the older manifest is still the newest one, and the
next `enforce` push can skip the test on it.

## What retires a manifest

A test's own proof is retired by a change to its hash (its file, its import
closure, a lane global). The whole manifest is retired when `<key>` moves:

| change | manifest |
|---|---|
| the lane's Node version, a command, a repository variable | retired |
| `monorepo-tests.yml`, an engine action it runs, or a module one of those imports | retired |
| the caller's workflow files at the PR head | retired |
| a `v2` move that touches only other workflows, actions the lanes never run, or any `__tests__/` or `*.md` | kept |
| a merge to the consumer's `main` that the PR did not make | kept (the PR head is what is hashed) |
| the scoped identity cannot be computed | nothing reused: an empty key reuses nothing |

## Shadow first

`policy: shadow` decides, prints `would skip: <test> — green at <sha> (run N)`
and runs everything anyway. A week of shadow with no "would have skipped, then
failed" is the evidence to flip to `enforce`; a single such case is a hole in
the hash (or a non-hermetic test for the always-run list) to fix first.

## One lane on another policy

`monorepo-tests.yml` takes the policy of both lanes as `skip-green`. Its
`integration-skip-green` input overrides it for the integration filter and the
real-PostgreSQL filter; empty, the default, follows `skip-green`. Only the
policy moves: `skip-green` still decides whether the lanes hash, restore and
record at all, and `<key>` does not read the input, so a run under one policy
reads what a run under the other recorded.

## What never happens

| situation | outcome |
|---|---|
| no manifest, unreadable manifest, another lane's manifest | nothing skipped |
| a manifest whose hashes were made with another `inputsVersion` (a narrower construction) | nothing skipped — old proofs are retired, not trusted |
| plan without `inputs` (lane did not opt in), plan not `narrowed` | nothing skipped |
| test with `null` inputs (unresolved import in its closure) | runs |
| test whose closure reaches a file git does not track (a workspace package's built `dist/` present at plan time wins over its `src/` — plan on a CLEAN checkout, before any install or build) | runs; the plan log says `N with a closure file git does not track` |
| test on the always-run list, or the list cannot be read | runs (all run, if the list is unreadable) |
| lane result is `failure` or `cancelled` | only green SHARDS' lists are recorded; every file a red shard ran (and, on `failure`, every shard that left no record) is evicted |
| a shard's test step failed, its lane log clean of unattributed errors | its clean files (every case passed, collected) are recorded; the failed and the unreached are evicted |
| a shard's test step failed with an unhandled error, a crashed or timed-out worker, or an unreadable log | nothing of it is recorded; its whole list is evicted |
| a planned file the shard's JUnit does not show running (not collected, all skipped) | not recorded, whatever the exit code |
| a shard with no readable JUnit, or a `node:test` report (no file attribution) | that shard records nothing green |
| a shard split by the runner (no leg list, more than one shard) | that shard records nothing |
| lane result is anything else (`skipped`, empty) | nothing recorded |
| push / dispatch runs | the workflow never calls this: the full suite skips nothing |

Tests: `__tests__/filter.test.mjs`, `__tests__/record.test.mjs`,
`__tests__/shard.test.mjs`, `__tests__/record-shards.test.mjs` (the shard
records and eviction), and
`../affected-plan/__tests__/inputs.test.mjs` for the hash; the wiring in
`monorepo-tests.yml` is pinned by `.github/workflows/__tests__/skip-green-wiring.test.mjs`
and `skip-green-shard-wiring.test.mjs`.
