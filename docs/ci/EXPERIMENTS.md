# CI experiments

Append results and corrections; retain failures and their explanations. Consumer
experiments also live in each caller's own CI log.

## E-001 — Explicit GitHub-hosted runner choice survives inherited variables

**Date:** 2026-09-30 · **Status:** Local proof complete; hosted proof pending

**Question:** can a public consumer explicitly keep every reusable job on
GitHub-hosted runners when its context contains a private `CI_RUNNER` label,
without changing existing private callers or repository settings?

**Baseline:** engine `2114b2a87467f1deb21139ed0edf79581f16f941` uses
`vars.CI_RUNNER || 'ubuntu-latest'` for all 18 jobs in `monorepo-static.yml`
(5), `monorepo-tests.yml` (9), `commitlint.yml` (1) and
`post-merge-regen.yml` (3). It has no caller input. Observing a GitHub-hosted job
under an empty variable does not prove isolation from an inherited fleet label.

**Method:** add optional string input `runner`, default empty, and make every
job choose `inputs.runner || vars.CI_RUNNER || 'ubuntu-latest'`. No runner
infrastructure, permissions, repository variables, or AWS settings change.
`runner-override.test.mjs` evaluates the actual shipped expressions with
`runner=ubuntu-latest` and inherited `future-pay-ci`; checks a second explicit
label, the existing private fallback, and the default; mutates each of the 18
jobs to remove the override; and swaps priority to show the unsafe fleet choice.
The declaration contract checks type, optionality and default. The hosted
Self Tests workflow explicitly invokes the new suite.

**Results:**
- Run `node --test .github/workflows/__tests__/runner-override.test.mjs` with the
  original four workflow files and original Self Tests file: **8 passed,
  9 failed**, exit 1. The missing declaration, missing caller priority and
  missing hosted suite invocation are rejected.
- The first full local aggregate on the changed files produced **294 passed,
  1 failed**. The existing `runner-selection.test.mjs` deliberately required
  the old expression for every reusable job. Independent review found the same
  mismatch. The guard was kept and taught to expect the exact input-first form
  only when the workflow actually declares `runner`; all other workflows still
  require the old exact fallback, and the pinned-job exceptions remain.
- Re-run `node --test .github/workflows/__tests__/*.test.mjs
  .github/actions/vitest-signal-guard/__tests__/*.test.mjs`: **318 passed,
  0 failed, 0 skipped**, 9.59 seconds. This materialized tree also contains the
  separately reviewed full-suite guard from #157; those files are not part of
  the runner change.
- Independent closed-list review after the correction: runner selection,
  runner override and declared inputs **72/72**, 161.8 ms; zero unresolved
  findings. `actionlint` 1.7.7 passes all five changed workflows with optional
  external shellcheck/pyflakes disabled.

**Why:** an explicit per-call value takes precedence; empty preserves the
existing variable and default. This supports public GitHub-hosted callers and
private fleets without an organization-wide settings change. Regeneration's
existing ephemeral-per-job secret-isolation requirement remains in force.
No measured billing or speed reduction is claimed.

**Hosted evidence:** pending. GitHub connector reads began returning HTTP 401
Unauthorized at 16:00 UTC before publication. After access is restored, publish
the scoped PR, verify its exact-head checks and actual suite count, append the
run/job links here, and verify the normal release. Consumers then pin that
release and supply `runner: ubuntu-latest` on every call, with their own
positive/negative assertions and observed GitHub-hosted job metadata. A local
expression result alone is not reported as a hosted run.

**Regression watch:** all 18 jobs must honor the override, including plan,
signal, verdict and regeneration jobs. Empty input must preserve private
`CI_RUNNER`; empty input and variable must fall back to `ubuntu-latest`.
`runner-selection.test.mjs` rejects an input expression in an undeclared
workflow; `runner-override.test.mjs` catches missing/ignored/wrong-priority
inputs; `declared-inputs.test.mjs` catches undeclared input reads. No permission
or infrastructure change is part of this experiment.

**Publication isolation (2026-09-30, 16:21 UTC):** connector access recovered.
The runner change is published separately on current main `2114b2a`, excluding
#157's pending full-suite guard so it cannot release that guard prematurely.
The isolated workflow/guard aggregate passes **286/286**, zero skips, in 1.42 s;
actionlint again passes all five changed workflows. The 318 count above refers
to the earlier combined local tree, not this isolated PR. Private caller fallback
behavior remains unchanged. Hosted verification is still pending.

