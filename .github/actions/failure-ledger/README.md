# `failure-ledger`

Record what a failing run broke; answer, from a bare checkout, whether the next
push has anything worth replaying first.

Every selector in a CI pipeline answers *what could this diff have broken?*
Nothing answers the cheaper question a **fix push** actually asks — *is the
thing that was broken last time still broken?* — even though the failing run
computed that answer in full and then threw it away.

## The two modes

| mode | runs in | does |
|---|---|---|
| `record` | your final aggregate job, on a red run | reads the run's failed jobs, scrapes their logs for test files, writes + publishes the `ci-failure-ledger` artifact |
| `probe` | `monorepo-static.yml`'s retry gate, before any toolchain | finds the previous failed run's ledger (and older ones, when the gate stopped that run), drops what this checkout no longer has, reports `any` |

The gate itself is `monorepo-static.yml` — see **Replaying last run's failures
first** in `CONSUMING.md`. This action is the two ends it plugs into.

## The asymmetry that makes it safe

**Which lane** failed comes from the jobs API — the job's name, and the name of
the step whose conclusion is `failure`. Structured data the platform maintains.

**Which files** failed comes from scraping the job log, which is unavoidably a
guess about a runner's output format. So it may only ever **narrow**: a lane
whose files cannot be extracted is recorded under `unreplayable` rather than
replayed whole.

That asymmetry is what makes a log-scraped input acceptable here when it would
be indefensible in a test selector. The gate this feeds **can only ever fail
earlier, never green** — the real lanes still run in full behind it — so a
stale, partial or mis-scraped ledger costs seconds, not coverage.

Two consequences worth knowing before editing:

- **The log tail is not where the failure is.** Post-job cleanup writes ~20
  lines of git plumbing after the last step, and a step that fails midway is
  followed by every later step's output. The whole log is scanned and the
  failing step read from the API.
- **A per-workspace runner prints package-relative paths.** A sharded vitest
  lane runs with the package as cwd, so it prints `lib/x/__tests__/y.test.ts` —
  meaningless from the repo root where the replay runs. Those are re-anchored
  onto the workspace the runner last announced (`workspace-marker`). Getting it
  wrong is safe — the probe's existence check drops the path — but it is what
  makes those lanes replayable at all.

## A failure the gate itself replayed

A run stopped by its own retry gate never reaches the lanes, so its ledger names
the gate job and no test file. It may also name Lint or Type Check, which run
beside the gate; that changes nothing below. Read alone, that ledger would forget the failure
at the moment the gate confirmed it. So when the newest failed run's ledger names
the gate, the probe also reads the failed run before it, and so on, and stops
after the first ledger that does not name the gate. The document it leaves for
the replay is the newest one with the files of all of them, one union per lane,
less the files this checkout no longer has and the quarantined ones.

This matters most to a consumer whose plan may leave a test out of a pull
request: there the lane behind the gate does **not** run every test again, and
the ledger is what remembers one that failed. The walk reads at most
`MAX_LEDGERS` ledgers, within the one page of runs already listed, and an older
ledger that is missing, expired, unreadable or of another schema ends it with
what was collected.

## Why the job-name table is here and not in the consumer

`Tests / Unit Tests`, `Tests / Integration Tests`, `Quality / E2E Reliability`
and `Quality / E2E (affected only)` are names **this repo's workflows produce**.
A consumer holding a copy would be holding a hand-copied list of strings it does
not own: rename a job here and every consumer's ledger silently empties — no red
run, just a feature that stopped working.

So the table lives beside the workflows that emit the names, and a consumer
declares only the jobs **it** defines, through `extra-lanes`.

## What the consumer still owns

How to invoke its own runners. The probe hands `retry-gate-command` a ledger
already narrowed to surviving, non-quarantined files; the consumer decides which
of those its lanes can run and runs them — through the same code path the real
lane uses, so a replay that passes where the lane fails cannot happen.

## Scope

Only lanes whose failures **name files** are replayable. A gate lane fails as a
whole, and replaying one would need a table mapping CI step names to package
scripts — a hand-copied list that rots silently toward pointing at the wrong
command, which is the exact failure this design refuses elsewhere. Gate failures
are still recorded under `unreplayable`, so the artifact tells a human
everything a thirty-job run knew without opening thirty logs.

## Tests

`__tests__/ledger.test.mjs` is the one that matters most, because every way this
extractor can break is GREEN. A detector that stops recognising a format records
an empty ledger, the next run stands down politely, and nothing is red at any
point — so the tests are the only thing standing between a working feature and a
feature that merely looks like one.

**A fixture must be the bytes the logs API returns, not the log as a browser
renders it.** They are different, and the difference is invisible in a paste: a
runner colours its output, so vitest's badge really arrives as
`ESC[41mESC[1m FAIL ESC[22mESC[49m lib/x/y.test.ts`, with the escapes in exactly
the gap where `VITEST_FAIL` expects the path. `extractFiles` strips the CSI
family before matching, and `a colourised unit failure is extracted` pins that.
Its fixture is assembled from `String.fromCharCode(27)` rather than pasted,
because copying through any rendering surface silently removes the thing under
test.

That is not hypothetical. Every fixture here was once a browser copy, this
README claimed they were real runner output, twenty-one tests were green, and
the action had never extracted a single file from a single real run — found only
by staging a deliberate one-file failure in a consumer and reading what the
ledger recorded (12-apps/future-pay run 33019734835).

`__tests__/probe.test.mjs` pins the other direction: every way of being unsure
stands down. `__tests__/walk.test.mjs` pins the walk past runs the gate stopped,
and that the gate's job name is still the one `monorepo-static.yml` declares. All
three run in `self-test.yml`.
