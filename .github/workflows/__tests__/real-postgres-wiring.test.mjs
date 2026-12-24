#!/usr/bin/env node
/**
 * The real-PostgreSQL job (`integration-postgres-tests`, FUT-5902): the
 * integration tests that need several connections racing for one lock run on
 * a PostgreSQL started from the runner's binaries, planned by the integration
 * lane's OWN selection. Each invariant below is order- or condition-sensitive:
 *
 *   1. off unless the caller names a pattern — every other caller unchanged;
 *   2. the split sits right after the selection and BEFORE skip-green and the
 *      timing ledger, so the PGlite legs never get a file that only skips
 *      there, and the job runs exactly what the lane chose;
 *   3. affected-plan leaves the upload to the filtered path while the split
 *      is on (one artifact name cannot hold two documents);
 *   4. the PGlite side sizes from what is left; a reused verdict empties BOTH;
 *   5. on a pull request the job runs only with a plan and a non-zero count —
 *      never a whole run because a plan was missing;
 *   6. the lane verdict waits on the job and refuses its failure;
 *   7. its configuration joins the verdict key only when it is on.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tests = readFileSync(join(here, "..", "monorepo-tests.yml"), "utf8");

function job(text, name) {
  const start = text.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `no job ${name}`);
  const next = text.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next === -1 ? text.slice(start) : text.slice(start, start + 1 + next);
}

const plan = job(tests, "integration-plan");
const postgres = job(tests, "integration-postgres");
const verdict = job(tests, "integration-verdict");
const at = (text, needle) => {
  const i = text.indexOf(needle);
  assert.notEqual(i, -1, `missing: ${needle}`);
  return i;
};

test("off by default: the pattern defaults to empty and gates both the split and the job", () => {
  const input = tests.slice(at(tests, "      integration-postgres-tests:\n"));
  assert.match(input.slice(0, 600), /default: ''/);
  const split = plan.slice(at(plan, "- name: Split off the tests that need a real PostgreSQL"));
  assert.match(split.slice(0, 400), /inputs\.integration-postgres-tests != ''/);
  assert.match(postgres, /inputs\.integration-postgres-tests != ''/);
});

test("the split comes right after the selection and before skip-green, the timing ledger and the upload", () => {
  const affected = at(plan, "id: affected");
  const split = at(plan, "id: postgres");
  const filter = at(plan, "id: skipgreen");
  const timings = at(plan, "id: timings");
  const upload = at(plan, "- name: Upload the filtered plan");
  assert.ok(affected < split && split < filter && filter < timings && timings < upload);
  assert.match(plan, /mode: split\n\s+plan: affected-plan\.integration\.json/);
});

test("affected-plan leaves the upload to the filtered path while the split is on, which uploads", () => {
  assert.match(plan, /upload-artifact: \$\{\{ inputs\.skip-green == '' && inputs\.integration-timings-ledger == '' && inputs\.integration-postgres-tests == '' \}\}/);
  const upload = plan.slice(at(plan, "- name: Upload the filtered plan"));
  assert.match(upload.slice(0, 500), /\|\| inputs\.integration-postgres-tests != ''\)/);
  const own = plan.slice(at(plan, "- name: Upload the real-PostgreSQL plan"));
  assert.match(own.slice(0, 300), /name: affected-plan-integration-postgres/);
  assert.match(own.slice(0, 300), /if-no-files-found: error/);
});

test("the PGlite side sizes from what is left, and a reused verdict empties the real-PostgreSQL job too", () => {
  const list = plan.slice(at(plan, "- name: Compute the shard list"));
  assert.match(list, /PLAN_ASKED: \$\{\{ steps\.postgres\.outcome == 'success' && steps\.postgres\.outputs\.rest-shard-total \|\| steps\.affected\.outputs\.shard-total \}\}/);
  const hit = list.indexOf('if [ "$VERDICT_HIT" = "true" ]; then POSTGRES_COUNT=0; fi');
  const out = list.indexOf('echo "postgres-count=${POSTGRES_COUNT:-0}"');
  assert.ok(hit !== -1 && out !== -1 && hit < out);
  assert.match(plan, /postgres-count: \$\{\{ steps\.plan\.outputs\.postgres-count \}\}/);
});

test("on a pull request the job needs a plan and a non-zero count; it reads its OWN plan", () => {
  assert.match(postgres, /needs: integration-plan/);
  assert.match(postgres, /inputs\.affected-plan-config != ''/);
  assert.match(postgres, /needs\.integration-plan\.outputs\.postgres-count != ''/);
  assert.match(postgres, /needs\.integration-plan\.outputs\.postgres-count != '0'/);
  assert.match(postgres, /name: affected-plan-integration-postgres\n\s+path: \.affected-plan/);
  assert.match(postgres, /AFFECTED_PLAN_FILE: \$\{\{ github\.event_name == 'pull_request' && format\('\{0\}\/\.affected-plan\/affected-plan\.integration-postgres\.json'/);
  // Never the PGlite legs' plan.
  assert.doesNotMatch(postgres, /affected-plan\.integration\.json/);
  assert.match(postgres, /timeout-minutes: \$\{\{ inputs\.integration-timeout-minutes \}\}/);
});

test("the job starts PostgreSQL before running, and a run that executed nothing fails", () => {
  const start = at(postgres, "mode: start");
  const run = at(postgres, "- name: Run the real-PostgreSQL tests");
  const guard = at(postgres, "- name: Verify the real-PostgreSQL tests executed");
  assert.ok(start < run && run < guard);
  assert.match(postgres, /uses: 12-apps\/ci\/\.github\/actions\/vitest-signal-guard@v2/);
});

test("the lane verdict waits on the job and records nothing over its failure", () => {
  assert.match(verdict, /needs: \[integration-plan, integration-tests, integration-signal, integration-postgres\]/);
  assert.match(verdict, /needs\.integration-postgres\.result != 'failure'/);
  assert.match(verdict, /needs\.integration-postgres\.result != 'cancelled'/);
});

test("the job's configuration joins the verdict key only when it is on", () => {
  assert.match(plan, /POSTGRES_ID: \$\{\{ inputs\.integration-postgres-tests != '' && format\(/);
  assert.match(plan, /\$\{POSTGRES_ID:\+"real-postgres-v1" "\$POSTGRES_ID"\}/);
});

test("an empty test command is refused: the tests already left the PGlite legs", () => {
  const run = postgres.slice(at(postgres, "- name: Run the real-PostgreSQL tests"));
  assert.match(run, /if \[ -z "\$\{CMD\/\/ \/\}" \]; then/);
  assert.match(run, /exit 1/);
});

test("a pattern without a plan warns that the race tests stay on the PGlite legs", () => {
  const warn = plan.slice(at(plan, "- name: Warn that the real-PostgreSQL tests cannot be split off"));
  assert.match(warn.slice(0, 400), /inputs\.integration-postgres-tests != '' && inputs\.affected-plan-config == ''/);
});

test("the split runs only once the integration selection found work", () => {
  const split = plan.slice(at(plan, "- name: Split off the tests that need a real PostgreSQL"));
  assert.match(split.slice(0, 600), /steps\.affected\.outputs\.count != '0'/);
});

test("the real-PostgreSQL tests go through skip-green on their own manifest, before their plan is uploaded", () => {
  const split = at(plan, "id: postgres");
  const filter = at(plan, "id: pgskip");
  const upload = at(plan, "- name: Upload the real-PostgreSQL plan");
  assert.ok(split < filter && filter < upload);
  const step = plan.slice(filter, upload);
  assert.match(step, /lane: integration-postgres/);
  assert.match(step, /plan: affected-plan\.integration-postgres\.json/);
  assert.match(step, /manifest: \.skip-green-postgres\/integration-postgres\.json/);
  assert.match(step, /policy: \$\{\{ inputs\.integration-skip-green \|\| inputs\.skip-green \}\}/);
  assert.match(plan, /POSTGRES_COUNT: \$\{\{ steps\.pgskip\.outputs\.filtered == 'true' && steps\.pgskip\.outputs\.count \|\| steps\.postgres\.outputs\.count \}\}/);
});

test("the job records only what it proved: tests passed and executed, on a pull request", () => {
  const record = postgres.slice(at(postgres, "- name: Record the green real-PostgreSQL tests"));
  assert.match(record.slice(0, 500), /steps\.integration\.outcome == 'success'/);
  assert.match(record.slice(0, 500), /steps\.pg-signal\.outcome != 'failure'/);
  assert.match(record, /lane-result: success/);
  assert.match(record, /plan: \.affected-plan\/affected-plan\.integration-postgres\.json/);
  const save = postgres.slice(at(postgres, "- name: Save the real-PostgreSQL green manifest"));
  assert.match(save.slice(0, 300), /steps\.pg-record\.outputs\.recorded == 'true' \|\| steps\.pg-evict\.outputs\.recorded == 'true'/);
  // The key the plan job restores.
  assert.match(save, /key: green-integration-postgres-\$\{\{ needs\.integration-plan\.outputs\.skip-green-key \}\}-pr/);
  assert.match(plan, /key: green-integration-postgres-\$\{\{ steps\.skip-green-key\.outputs\.value \}\}-pr/);
});

test("a job whose tests failed evicts by the other lanes' modes, and no record step can fail the job", () => {
  const step = (name) => {
    const at = postgres.indexOf(`- name: ${name}\n`);
    assert.ok(at >= 0, `no step "${name}"`);
    return postgres.slice(at).split("\n      - ")[0];
  };
  const red = step("Write down what the failed real-PostgreSQL tests showed");
  assert.match(red, /mode: shard\n/);
  assert.match(red, /if: \$\{\{ always\(\) && .* && steps\.integration\.outcome == 'failure' \}\}/);
  // The log the test step tees, and the reports its guard counts.
  assert.match(red, /log: integration-postgres\.log\n/);
  assert.match(postgres, /\| tee integration-postgres\.log\n/);
  assert.match(red, /reports: \$\{\{ inputs\.integration-junit-reports \}\}/);
  const evict = step("Evict what the failed real-PostgreSQL job did not prove");
  assert.match(evict, /mode: record\n/);
  assert.match(evict, /lane-result: failure\n\s+shard-records: \.skip-green-shard\n\s+shard-total: 1\n/);
  assert.match(red, /out: \.skip-green-shard\//);
  assert.match(evict, /if: \$\{\{ always\(\) && .* && \(steps\.integration\.outcome == 'failure' \|\| steps\.pg-signal\.outcome == 'failure'\) \}\}/);
  const record = step("Record the green real-PostgreSQL tests");
  for (const body of [red, evict, record, step("Restore the real-PostgreSQL green manifest"), step("Save the real-PostgreSQL green manifest")]) {
    assert.match(body, /\n {8}continue-on-error: true\n/);
  }
  // Green stays a passing, uncancelled job's: no status function of its own.
  assert.doesNotMatch(record, /always\(\)|cancelled\(\)/);
});
