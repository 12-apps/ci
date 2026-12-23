import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { splitPlan, suffixMatcher } from "../lib/split.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "split.mjs");
const SUFFIX = ".postgres.integration.test.ts";
const IS_POSTGRES = suffixMatcher(SUFFIX);

const RACE = "apps/web/tests/integration/waiter-fire-ticket-code-race.postgres.integration.test.ts";
const SEAT = "apps/web/tests/integration/comanda-seat-locking.postgres.integration.test.ts";
const PLAIN = "apps/web/tests/integration/waiter-fire-ticket-code-race.integration.test.ts";
const OTHER = "tests/integration/cart.integration.test.ts";

function planOf(tests, extra = {}) {
  return {
    lane: "integration",
    mode: "narrowed",
    why: "symbols",
    counts: { inventory: 600, selected: tests.length, shardTotal: 3 },
    tests,
    reasons: Object.fromEntries(tests.map((file) => [file, `reason for ${file}`])),
    inputsVersion: 3,
    inputs: Object.fromEntries(tests.map((file) => [file, `hash-${file}`])),
    ...extra,
  };
}

test("the race contracts move out; the rest keeps everything else of the plan", () => {
  const { rest, postgres, moved } = splitPlan(planOf([RACE, PLAIN, SEAT, OTHER]), IS_POSTGRES);
  assert.deepEqual(moved, [RACE, SEAT]);
  assert.deepEqual(rest.tests, [PLAIN, OTHER]);
  assert.deepEqual(postgres.tests, [RACE, SEAT]);
  // Reasons and skip-green input hashes follow their test, to one side only.
  assert.deepEqual(Object.keys(rest.reasons), [PLAIN, OTHER]);
  assert.deepEqual(Object.keys(postgres.reasons), [RACE, SEAT]);
  assert.deepEqual(Object.keys(rest.inputs), [PLAIN, OTHER]);
  assert.deepEqual(Object.keys(postgres.inputs), [RACE, SEAT]);
  // What the plan said about itself is kept.
  assert.equal(rest.mode, "narrowed");
  assert.equal(rest.counts.inventory, 600);
  assert.equal(rest.counts.selected, 2);
  assert.equal(rest.counts.realPostgres, 2);
  assert.equal(postgres.counts.selected, 2);
  assert.equal(postgres.lane, "integration-postgres");
});

test("a twin file that is not a PostgreSQL contract stays on the PGlite legs", () => {
  // `…-race.integration.test.ts` and `…-race.postgres.integration.test.ts` sit
  // side by side; only the second needs the real database.
  const { moved } = splitPlan(planOf([PLAIN]), IS_POSTGRES);
  assert.deepEqual(moved, []);
});

test("the PGlite side never asks for more legs than before, and none when emptied", () => {
  assert.equal(splitPlan(planOf([RACE, PLAIN, OTHER]), IS_POSTGRES).rest.counts.shardTotal, 2);
  assert.equal(splitPlan(planOf([RACE, SEAT]), IS_POSTGRES).rest.counts.shardTotal, 0);
  assert.equal(splitPlan(planOf([PLAIN, OTHER, "a.integration.test.ts", "b.integration.test.ts"]), IS_POSTGRES).rest.counts.shardTotal, 3);
});

test("the real-PostgreSQL side is one job, or none", () => {
  assert.equal(splitPlan(planOf([RACE, SEAT]), IS_POSTGRES).postgres.counts.shardTotal, 1);
  assert.equal(splitPlan(planOf([PLAIN]), IS_POSTGRES).postgres.counts.shardTotal, 0);
});

test("a plan without skip-green hashes stays without them", () => {
  const plan = planOf([RACE, PLAIN]);
  delete plan.inputs;
  delete plan.inputsVersion;
  const { rest, postgres } = splitPlan(plan, IS_POSTGRES);
  assert.equal("inputs" in rest, false);
  assert.equal("inputs" in postgres, false);
});

test("an empty or too-broad suffix is refused, never read as 'nothing to move'", () => {
  assert.throws(() => suffixMatcher(""), /no file-name suffix/);
  assert.throws(() => suffixMatcher("   "), /no file-name suffix/);
  assert.throws(() => suffixMatcher(".ts"), /too broad/);
  assert.throws(() => suffixMatcher(".postgres.integration.test.ts .ts"), /too broad/);
  assert.throws(() => splitPlan({ mode: "full" }, IS_POSTGRES), /no `tests` list/);
});

test("several suffixes, any one moves the file; nothing is read as a regular expression", () => {
  const match = suffixMatcher(".postgres.integration.test.ts  .pg.race.test.ts");
  assert.equal(match("a/x.pg.race.test.ts"), true);
  assert.equal(match(RACE), true);
  assert.equal(match(PLAIN), false);
  // Regex metacharacters are literal: `.` is a dot, `$` is a dollar.
  assert.equal(suffixMatcher(".a.b$")("x.a.b$"), true);
  assert.equal(suffixMatcher(".a.b$")("x.aXb"), false);
});

test("the CLI rewrites the plan in place, writes the other, and reports the counts", () => {
  const dir = mkdtempSync(join(tmpdir(), "real-postgres-"));
  const plan = join(dir, "plan.json");
  const out = join(dir, "postgres.json");
  const output = join(dir, "github-output");
  writeFileSync(plan, JSON.stringify(planOf([RACE, PLAIN, OTHER])));
  writeFileSync(output, "");
  const run = spawnSync(process.execPath, [cli, "--plan", plan, "--suffixes", SUFFIX, "--out", out], {
    env: { ...process.env, GITHUB_OUTPUT: output },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(readFileSync(plan, "utf8")).tests, [PLAIN, OTHER]);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")).tests, [RACE]);
  assert.match(readFileSync(output, "utf8"), /^count=1\nrest-count=2\nrest-shard-total=2\n$/);
});

test("the CLI fails the plan job on a too-broad suffix", () => {
  const dir = mkdtempSync(join(tmpdir(), "real-postgres-"));
  const plan = join(dir, "plan.json");
  writeFileSync(plan, JSON.stringify(planOf([RACE])));
  const run = spawnSync(process.execPath, [cli, "--plan", plan, "--suffixes", ".ts", "--out", join(dir, "out.json")], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /::error title=real-postgres split failed::/);
  // The plan is left as it was.
  assert.deepEqual(JSON.parse(readFileSync(plan, "utf8")).tests, [RACE]);
});

test("the distance cut's dropped list stays in the lane's own plan", () => {
  const distance = { maxSteps: 3, applied: true, why: "far", dropped: { "tests/integration/far.integration.test.ts": 4 } };
  const dir = mkdtempSync(join(tmpdir(), "real-postgres-distance-"));
  const [plan, out] = [join(dir, "plan.json"), join(dir, "postgres.json")];
  writeFileSync(plan, JSON.stringify({ ...planOf([RACE, OTHER]), counts: { selected: 2, shardTotal: 2, dropped: 1 }, distance }));
  const run = spawnSync("node", [cli, "--plan", plan, "--suffixes", SUFFIX, "--out", out], { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "" } });
  assert.equal(run.status, 0, run.stderr);
  const [rest, postgres] = [plan, out].map((file) => JSON.parse(readFileSync(file, "utf8")));
  assert.deepEqual(rest.distance, distance);
  assert.equal(rest.counts.dropped, 1);
  assert.ok(!("distance" in postgres));
  assert.deepEqual(postgres.counts, { selected: 1, shardTotal: 1 });
});