**Hosted proof (2026-09-30):** source head
`2549ff61a619dbc6588ea397f298f62a45e3717f` ran
[Self Tests 36743687944](https://github.com/12-apps/ci/actions/runs/36743687944).
[Action script tests 109984347476](https://github.com/12-apps/ci/actions/runs/36743687944/job/109984347476)
completed successfully. The actual log records the runner override suite at
16:23:03 UTC: **17 tests, 17 pass, 0 fail, 0 skipped**, 83.76 ms. It includes
all 18 missing-override mutations and each inherited-first negative, with the
explicit public and unchanged private/default cases. The existing runner
selection step, including its imported declaration/timeout checks, logs
**32/32**, 121.84 ms. Declared inputs and workflow permissions also passed.
[Runner image 109984347781](https://github.com/12-apps/ci/actions/runs/36743687944/job/109984347781)
passed its build and smoke check; the empty-matrix case was intentionally
skipped. These are fixture timings, not a workload speed or billing claim.

This documentation-only head must pass its own exact-head checks before merge.
The first source head's CodeQL analysis was still running when this addendum
was written, and is not counted as completed evidence here. The normal release
and real consumer runner metadata remain separate rollout checks.

## E-002 — Full-suite test execution is checked on every event

**Date:** 2026-09-30 · **Ticket:** FUT-2098 · **Status:** Proven source; final reconciliation checks pending

**Question:** can a successful push, dispatch or scheduled test command report
success when all cases are skipped? The old PR-only JUnit condition allowed it.

**Method:** #157 applies the existing opt-in execution guard to unit and
integration on every event, both within a one-shard job and over aggregate
multi-shard reports. Preserve empty plans, verified reuse and report opt-out;
restrict the label bypass to pull requests. Retain #158's XML parser correction
and #161's explicit runner precedence. The permanent wiring suite executes a
real Node runner plus the production parser under the shipped workflow conditions.

**Results and rejected behavior:**
- On baseline `102a864b`, existing checks passed 246/246, while the new wiring
  controls had 15 passes and 16 failures, including all 12 all-skipped combinations
  of push/dispatch/schedule, unit/integration and one/multiple shards.
- Corrected source `4f101f09` passed 278/278 local checks, zero skipped;
  independent reconciliation review passed 55/55 with no findings.
- Strict Vitest 3.2.7 proved the underlying problem: one skipped case exits 0,
  but the guard exits 1. One executed plus one skipped case passes both. Missing
  and malformed reports remain failures. No intentionally failing probe is merged.
- [Self Tests 36734581363](https://github.com/12-apps/ci/actions/runs/36734581363),
  [job 109952804649](https://github.com/12-apps/ci/actions/runs/36734581363/job/109952804649),
  actually logged 31/31 wiring and 24/24 guard checks. All exact-head checks,
  including CodeQL and runner image smoke, completed successfully; the empty
  matrix job was intentionally skipped.

**Consumer prerequisite:** FuturePay's full-unit command lacked `CI_JUNIT_DIR`.
Adding that alone failed on a warm Turbo cache because its XML was not a task
output. The fix writes/restores only each workspace's own XML and collects
disjoint root/app/package directories. The env-only attempt, missing-output
negative, real cold/warm controls, initial fixture Git-scope failure and fix,
commit-message enforcement recovery, and hosted counts are recorded in
[FuturePay E-019](https://github.com/12-apps/future-pay/blob/bc4708376e31cd9936cac999aa7134d4888b8c98/docs/ci/EXPERIMENTS.md#e-019--full-unit-junit-survives-cached-workspaces).
Closed #2283 is replaced by [#2297](https://github.com/12-apps/future-pay/pull/2297).
Its source run 36743367282 passed all 13 shards, 19,768 unit cases/77 reports and
4,595 integration cases/9 reports; installed gates including real cache controls
passed 49/49. Release of this full-event guard remains held until the consumer's
final head is green and merged. No manual full application-suite dispatch or
cost-saving claim is made.

**Runner reconciliation:** #161 released v2.49.0 at `ea880246` independently.
This PR preserves all 18 input-first runner choices, its runner tests and its
Self Tests invocation. The two new self-test steps both remain. The combined
local prototype previously passed 318/318; the new reconciliation head must
pass its own applicable local and hosted checks before merge. Normal release
verification and base-app's actual full-path proof follow before consumer merge.

**Regression watch:** `full-suite-signal.test.mjs` binds the actual workflow
conditions to executed cases, including zero-work/reuse/opt-out and PR-only label
controls. `check-test-signal.test.mjs` covers missing, malformed and skipped XML,
including quoted attributes. `runner-override.test.mjs` must still keep an
explicit GitHub-hosted choice ahead of inherited variables. Never infer an
executed test from a command's exit code or a cache log alone.

**Reconciliation verification (2026-09-30, 16:42 UTC):** the combined final
workflow/guard aggregate passed **318/318**, zero skipped, in 9.69 s. Independent
reconciliation verification passed **104/104** guard/parser/runner/declaration
controls, zero skipped, and actionlint passed. The reviewer confirmed all nine
monorepo-test job runner choices, both self-test steps and the original parser
logic are preserved; only the already-reviewed non-PR zero-test advice differs
in the parser file. No reconciliation regression was found.

**Combined hosted proof (2026-09-30):** reconciled source head
`cce2568229fd0c13fddbb6c7e63c55bddf8d2e1c` passed all nine recorded checks,
including CodeQL and runner image smoke, in
[Self Tests 36746315517](https://github.com/12-apps/ci/actions/runs/36746315517).
The intentionally empty matrix job was skipped.
[Action script tests 109993289028](https://github.com/12-apps/ci/actions/runs/36746315517/job/109993289028)
actually logged **24/24 guard**, **17/17 runner override** and **31/31 full-suite
wiring** checks, all with zero skipped, proving both changes coexist in the
hosted tree. This documentation-only addendum must pass its own final-head
checks before merge; the compatibility prerequisite still applies.

## E-003 — A stacked branch is re-stacked with its parent's pre-squash head as a merge base

**Date:** 2026-10-05 · **Ticket:** FUT-3341 · **Status:** Local proof and replay complete; hosted proof pending

**Question:** after a parent PR is squash-merged, can the engine take the base
into its child branch with the right merge base, push that merge without
rewriting anything, and leave only the real conflicts to a person? And can the
report tell that merge from a hand resolution, given that most hand
resolutions produce the same tree?

**Baseline:** engine `ce9be5f` (`v2`, #166). The report counts every
conflicted file of a stacked sync as `code: stacked`. Replayed over
future-pay's PR history (2,574 PRs, every `refs/pull/*/head` fetched, config
`.github/conflict-monitor.json`), pinned to the epic's window
(`until 2026-09-29T13:14:23Z`, `base-tip eb17230`, `since 2026-09-15`):
`code: stacked` 315 / 52 of 2,076 / 472 files. A culprit is mapped to its PR
by the subject's `(#N)` only, which missed #1984's squash (`6cf2cda`, no
number in its title).

**Method:** `lib/restack.mjs` merges the branch with a throwaway commit Z (the
base's tree, with the base and each stacked parent's held head as parents), so
git uses every merge base it finds. A new `restack` mode and
`conflict-restack.yml` push a clean result as a two-parent merge under a lease;
the probe analyses a stacked PR against Z; the report replays each stacked sync
against Z and prints the re-stack-aware groups next to the legacy ones, mapping
a culprit through the PR list's `merge_commit_sha` before `(#N)`. The
scenarios live in `__tests__/restack-cases.json` and are built with real git;
the mode's pushes go to a real bare remote; GitHub is stubbed.

**Results:**
- The engine's own planner (`planRestack`, as the bot calls it) over E0's 60
  live stacked syncs: **46 clean (33 distinct merges), 14 residual, 81
  residual files**; 40 of the 46 clean trees equal what the human committed.
  Identical row by row to the ticket's measurement, with the squash mapped by
  `merge_commit_sha` only or with the `(#N)` fallback. The three two-parent
  syncs take both held heads; #740 is left with 5 files either way.
- The pinned report, legacy → re-stack-aware (all / since 09-15): stacked
  **318 / 55 → 249 / 9**; concurrent edit **635 / 168 → 672 / 187**; append
  point **273 / 102 → 288 / 112**; duplicated scope **32 / 5 → 49 / 22**.
  Every other row and the totals (2,076 / 472) are unchanged. The legacy
  column is today's rule plus the `merge_commit_sha` mapping (+3, #1984). The
  live report gives 327 / 64 → 258 / 18, 714 / 247 → 751 / 266,
  297 / 126 → 312 / 136 and 32 / 5 → 49 / 22, and names the five stacked syncs
  since 09-15 (#1849, #1984, #2123, #2344, #2519).
- `node --test .github/actions/conflict-monitor/__tests__/*.test.mjs`:
  **173 passed, 0 failed** (117 before); every `self-test.yml` step run
  locally is green; `node --test .github/workflows/__tests__/*.test.mjs`
  **309 / 309**; actionlint 1.7.7 passes the four conflict workflows.
- Ten mutations each turn a test red: trailers accepted unchecked, the blob
  check dropped, no revert skip, Z without held heads, Z with one of two, a
  plain `--force`, no ping-pong cap, forks not excluded, the probe re-fetching
  a re-stacked PR, and the report without the `merge_commit_sha` mapping.
- The rendered messages (one parent, 4- and 5-digit numbers, two and five
  parents, with and without `Restack-Redo`) pass the real `@commitlint/cli`
  with future-pay's `scripts/commitlint/ci.config.mjs` and
  `REQUIRE_ISSUE_REF=true`.

**Rejected:** a single `--merge-base` (43 clean syncs, and worse than the
default merge on 3); `rebase --onto` (28 clean, and a force-push); recording
the parent's head as a third parent (the report would replay it as a sync);
the `(#N)` subject as the only map; a `GITHUB_TOKEN` push (it starts no
checks on the PR).

**Why:** the merge is the one git would have made had the parent landed as a
merge commit, so it removes exactly the squash artefacts and keeps every real
conflict. The trailers, accepted only when they match the report's own
computation and the committed blob equals Z's, are the tell that the tree is
not. Decision record: `docs/adr/2026-10-05-restack-after-squash.md`.

**Regression watch:** the report's groups move for every consumer: the
re-stack-aware columns are primary, the legacy ones keep the old rule for
comparison. `restack-cases.json` is the contract a consumer's local command is
tested against; a change to a case or its tree id is a change to that
contract. `runner-selection.test.mjs` lists `conflict-restack.yml:restack` as
PINNED ("holds a PAT"). Hosted evidence (the job's median wall time, the first
pushes) is recorded with the consumer's rollout.

**Correction (review r1, 2026-10-06):** the first ping-pong cap could not fire
on GitHub. It looked for the bot's re-stack in the PR timeline's `committed`
events, and GitHub lists there only the commits the PR has now: on every
force-pushed future-pay PR checked (#169, #1327, #1727, #1837, #1849) the
timeline's commits equal `/pulls/{n}/commits`, and none is a commit a
force-push removed. The test was green because it fed exactly the shape
GitHub never returns. The cap now reads
`GET /repos/{o}/{r}/activity?ref=refs/heads/<ref>&activity_type=force_push`
and, per force-push, `GET /repos/{o}/{r}/compare/{after}...{before}`, which
still serves the discarded commits. Both were checked read-only on #1849's
force-push of 2026-09-19 (`36f5625` -> `29e4aba`, 41 discarded commits, one of
them a hand merge of `main`). `__tests__/restack-activity.json` keeps that
structure with its values replaced, and the test force-pushes for real and
answers compare from the repository. In the same pass: no git subprocess of
the mode inherits `PUSH_TOKEN` or `GITHUB_TOKEN` and every git call runs with
hooks and fsmonitor off (a `git` wrapper asserts it, and removing either now
turns a test red; before, removing the hardening turned nothing red); a
`[remote rejected]` push is a warning and that PR's entry, not a red run; the
commit is dated by its parents; the comment's recipe computes the held heads
instead of printing trailer values; a tool merge's file with a custom merge
driver counts as the tool's. Re-run: conflict-monitor **177 / 177**, every
`self-test.yml` step green, workflow tests **309 / 309**, actionlint clean,
and the replay unchanged (46 / 14 / 81; 318 / 55 → 249 / 9 and the other
three rows as above). The duplicated-scope ticket line reads 20 instead of 3
on the pinned window: it follows the re-stack-aware group.

**Correction (review r2, 2026-10-06):** two changes of the r1 pass were
wrong and are reverted or hardened.
- **The merge-driver exemption is withdrawn.** It let a trailered merge's file
  count as the tool's whenever its path had a custom `merge=` driver,
  whatever its blob, and read that attribute from the merge being judged.
  future-pay gives every `*.ts`, `*.tsx`, `*.js` and `*.mjs` file a driver, so
  trailers alone would have hidden any hand resolution, a wrong one included.
  The blob check is strict again for every file; a driver that writes another
  blob than Z's is counted as `code: stacked`, which is conservative and
  expected to be rare (a driver runs only where both sides changed a file Z
  already merges cleanly). A regression test pins it.
- **The raw recipe was not fail-fast.** Pasted with an unpublished
  `refs/pull/N/head`, its later lines still rewrote MERGE_HEAD and committed
  the branch's own tree under the tool's header, a merge that silently drops
  `main`'s changes. It is now one `( set -eu … )` subshell that refuses an
  empty held head or merge base and proceeds only when the merge in progress
  is Z's, plus a commit line that runs only while that merge is in progress.
  A test pastes it with no `refs/pull`, with an empty held head and over a
  dirty worktree: each exits non-zero and creates no commit.
- **The activity API's permission is documented, not assumed:** GitHub's REST
  docs list `GET /repos/{o}/{r}/activity` and `GET /repos/{o}/{r}/compare/…`
  under "Contents" (read), among the endpoints an installation token
  (`GITHUB_TOKEN`) may call. The job grants `contents: read`. An unreadable
  record now skips the PR with a `::warning::` naming the cause; force-pushes
  before the PR was opened are ignored, and a compare 404 is no bot re-stack.

**Correction (live proof, 2026-10-06):** the first live re-stack in
future-pay skipped its child PR (#2639) as "a protected head" (run
37452210190, `restack {"pushed":[],"skipped":[[2639,"a protected head"]]}`).
future-pay's repo-wide ruleset 19208143 (`branch_name_pattern` +
`non_fast_forward`) applies to every branch, so `GET /branches/<b>` reports
`protected: true` everywhere while classic protection is off; the exclusion
made the bot inert in that repository, and no test caught it because the
stub never set the flag on a pushable branch. The exclusion now reads classic
protection (`protection.enabled`) and the effective rule types
(`GET /rules/branches/{branch}`), skipping only on a rule that stops a
fast-forward push; a protected branch whose rules cannot be read is skipped
with the reason. A test pins the future-pay shape (protected, naming rules
only → pushed), and reverting either half of the check turns it red.

## E-004 — A module-context edit narrows when nothing new runs at load

**Date:** 2026-10-22 · **Status:** Local, history and hosted proof complete; consumer run on `v2` pending

**Question:** `affectedExports` answers `*` for any edit outside an exported
declaration. future-pay#3351 added one import and one private helper to
`tests/e2e/helpers/spa-session.ts`. The `*` reached `tests/e2e/warm-api.ts`
through its import of the untouched `SUPER_ADMIN_USER`, and that file is a runner
root. So both e2e selectors went full: all 65 Gherkin features and all 229 SPA
specs, and the slowest leg took 24.8 minutes (future-pay run 39842217382). Can
the engine prove a narrower answer without a new false negative?

**Baseline:** engine `b25ce98` (`v2`). Running `plan.mjs --lane e2e` locally on
future-pay `a7d8ef9` against `b101b95` reports `spa-session.ts: ["*"]`, 228
test files, and reaches `warm-api.ts`.

**Method:** `lib/module-context.mjs` re-proves the whole file whenever
`affectedExports` says `*`.
- **The cut.** It cuts base and head into top-level units on the
  literal-masked text. A unit starts at column 0. Everything indented, inside a
  literal or a template, or opening with a closing bracket belongs to the unit
  above it.
- **When it narrows.** Only when all of these hold:
  - every unit balances and starts a fresh statement;
  - opaque (load-time) units are identical and reach no tainted name;
  - evaluated modules keep their order and their bindings;
  - every added module is pure and exports each name the file binds from it;
  - no runtime name is declared twice;
  - every export list names a declared binding;
  - head parses (`module.stripTypeScriptTypes`);
  - nothing calls `eval` or `Function`.
- **The answer.** The exported names the changed inert or erased declarations
  can reach.
- **`inertDeclaration` (moved from `select.mjs`).** It now finds a function's
  body past a destructured parameter or an object return type. It refuses an
  arrow, literal or type alias that a line break could end early by ASI.

**Results:**
- **future-pay#3351.** The same command now reports `spa-session.ts:
  [signInAs, signInAsAdmin, signInAsAdminSuperuser, signInAsSuperAdmin,
  signInAsWaiter]` and 94 test files, and `warm-api.ts` is not reached. Fed to
  the consumer's selectors: Gherkin goes from full (65) to **42 features**, SPA
  E2E from full (229) to **65 specs**.
- **Why 94 and not 105.** A simulation that forced only `signInAs` gave 105.
  The difference is the `inertDeclaration` fix. `journey-buyer.ts`'s
  `startJourney(…, options: { … })` read as eager code, which widened every
  importer of that module, including step files that bind only constants.
- **Adversarial review, four rounds, VERDICT OK on round 4.** Rounds 1–3 found
  18 new false negatives, each reproduced as a test that passes before the edit
  and fails after it, and each selected by `b25ce98`. All are fixed:
  - ASI after an expression arrow, a type alias or a postfix `++`;
  - a regex at a line's end;
  - `!`, `as(` or `satisfies(` starting the next line;
  - `export default` or `new` above a column-0 function;
  - an indented side effect inside an added "pure" module;
  - `export default function foo` read as a named export;
  - an `export const` line inside a template;
  - a nonexistent `node:` builtin;
  - a redeclared import binding;
  - a syntax error in a private body;
  - a direct `eval`;
  - an export list naming a removed declaration;
  - a value import of a type.

  Each is a case in `module-context.test.mjs`. Ten of them were also run
  against the pre-review snapshot and failed there. The reviewer's pre-existing
  P1 (an indented statement after an inert arrow in an intermediate module)
  is closed by the same `asiSafe` check. P2 (a syntax error inside an EXPORTED
  body narrows to that export) predates this change and is unchanged.
- **Guards are load-bearing.** Removing any one guard turns at least one test
  red: the continuation check, the load-time reach check, the export-name
  check, the purity recursion, the order check, the binding check, the
  function-end check, the erased-end check, the opaque-identity check, cycle
  impurity, and the unit-start check.
- **Suite:** `node --test .github/actions/affected-plan/__tests__/*.test.mjs`
  passes **346/346** (312 before this change).

**Why:** a deferred function, an arrow or a literal does nothing when a
module loads. A module made only of those runs nothing either, and binding a
name it exports changes nothing for an importer that never calls it. What can
run at load must be unchanged and must not reach the edit. Every shape the cut
cannot read keeps `*`.

**Regression watch:** `module-context.test.mjs`. Its "stays wide" cases are
executable counterexamples, and each one must stay selected. The type-only
counterexamples from #179/#180 still pass, unchanged.

**Consumer history:** `plan.mjs` ran with `b25ce98` and with this change
(the same engine bytes that were committed) on the last 15 first-parent
commits of future-pay `main` (`56e4dc35`..`14261957`), each against its first
parent, for the `e2e` and `unit` lanes. That is 30 plans.
- **Containment.** In every one, the new selection is contained in the old:
  **0** tests selected that `b25ce98` did not.
- **Where it narrows.** It is smaller in one: `4167bb11` (#3351 merged),
  e2e **228 → 94**.
- **Where it does not.** The other 29 are identical, from 1 to 3,512 tests.
  Those commits add no import or private helper to a file a test reaches.

**Hosted:** Self Tests on this branch at `70e7667`: affected-plan
**346/346** on Node v24.21.0 (job 120133147847).

**Pending:** a consumer run once `v2` carries this change.

## E-005 — The database input pass tests each pattern once, not once per migration (FUT-4396)

**Date:** 2026-11-04 · **Status:** Worked locally; hosted proof pending

**Question:** why does future-pay's `Tests / Integration Plan` take 5m55s, and
can it be made fast without changing a single selection or input hash?

**Baseline:** future-pay PR 4096, run 41874433175: the job's only real step,
`Compute the affected test plan`, took **329 s** (Unit Plan's took 122 s). A
local `node --cpu-prof` of the same `plan.mjs` on the same commit and
arguments took **8m38s** and put **94%** of it under `databaseInputRoutes`:
skip-green's input hashing runs the database router over every tracked file as
"changed", i.e. all **567** migrations, and for each one `migrationReaders`
rescanned every source file for a migration name and `entriesForMatches`
re-tested that migration's model patterns against the same ~4,000 files. That
run's log line: `[inputs] 0 test(s) hashed`.

**Method:** answer-preserving caching only, scoped to one router run:
`matchCache()` in `lib/occurrences.mjs` memoizes which files a pattern
matches (keyed by source and flags), each file's declarations, and
`reachableExports(file, hot)`; a pattern that is exactly `\b(?:a|b)\b` over
identifiers is answered from a per-file word set; a mention pattern carries its
anchor words (`withAnchors`), a necessary condition checked case-insensitively
before the regex runs; `relationsInto` is deduplicated (the `client` pattern
repeated `\bclient\s*:` dozens of times); `migrationReaders` indexes every
file's migration names once.

**Results (local, 4 vCPU):**

| step | integration plan, PR 4096 head |
|---|---|
| before | 8m38s |
| + memo per pattern, readers index | 3m12s |
| + word index | 2m42s |
| + anchors, dedupe | 1m09s |
| + reachable memo | **48 s** |

Every row wrote a document **byte-identical** (`cmp`) to the baseline's.
Old (`53e15c8`) against new on three more cases, same machine, every document
byte-identical:

| case | old | new | plan |
|---|---|---|---|
| integration, future-pay `6e17214` (adds a migration) vs its parent | 544 s | 62 s | narrowed, 748 tests, 748 hashed |
| unit, the same commit | 169 s | 36 s | narrowed, 731 tests, 731 hashed |
| unit, PR 4096's head | 163 s | 29 s | narrowed, 265 tests, 265 hashed |

Mutations: making the
anchor check case-sensitive fails 3 of `occurrences-cache.test.mjs`'s 7 cases;
counting `$` as a word character fails 1.

**Hosted evidence:** pending — the consumer's next PR run on a `v2` that
carries this.

## E-006 — Every matrix lane is sized by measured time, refreshed by the daily run (FUT-4395)

**Date:** 2026-11-04 · **Status:** Engine half built and exercised against a real run; consumer half pending

**Question:** can one mechanism size unit, integration, SPA E2E and Gherkin
(and later load tests) to about 8–10 minutes of test step a leg, keep its
numbers fresh without a human, and say which single file is too slow?

**Baseline:** each lane counted (`ceil(files / 40)`, `ceil(specs / 26)`,
`ceil(features / 4)`); the two cost-packed lanes read hand-refreshed ledgers
(future-pay's integration ledger: 219 of 846 files).

**Method:** `.github/actions/lane-timings` — `size` (legs =
`ceil(Σ ledger seconds / concurrency / target)`, clamped, packed LPT into
`legs[]` of the plan) and `refresh` (reads every leg's junit /
`spec-durations.json` from the run's artifacts and every leg's test-step time
from the Actions API, rewrites the ledgers, reports files over
`slowFileSeconds`, legs over the target and caps too small). Reusable workflow
`lane-timings-refresh.yml` lands the ledgers through the post-merge-regen
halves under `chore/lane-timings-`. `monorepo-tests.yml` takes
`unit-timings-ledger` / `integration-timings-ledger` (off by default).

**Exercised:** `refresh.mjs` run locally against future-pay's daily run
41818675238 (2026-11-04, main `85d3af9`):

| lane | items | concurrency | full width | legs wanted / cap | legs that ran past 10 min |
|---|---|---|---|---|---|
| unit | 3110 | 1.01 | 32m49s* | 4 / 4 | 4 of 4 (10m01s–11m52s) |
| integration | 846 | 1.56 | 91m43s | 10 / 24 | 1 of 24 |
| spa-e2e | 252 | 1.06 | 67m13s | 7 / 4 | 4 of 4 (14m49s–21m00s) |
| gherkin | 66 | 0.93 | 76m23s | 8 / 6 | 6 of 6 (12m23s–14m27s) |

\* one unit leg's artifact had expired (1-day retention) when this was run
after the fact; inside the run it will not have.

Six files over 3 minutes, each annotated: `lista-de-pagamento.feature` 6m09s,
`demo-consistency.test.ts` 5m34s, `cozinha-fluxos-edicao.feature` 4m43s,
`infinitepay-activation.feature` 4m01s, `cozinha-fluxos-arrastar.feature`
3m55s, `business-snapshot.e2e.ts` 3m06s.

Two defects the real run found and the code now handles: the jobs API
answered 502 once (retries, and a failed jobs call no longer discards the
artifacts); and a leg whose artifact had expired was counted against nobody's
measurements, reading concurrency 0.74 instead of 1.01 (concurrency now pairs
each artifact `-s<n>` with its own leg's `shard <n>/<m>`).

**Pending:** hosted Self Tests; the consumer wiring, a PR run sized by a
ledger, and the first daily refresh PR.

## E-007 — A leg reads its list from the engine, and the refresh can measure any run (FUT-4409)

**Date:** 2026-11-04 · **Status:** Built and tested locally; hosted proof pending

**Question:** can the consumer stop carrying its own copies of the leg
logic (future-pay validated `legs[i - 1]` twice and packed with its own
longest-first copy twice), and can the daily refresh be exercised end to end
before it first runs on its own?

**Method:** `lane-timings` gains `leg` mode (`leg.mjs`): it writes leg n's
items to a file after checking that the plan's legs cover its list exactly
once and match its stated leg count, and fails otherwise; `when-sized` lets
an unsized plan through with no file. `monorepo-tests.yml` runs it in the
unit and integration legs and passes `LANE_LEG_FILE` to the caller's
command. `refresh` and `lane-timings-refresh.yml` take a `run-id`, so the
reusable workflow can measure an earlier run: the probe of the whole
prepare → measure → land path that the consumer runs next.

**Results (local):** `lane-timings` and `.github/workflows/__tests__`
suites green, including `leg.test.mjs` (every untrustworthy plan refused,
`--when-sized` passes an unsized plan and still refuses bad legs) and the
leg wiring cases in `lane-timings-wiring.test.mjs`; dropping `when-sized`
from the wiring fails its case.

**Pending:** hosted Self Tests, the consumer switching its legs to
`LANE_LEG_FILE` and the `leg` step, and the refresh probe's PR.

## E-008 — The ledger PR's commit body fits commitlint (FUT-4409)

**Date:** 2026-11-04 · **Status:** Fixed; hosted proof is the next refresh

**Question:** why was the first ledger PR into future-pay's `main` closed
the moment it opened?

**Evidence:** a one-off run of `lane-timings-refresh.yml` against main
(future-pay run 41934916045, measuring daily run 41818675238): prepare,
measure and land passed, and land opened future-pay#4155 with auto-merge,
changing only the four ledgers. Then future-pay's commitlint enforcement
closed it and deleted its branch: the `body` input's default was one
185-character line, over `body-max-line-length` (100). The earlier probe
(#4145) never met that check because its base was not `main`.

**Change:** the default body is a literal block, three lines of at most 78
characters, and the input's description states the limit.
`lane-timings-wiring.test.mjs` asserts every line of the default is 100
characters or fewer; it fails on the old default.

This also closes E-007's pending refresh probe: future-pay#4146 ran the
`leg` step on every leg (unit, integration, SPA E2E, Gherkin) and merged.

**Addendum (same day):** the first ledgers on future-pay's `main` (#4157)
record `measured.sha` as the one-off branch's commit (`f74dc4d`), not the
commit the measured daily run tested (`85d3af99`). With `--run-id`,
`refresh` now records that run's `head_sha` (`measuredSha`, tested in
`refresh-sha.test.mjs`), and null when the run cannot be read. Its CLI runs
only when executed, so the helper can be imported.

## E-009 — A type-only edit seeds no runtime work, re-landed on three proofs (FUT-3586)

**Date:** 2026-11-05 · **Status:** Built and tested locally; hosted proof pending

**Question:** can an edit confined to `interface` and `type` declarations
stop selecting runtime tests without reopening the five false negatives
that reverted 12-apps/ci#179 (#180)? On a future-pay branch one added union
member in an interface selected 92 integration files: `withinFile` followed
the name to the exports annotating with it, and `initializationMayObserve`
widened the file to `*` on a non-inert initializer.

**Method:** `typeOnlyEdit` (`lib/module-context.mjs`) runs in
`selectAffected` before the module-context and `withinFile` steps, on a
changed non-test file, and answers yes only when three independent proofs
agree; otherwise the file takes the old path unchanged.

1. Names: every name `affectedExports` reports is declared by an erased unit
   (`type`/`interface`) and by no runtime unit, export list or import
   binding, on both sides; `*` is never type-only.
2. Units: both sides cut with `topLevelUnits` (#182's literal masking, the
   template-literal backtick tracking, `erasedEndsCleanly` and `asiSafe`),
   and every non-erased unit, imports included, is identical in order.
3. Emit: Node's `stripTypeScriptTypes` erases both sides to the same
   JavaScript, compared with literals byte for byte and line breaks kept
   (`canonicalLines`, new beside `canonical`). JSX or a non-erasable form
   cannot be stripped and is not type-only.

#179's single bracketer was the failure: both it and the runtime proof put
the same swallowed text in the type span. Here the runtime text is compared
by a different cut and by a real parser.

**New counterexamples** (`__tests__/type-only.test.mjs`), each a runtime
edit that must stay selected: an indented IIFE after a semicolon-less union,
with no `;` of its own; a column-0 `;(() => …)()` after a semicolon-less
type; a generic default holding a template literal with `${` and a call
after it, on its line and indented below it; a comment holding `}` inside an
interface with a call after the real close; a comment holding `{` inside an
interface over a changed const; an interface and an exported const on one
line; a `;`-terminated type and a call on one line; a string-literal type
holding a backtick over a changed const. In four of them `affectedExports`
blames only the type name.

**Results (local):** `node --test .github/actions/affected-plan/__tests__/*.test.mjs`:
23 files, 418/418 pass, with `type-only-counterexamples.test.mjs` unchanged.
The new file against main (667ab0c): the three narrowed cases and the plan
document case fail (`'narrowed' !== 'none'`), the 14 wide cases pass.
Against #179's code (7e31e38): five fail, the added `import type` and four
of the new counterexamples (indented IIFE, `}` in a comment, interface and
const on one line, type and call on one line).

**Pending:** hosted Self Tests, and a consumer branch with an interface-only
edit planning `none` with the file under `typeOnly`.

**Addendum (round-2 review, same day):** an independent review of 09c8340
found four runtime edits the rule reported as `typeOnly` with no test, each
selected on main. All four are now refused, pinned in
`__tests__/type-only-review.test.mjs` (each failed on 09c8340, passes now):

- B1, a `?raw` importer: `import text from "./basket.ts?raw"` reads the
  file's text, so a type edit changes a value. A file any importer reaches
  through a `?…` specifier is never type-only; a `?raw` glob importer stays
  selected through its route.
- B2, proof 3 shared a literal walker: `canonicalLines` reused
  `walkLiterals`, which misreads a backtick inside a template substitution
  (`${"`"}`, `${/`/.source}`, `${ /* ` */ 1}`, `${1 // `}`) and then
  collapsed whitespace inside a later real string. Strip mode keeps every
  byte at its position (checked: output length equals input length), so
  proof 3 now requires each erased unit's lines to strip to whitespace and
  compares the remaining lines byte for byte; `canonicalLines` is gone.
- B3, a `.tsx` file stripped as TypeScript: a JSX element whose opening tag
  also parses as a generic arrow got through with its text read as a
  comment. Only `.ts`, `.mts` and `.cts` files qualify.
- B4, decorators: under `emitDecoratorMetadata` a changed `type Id` changes
  the emitted `design:type`. A file with an `@` outside literals and
  comments is never type-only. A decorated class in another file that
  annotates with the type is not covered; the README says so.

Local: `node --test .github/actions/affected-plan/__tests__/*.test.mjs`, 24
files, 423/423; `type-only-counterexamples.test.mjs` and
`type-only.test.mjs` unchanged and green.

**Round 3 (same day):** two round-2 fixes were incomplete, pinned in
`type-only-review.test.mjs` (both failed on 3de7a62): R2-1, a computed
`import()` holding `?raw` is recorded as `<computed import>`, so the query
check never saw it; now one computed `import()`/`require()` whose argument
holds `?` or `#` turns type-only off for the whole plan, named under
`typeOnlyOff`. R2-2, `scan` read `z++ / 2; @Col() …` as a regex and masked
the decorator away; the `@` check now reads the raw text of both sides, so
an `@` in a string or a JSDoc refuses too. Local: 24 files, 426/426.

**Round-3 verification and decision (same day):** R2-2 is closed. R2-1 still
misses a computed import that receives its query indirectly: a loader helper
(`load(\`./${n}.ts?raw\`)` with `const load = (p) => import(p)`), a
same-file or imported constant (``import(`./${n}.ts${RAW}`)``) or an escaped
`?` (`\x3f`, `\u{3f}`, `String.fromCharCode(63)`). Each narrows on e056729
where main selects the test. The cause is structural: no reading of the
call's text can prove its argument holds no query. The only total fix,
refusing whenever any computed import exists, would switch the rule off in
future-pay, which has 35 computed imports (route registry, script loaders,
child-process probes, 21 of them in `scripts/__tests__`). None of them carries
a query, and every one of future-pay's `?raw` reads is a literal import or a
literal glob, both refused. So the shape has zero instances. The owner
accepted the limit as documented (README, "Not covered, by decision"), next
to the cross-file decorator gap; a type-only edit to a file read that way
skips its test on the PR and is caught by the daily full suite.

**Status:** Built and tested locally; hosted proof pending (Self Tests on the
PR, then a consumer plan reporting `typeOnly`).

## E-010 — A template literal ends where its substitutions say it ends (FUT-4433)

**Date:** 2026-11-05 · **Status:** Built and tested locally; hosted proof pending

**Question:** why did a whitespace edit inside a string literal of
`src/basket.ts` select none of its consumers' tests?

**Evidence:** on main (667ab0c), with `src/consumer.ts` importing
`src/basket.ts` and `src/consumer.test.ts` importing the consumer, base
``export const MD = `${"`"}x` + " ";`` and head with `"  "` in place of
`" "` gave `selectAffected` `names=[]`, `tests=[]`. `walkLiterals` (in
`lib/exports-dataflow.mjs`, behind `canonical`, `changedDeclarations` and
`affectedExports`) closed a template at the first backtick it met, so a
backtick inside a substitution's string, regex, comment or nested template
ended it early. Everything after it was read with the wrong parity: the later
literal's text was collapsed as code, and the edit compared as no change.
The regex form (`` `${/`/.source} a b ` ``) and an edit inside a nested
template failed end to end the same way. The comment forms are wrong in
`canonical` only: every caller passes it `stripComments` output, and `scan`
already lexes substitutions.

**Change:** the walker finds a template's end with `templateEnd`, which lexes
each `${…}` as code up to its matching `}` by brace depth: strings, line and
block comments, regex literals (`regexLiteralEnd`'s operand rule, as the
walker already uses) and nested templates, recursively. A substitution still
stays inside the literal, so its text compares verbatim, as before. The other
two callers (`canonical`, `firstArgument`) only change in where a template
ends. That end now depends on the regex-or-division guess inside a
substitution, which the review below found wrong in two shapes.

**Local results:** `template-substitution-literals.test.mjs`, 20 cases: each
of the five shapes, on `canonical` and end to end; whitespace between tokens
around them still reads as unchanged, now in every case. On 667ab0c 14 fail:
all five `canonical` cases, end to end for the string, regex and nested
shapes, five of the whitespace negatives (main had over-reported them as
changed, including "whitespace between tokens after a closed substitution"),
and an unterminated template. With the fix all 20 pass, and
`node --test .github/actions/affected-plan/__tests__/*.test.mjs` passes
419/419 across 23 files (399/399 across 22 on main).

**Review round 1 (same day):** an independent adversarial review found one
regression this change introduced. Inside a substitution, a `/` after a
postfix `--` / `++`, or after a property spelled like a keyword (`.of`, `.in`,
`.do`, `.new`), was guessed as a regex. The guessed regex swallowed the
substitution's `}` and the template's closing backtick, so a later `}` closed
the substitution and the NEXT template's backtick ended this one. That later
template's text was then read as code, and a whitespace edit in it selected
nothing, where main selected the test (``for (const r of rows) { out +=
`${r.qty-- / 2}`; … } return `R$ ${total}`;``). Fix in `substitutionEnd`: a
doubled `+` / `-` after an operand ends an operand, and a word right after
`.` is a property, never a keyword. Pinned with six shapes, on `canonical` and
end to end; 12 of the new cases fail on the round-1 code (0122ee3). The same
weakness in `scan` (`modules.mjs`) predates this change and is untouched.
Local: the file has 33 cases, all passing; the directory passes 432/432
across 23 files.

**Review round 2 (same day):** the round-1 fix cleared a property only at its
first character and kept appending the rest, so `.min` left `in` as the last
word, a keyword, and `${w.min / 2}` (also `.bin`, `.sin`, `.knew`, `.xof`,
`.ado`, `?.min`) was guessed as a regex again: a whitespace edit in a later
template selected nothing, where main and the round-1 head selected the test.
Now whether a word is a property is decided once, at its first character
(the previous significant character is `.`), and holds until the word ends.
Pinned with `r.min`, `r.knew` and `r?.min`; those 6 cases fail on the round-2
head (07835ed). Local: the file has 39 cases, all passing; the directory
passes 438/438 across 23 files.

**Review round 3 (same day):** verification found no regression from the
round-2 fix. It found one edge left from round 1: the word test was ASCII
(`[\w$]`), so in `${w.éin / 2}` the `in` after `é` started a new word and read
as a keyword. That is a miss where main selects. The word test is now
`\p{ID_Continue}` plus `$`, ZWNJ and ZWJ. Pinned with `r.éin` and `ðin`; those
4 cases fail on the round-2 fix (b94914c). Local: 43 cases in the file.

## E-011 — A matrix job named `Lane (n)` is leg n, not leg 1 (FUT-4409)

**Date:** 2026-11-05 · **Status:** Fixed; hosted proof is the next daily refresh

**Evidence:** the first scheduled refresh after FUT-4409 measured a daily run (future-pay run
42016373694, attempt 2). It warned "spa-e2e leg 1 ran its tests for …" six times, once per SPA E2E
job. `legOfJob` read only `· shard n/m`, but GitHub names the SPA E2E matrix jobs `SPA E2E (n)`.
Every SPA E2E job was therefore leg 1, and the pairing added leg 1's measured seconds once per job.
SPA E2E concurrency came out 0.79, against 1.06 on the 2026-11-04 run, and the plan asked for more
legs than the lane needs ("wants 10 leg(s) … cap is 8").

**Change:** `legOfJob` also reads `(n)` and `(n, …)` at the end of the job name. The
`refresh-legs.test.mjs` cases fail on the old regex.

**Not affected:** the ledger's per-file costs, which come from the reports, not the jobs. The next
daily refresh rewrites the SPA E2E concurrency.

## E-012 — A vitest file costs its imports, not just its tests (FUT-4409)

**Date:** 2026-11-12 · **Status:** Open; hosted proof is the first daily refresh after the consumer ships its durations JSON

**Evidence:** future-pay's leg-time watch (its E-144 addendum, "a leg may run up to 12 minutes")
flagged the Unit lane. Over the 24 h to 2026-11-12 12:36 UTC, 5 of 105 passing Unit legs ran past
12 minutes (4.8%) and one past 14, on three unrelated branches. Run 43162573785 shows why:
- The plan priced 1,301 files at 1m56s and gave them one leg; the leg's test step took 14.4 min.
- Its apps/web log reads `tests 118s, collect 2678s` (summed over workers).
- Vitest's JUnit `<testsuite time>` is `file.result.duration`, the test phase only. Import, setup and
  environment time are not in it.
- So the unit ledger's median file was 0 s. The full run's concurrency (1) only rescaled the
  daily run's mix, and a selection heavy in import-bound files was priced near zero.

**Change:** in a `junit` lane, a `.json` file the lane's `files` pattern matches is read as a
durations map. Where it and the XML name the same item, the larger wins (`mergeReports`, as for a
re-run). A leg's measured seconds now count each item once (`legSeconds`), so shipping both
reports does not double the lane's concurrency. A lane that ships only XML reads exactly as before.
`refresh-durations.test.mjs` pins all three; its import fails on main.

**Consumer side:** future-pay adds a vitest reporter that writes `<junit>.durations.json` with each
file's environment + prepare + collect + setup + test time, and widens the unit lane's `files`.

**Revert if:** the Unit lane's legs, sized on the refreshed ledger, still run past 12 minutes as
often, or the refresh's Unit concurrency comes out implausible (below 1 or above the pool size).
Rollback: revert this PR; `v2` moves on the merge. The reverted engine parses the consumer's JSON as
JUnit, finds no `<testsuite>` in it and reads nothing from it, so no consumer change is needed.

## E-013 — A serial leg pays its boot; a pooled leg ships its imports (FUT-4409)

**Date:** 2026-11-12 · **Status:** Open; hosted proof is the first daily refresh after the consumer opts in

**Evidence:** future-pay's verdict on its 12-minute leg ceiling (its E-144 addenda) found legs over
14 minutes in two more lanes than Unit:
- **Integration:** three, all in one run (42508067169). Leg 3/7 was packed at ~597 s by the ledger
  and ran 878 s; its vitest summary reads `collect 471s, tests 2055s`. Like Unit (E-012), the
  integration ledger is built from JUnit, which leaves the imports out.
- **Gherkin:** two, in two runs. Gherkin runs Playwright on one worker. On the daily run 43265976316
  every leg's step was 60–81 s longer than its summed features (median 68.5 s), and the ratio-only
  concurrency (0.88) folded that boot into every feature instead.

A least-squares fit of step = fixed + items / concurrency over one run's legs works for neither kind
of lane:
- **Unit:** the fit gave −438 s fixed.
- **Integration:** it gave 24 s fixed at concurrency 1.57, against a ratio of 1.37.

The legs of a full run are too alike (coefficient of variation 0.05–0.19) to separate a boot from
a pool.

**Change:**
- **Serial lanes, opt-in (`fixedCost: true`).** The refresh stores `fixedSeconds`, the median over
  the run's paired legs of step minus items, floored at 0. Concurrency becomes items over the steps
  minus that cost. `size` gives each leg `target − fixedSeconds`, never less than a quarter of the
  target, and reports each leg with its boot. The cap report counts it too.
- **Pooled lanes.** The JUnit staging steps of `monorepo-tests.yml` (unit and integration) now ship
  each `x.xml`'s `x.durations.json` when it exists. The integration lane's report is a single file,
  not a directory, so before this its durations never left the runner. The zero-test guard reads
  only `*.xml`.
- **Tests.** `fixed-cost.test.mjs` uses the real Gherkin pairs and fails on main. The new case in
  `lane-timings-wiring.test.mjs` runs both staging step bodies in bash and fails on the old ones.

**Revert if:** an opted-in lane's `fixedSeconds` exceeds a third of the target, or its legs run
past 12 minutes as often as before. Rollback: revert this PR. A ledger's `fixedSeconds` is ignored
by the reverted engine.

## E-014 — A replayed report prices its files, not its leg (FUT-4409)

**Date:** 2026-11-18 · **Status:** Open; hosted proof is the first re-run of a daily full suite after the consumer stamps its durations

**Evidence:** future-pay's unit ledger concurrency went 2.95 → 4.06 → 4.83 → 4.9 in three
refreshes on 2026-11-17 22:30–23:03 UTC. A unit leg runs at most 4 forks, so 4.9 cannot be true.
The last refresh measured a hand-dispatched daily run's attempt 2 (44188546201):
- shard 2/6 replayed 29 of 29 turbo tasks from cache, with a 0.0-min test step;
- shards 4/6 and 5/6 replayed 27 of 29, at about 2.4 min each;
- the other three shards executed all 29 tasks, at 10–12 min.

A replay restores the JUnit and the durations JSON that attempt 1 wrote, so the refresh paired
about 10 minutes of file costs with steps that barely ran. The baseline run 44171842656 (attempt
3, 0 cache hits) had measured 2.95. The inflated number then underpriced PRs: run 44202075991
planned 3 legs at ~9m27s, and they ran 12.6, 12.8 and 13.4 min.

**Change:**
- **Detection.** A durations map may carry `"$run": "<run id>.<attempt>"`. When the refresh
  measures run R, it reads the attempt from the artifact name (`-a<n>-`). A map stamped with
  anything other than `R.<n>` was replayed, and so is the JUnit beside it (same stem).
- **Costs.** A replayed report still prices its items in the ledger, because those seconds were
  measured once.
- **Concurrency.** A replayed report stays out of the leg's measured seconds (`legSeconds`), so
  it adds nothing to the concurrency pairing.
- **Compatibility.** Unstamped maps, and runs with no attempt in the artifact name, read as before.
- **Tests.** `refresh-replayed.test.mjs` models the attempt-2 leg; its import fails on main.

**Consumer side:** future-pay's durations reporter stamps `$run` from `GITHUB_RUN_ID` and
`GITHUB_RUN_ATTEMPT`. They are passed through turbo without entering the cache hash, so a cached
task replays the OLD stamp.

**Revert if:** the unit concurrency still exceeds the leg's fork count after a re-run, or a leg
that executed is marked replayed. Rollback: revert this PR. A stamped map is then read as before.

## E-015 — A slot's containers get its cgroup controllers (FUT-5708)

**Date:** 2026-11-26 · **Status:** Fix proven on the Self Tests VM; fleet proof follows the image refresh

**Question:** why does `docker stats` read every container a job starts as `0B / 0B` on the
self-hosted fleet, and can the slot image delegate the controllers without costing a job?

**Baseline:** future-pay's `Memory tighten` run 45887319544 (main 9e0b60959) printed, from inside
a fleet slot: `cgroup v2 cgroupfs, Docker 29.10.1`, an empty `cgroup.subtree_control`, and
`a running redis reads: 0B / 0B`. The entrypoint started `dockerd` with no cgroup v2 nesting
step, so the slot's private cgroup namespace enabled no controller for its children.

**Method:** `cgroup-nest.sh` (`ci-runner-cgroup-nest`) moves every process into an `init` leaf
and writes the root's `cgroup.controllers` into `cgroup.subtree_control`, as `docker:dind` does.
The entrypoint runs it before the usage sampler and `dockerd`. `smoke.sh` runs it the same way and
checks that its `services:` container reads a real limit. Counterexample first: the smoke check
alone, without the nesting, on the same GitHub VM.

**Results:**
- Counterexample (`245ac92f4`, the smoke check alone): the "Runner host image" Self Tests job failed (job 140176057019): `smoke: a services: container reads 0B / 0B`, the same reading as the fleet.
- Fix (`20c8d28`): the same job passed (job 140178115376): `smoke: a services: container reads
  3.863MiB / 15.61GiB`. Its log also showed the single write of all nine controllers refused
  (`Device or resource busy`): the kernel rejects a whole list when it rejects any one. Moving the
  processes out of the root is what counted, since runc then enables what a container needs. The
  script now writes one controller at a time and names only the ones refused.
- One controller at a time was still refused (`1f7b416`, job 140180587851): the move had stopped
  after one round, because a cgroupfs file reports size 0 and `[[ -s cgroup.procs ]]` was false.
  Re-reading the list with `mapfile` until it is empty (`4c2c1d8`, job 140183012933): no
  controller refused, `smoke: a services: container reads 3.996MiB / 15.61GiB`.
- `node --test` over the cgroup-nest, image-context and job-usage suites: 14/14.

**Side effect, by design:** a limit a job's own compose or `docker run` sets (`mem_limit`,
`--memory`) is now enforced on the fleet, as it is on `ubuntu-latest`. `job-usage.sh` reads the
slot's root cgroup, which counts every descendant, so the usage line is unchanged.

**Regression watch:** after the next `runner-image-refresh`, the first week of
`ci-runner-usage` lines (`usage-report.mjs`) against the week before: wall time and
`peakWorkingSetMiB` per lane, and any job newly killed by a limit it sets itself.

**Revert if:** a job that passed on the old image fails on a limit it now gets, or the usage line
changes for the same job. Rollback: revert this PR and refresh the image.

## E-016 — The e2e spec gates run from scripts a consumer can run too (FUT-6116)

**Date:** 2026-12-03 · **Status:** Engine move proven locally; consumer proof is FUT-6117's first CI run on `@v2`

**Question:** can the four e2e spec gates (page ↔ spec coverage, content quality and their two
ratchets) leave `quality.yml`'s heredocs for scripts, so future-pay's pre-push runs the same code
when a push touches a page folder, with no change in what CI decides?

**Baseline:** the gates lived only as `node <<'EOF'` heredocs inside the static gates job. A page
folder with no spec was therefore found only in CI: FUT-6093 lost a CI round to exactly that
(`apps/super-admin/src/pages/funcionalidades: page.* has no .e2e.ts spec in its subtree`).

**Method:** `.github/actions/e2e-spec-gates/` holds the four scripts, byte-identical to the
heredocs below a four-line header, and `ratchet.sh`, the ratchets' bash prelude (fetch, merge
base, base copy of the exceptions file) with one addition: `SKIP_FETCH=1` for a checkout that
already holds `origin/$BASE_REF`. The four `quality.yml` steps keep their names and `if:`
conditions and call the action with `check:`. Equivalence: the old heredoc and the new script
over future-pay's tree (main), same env as its `ci.yml` passes.

**Results:**
- Byte comparison, heredoc against script below the header: identical for all four.
- Same tree, same env, old and new: identical output and exit 0 — coverage `OK: 183 route
  segment(s), 342 co-located .e2e.ts spec(s); 0 grandfathered.`, content `OK: 342 .e2e.ts spec(s)
  scanned; 3 weak (all grandfathered); 3 listed.`
- `node --test` over the new suite: 13/13. Counterexamples: with coverage's failure exit removed,
  3 cases fail; with the ratchet's prefix match narrowed to an exact match, 1 case fails; with
  `ratchet.sh`'s errexit dropped (a failed fetch then ratchets on a stale base), 1 case fails.
  `ratchet.sh` runs under `set -eo pipefail`, as the runner ran the old step.
- The static workflow suites: 754/754.

**Regression watch:** future-pay's next `Static Gates` runs on `@v2`: the four steps print the
same `OK:` and `ratchet OK` lines as before, and FUT-6117's PR (which adds a page-folder check to
pre-push) is the first consumer run.

**Revert if:** a consumer's static gates job fails one of the four steps where the heredoc would
have passed, or the action is not found at `@v2`. Rollback: revert this PR; `v2` moves back.

## E-017 — A static app ships as Workers static assets, with its previous releases carried (FUT-4704)

**Date:** 2026-12-07 · **Status:** Open — not a decision. Engine wiring proven locally; the first
real deploy is the consumer's QA cutover (future-pay FUT-4706, burn-down `bd:fronts-cloudflare-8`)

**Question:** can a static app deploy as an assets-only Cloudflare Worker instead of a Pages
project, with per-environment secrets and build inputs, without serving source maps, without
dropping the caller's `_headers`, and without breaking a tab opened before the deploy (its lazy
chunks gone), while every existing caller sees no change?

**Baseline:** `deploy-cloudflare.yml` deployed statics only as Pages (`pages deploy ./cf-out`),
wrangler at wrangler-action's default, one concurrency group for every environment, no
`environment` binding (repository-level `CLOUDFLARE_*` only). `cd.yml`'s `build-static` took no
env, no build input and no npm token, so a workspace holding a restricted package 404'd its
install. Nothing carried old hashed assets across a deploy; future-pay's droplet does it in Caddy
(`caddy/spa-asset-archive.sh`, 7 days).

**Method:** a static whose descriptor names `deploy.worker` is split off by the adapter's new
`plan` job to `deploy-assets`: download the artifact, restore the newest carry-over archive from
the Actions cache (`cf-assets/<env>/<worker>/`), stage (`static-assets-stage`: maps out,
`_headers`/`_redirects` to the root, earlier files carried for less than `carryDays`, 20,000-file
bound dropping the oldest retirements first), write an assets-only `wrangler.json`, `wrangler
deploy` pinned to 4.171.1, then save the new archive (only after a successful deploy). Every
adapter job binds `environment`; `deploy-assets` queues per environment and app. `build-static`
gains `static_build_env`, `NPM_TOKEN` as `NODE_AUTH_TOKEN`, `SENTRY_AUTH_TOKEN` in the build's env
and a descriptor `build.headers` copy. Statics without `deploy.worker` take the Pages job,
unchanged.

**Results:**
- `node --test` over the three new suites (`cloudflare-static-assets`, `discover-static-worker`,
  `static-assets-stage`) and the existing suites that read the changed files
  (`workflow-permissions`, `job-timeouts`, `run-body-interpolation`, `runner-selection`,
  `major-pin-refs`, `declared-inputs`, `reusable-workflow-refs`, `falsy-and-or`,
  `pnpm-cache-warm-store`, `matrix-zero-guard`, `deploy-environment`, `discover-reproducible`):
  **215/215**. Before the change the twelve existing suites: 185/185.
- Counterexamples, each a one-line mutation of the shipped code: maps kept (2 cases fail),
  `_headers` not moved to the root (4), the file bound keeping the oldest instead of the newest
  retirements (3), wrangler pinned to a range `'4'` (1), the archive saved on `always()` (1),
  `NODE_AUTH_TOKEN` exported even when empty (1), `deploy.worker` ignored by discovery (2).
- Reading the diff for "what input makes this lie": a prefixed single-page app had no shell at
  `/index.html`, where the `single-page-application` fallback looks, so every deep link under
  `/admin/` would have 404'd. The stage now copies it there (`root-index`), tested.
- Review round 1: the first key, `cf-assets-<env|default>-<worker><suffix>-`, was ambiguous under
  prefix matching (prod's `client` restored QA's `client-qa` archive). The key is now slash-separated
  segments, each checked slash-free before the restore, with a test that no two accepted
  (environment, Worker) pairs give keys where one is a prefix of the other.
- `job-timeouts` caught the new `plan` job at a 5-minute bound (below its 10-minute floor) on the
  first run; raised to 10.
- Not measured: a real deploy. `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` do not exist yet in
  the consumer, and `ENABLE_DEPLOY_CLOUDFLARE` is off.

**Why:** the Workers API never returns an earlier version's files, so the only place the previous
release's chunks can come from is something this pipeline kept. The Actions cache needs no new
credential or bucket, is bounded by GitHub's 7-day eviction on top of the stage's own `carryDays`,
and a lost entry costs one deploy its carry-over, which the consumer's chunk-reload fallback
covers. Sizing (consumer triage, 2026-12-07): a storefront build renames ~173 of ~199 files, so 7
daily deploys carry ~1,200 files per app, far under 20,000.

**Regression watch:** `cloudflare-static-assets.test.mjs` (inputs optional and empty by default,
environment binding, per-app queue, exact wrangler pin, restore → stage → deploy → save order),
`static-assets-stage.test.mjs` (maps, root files, carry dates, the bound), and
`discover-static-worker.test.mjs` (`worker: null` keeps a static on Pages). A change that makes a
Pages static reach `deploy-assets`, or saves the archive before or without a successful deploy,
goes red there.

**Verdict:** at the consumer's first QA deploy through the target (future-pay FUT-4706), on or
before 2027-01-15: the deploy succeeds; a tab opened on release N loads a lazy chunk after release
N+1 is live; `/assets/*.map` answers 404; the `_headers` rules are on the responses; the stage's
summary line reports the carried count. Kept or reverted in an addendum with those run ids.

**Revert if:** the QA deploy fails in `deploy-assets` for a reason the inputs cannot fix, a map is
served, or a carried chunk 404s within `carryDays`. Rollback: the consumer removes `deploy.worker`
from its descriptors (its statics return to Pages, or it leaves `ENABLE_DEPLOY_CLOUDFLARE` off), or
this change is reverted and `v2` moves back. Nothing is live before the consumer sets the flag and
the secrets, so there is no deadline at which the test silently becomes the configuration.

## E-018 — The plan holds each source file once (FUT-9060)

**Date:** 2026-12-26 · **Status:** Local proof complete; the consumer's first Integration Plan
runs on `v2` are the hosted proof

**Question:** a consumer's Integration Plan died with `JavaScript heap out of memory` at a 2 GB
heap. What holds the memory, and can the plan hold less with the same output and no more time?
A larger heap or machine was not an option: a job that needs one is the defect.

**Baseline:** engine `c8b1821`, a consumer tree of 30,125 source files and about 600 migrations, the
lane's own command (`--lane integration`, 26 shards, `--explain true`) in a clean checkout,
Node 22, `--max-old-space-size=2048 --trace-gc`. On the head that failed in CI the plan died
after 172.9 s; its last `Mark-Compact` left 2,023.6 MB in use. A second head of the same pull
request finished in 285.9 s with 1,992.7 MB left by its highest `Mark-Compact`.

**Method:** live heap after a forced collection at each phase of an instrumented copy, and a
sampling heap profile attributed by allocation site. Then the two changes below, and each plan
compared byte for byte (`cmp`) with the baseline's on five heads.

**What held it:**
- 1,207 MB at the end of the selection and never released: the import graph kept 490 MB (each
  import record's strings were views into its file's raw and comment-stripped text, so 30,000
  whole texts stayed alive for a few dozen characters each); the database router's stripped texts
  177 MB; its word index 368 MB (4.4 M set members, and as many lower-cased); declarations 30 MB.
- 855 MB more during the input hashes: the router ran a second time, over every tracked database
  file, and rebuilt its own copy of the texts, the word index and the declarations while the
  first run's copy was still reachable through the selection's answer. Live heap reached
  2,075 MB.

**Change:** the two router runs share one store of per-file facts (`databaseFacts()`); an import
record copies its strings out of the text they were cut from.

**Results** (same command, 2048 MB heap; highest = most left in use by any `Mark-Compact`):

| head | before: exit, wall, highest | after: exit, wall, highest | plan |
|---|---|---|---|
| failing head (schema + migrations) | 134 (out of memory), 172.9 s, 2,023.6 MB | 0, 278.1 s, 1,053.5 MB | identical to the baseline's at a 4 GB heap (306.3 s) |
| same pull request, later head | 0, 285.9 s, 1,992.7 MB | 0, 229.7 s, 774.1 MB | identical |
| no database change | 0, 370.9 s, 1,073.5 MB | 0, 337.7 s, 441.9 MB | identical |
| plain-SQL migrations only | 0, 283.5 s, 1,826.0 MB | 0, 199.0 s, 700.0 MB | identical |
| a package change | 0, 188.1 s and 227.7 s, 1,437.9 MB | 0, 201.2 s and 215.4 s, 740.3 MB | identical, both times |

Wall times are single runs on a shared 4-CPU machine, except the last row, run twice: its two
baseline runs differ by 20%, so a difference of that size between a before and an after is not
resolved by this measurement. No row shows the plan slower beyond it.

**Regression watch:** `plan-memory.test.mjs` plans a fixture of 200 migrations and 24 MB of source
under a 200 MB heap. On `c8b1821` it fails with the same out-of-memory error (the fixture did not
fit 260 MB); with the change it passes in 8 s and fits 150 MB. Its second test keeps only the
import records of 1,000 modules under a 28 MB heap (the copies fit 16 MB, the views did not fit
40 MB). `database.test.mjs` empties the source files between two router runs that share a store
and gets the same answer; `occurrences-cache.test.mjs` pins that every per-file fact is in the
store. Reverting any one part of the change (14 single-line reverts tried) fails one of the three.

**Not done:** the word index is still two sets per file (368 MB on that tree). It is the next
thing to remove if the highest `Mark-Compact` climbs back toward the limit.

**Revert if:** a plan differs from the previous engine's on the same tree. Rollback: revert the
commit and move `v2` back; no input, output or configuration changed.
