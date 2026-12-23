import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SIZE = join(dirname(fileURLToPath(import.meta.url)), "..", "size.mjs");

function run(plan, ledger, extra = []) {
  const dir = mkdtempSync(join(tmpdir(), "lane-timings-size-"));
  const planPath = join(dir, "plan.json");
  const ledgerPath = join(dir, "ledger.json");
  const out = join(dir, "out");
  writeFileSync(planPath, JSON.stringify(plan));
  if (ledger) writeFileSync(ledgerPath, JSON.stringify(ledger));
  writeFileSync(out, "");
  const log = execFileSync("node", [SIZE, "--lane", "t", "--plan", planPath, "--ledger", ledgerPath, ...extra], {
    env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: "" },
    encoding: "utf8",
  });
  const outputs = Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  return { plan: JSON.parse(readFileSync(planPath, "utf8")), outputs, log };
}

test("an affected-plan document gains legs and its counts follow the matrix", () => {
  const files = { a: 500, b: 500, c: 400, d: 100 };
  const { plan, outputs } = run(
    { mode: "narrowed", tests: ["a", "b", "c", "d"], counts: { selected: 4, shardTotal: 1 } },
    { concurrency: 1, files },
    ["--max-shards", "8"],
  );
  assert.equal(outputs["shard-total"], "3"); // 1500 s / 600 s
  assert.equal(outputs.shards, "[1,2,3]");
  assert.equal(outputs.sized, "true");
  assert.equal(plan.counts.shardTotal, 3);
  assert.equal(plan.legs.length, 3);
  assert.deepEqual(plan.legs.flat().sort(), ["a", "b", "c", "d"]);
  assert.equal(plan.timings.estimateSeconds, 1500);
});

test("a Gherkin-shaped plan keeps its own shardTotal and shards in step", () => {
  const { plan, outputs } = run(
    { any: true, features: ["x.feature", "y.feature"], shardTotal: 1, shards: [1], legs: [["x.feature", "y.feature"]] },
    { files: { "x.feature": 700, "y.feature": 700 } },
    ["--items-key", "features", "--max-shards", "6", "--empty-shards", "1"],
  );
  assert.equal(plan.shardTotal, 2);
  assert.deepEqual(plan.shards, [1, 2]);
  assert.deepEqual(plan.legs, [["x.feature"], ["y.feature"]]);
  assert.equal(outputs.binding, "false");
});

test("a full plan is left untouched", () => {
  const original = { mode: "full", tests: [], counts: { shardTotal: 4 } };
  const { plan, outputs } = run(original, { files: {} });
  assert.deepEqual(plan, original);
  assert.equal(outputs.sized, "false");
});

test("no ledger at all is an even split by count, never a failure", () => {
  const { plan, outputs } = run({ mode: "narrowed", tests: Array.from({ length: 30 }, (_, i) => `t${i}`), counts: {} }, null, ["--max-shards", "4"]);
  // 30 items at the 30 s default = 900 s → 2 legs of 15 items.
  assert.equal(outputs["shard-total"], "2");
  assert.deepEqual(plan.legs.map((l) => l.length), [15, 15]);
});

test("a binding cap is a warning in the log and an output", () => {
  const files = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, 600]));
  const { outputs, log } = run({ mode: "narrowed", tests: Object.keys(files), counts: {} }, { files }, ["--max-shards", "4"]);
  assert.equal(outputs["shard-total"], "4");
  assert.equal(outputs.binding, "true");
  assert.match(log, /::warning title=shard cap binds \(t\)::this selection wants 10 leg\(s\)/);
});

// ── A full run's enumerated inventory (FUT-6961) ─────────────────────────────
test("an enumerated full plan is packed like a selection", () => {
  const { plan, outputs } = run(
    { mode: "full", enumerated: true, tests: ["a", "b", "c", "d"], counts: { selected: 4, shardTotal: 8 } },
    { concurrency: 1, files: { a: 500, b: 500, c: 400, d: 100 } },
    ["--max-shards", "8"],
  );
  assert.equal(outputs.sized, "true");
  assert.equal(outputs["shard-total"], "3");
  assert.equal(plan.counts.shardTotal, 3);
  assert.deepEqual(plan.legs.flat().sort(), ["a", "b", "c", "d"]);
  assert.deepEqual(plan.timings.notInInventory, []);
});

test("a full plan that does not enumerate, or enumerates nothing, is left to the runner", () => {
  for (const doc of [{ mode: "full", tests: ["a"] }, { mode: "full", enumerated: true, tests: [] }]) {
    const { plan, outputs } = run(doc, { files: { a: 1 } });
    assert.equal(outputs.sized, "false", JSON.stringify(doc));
    assert.equal(plan.legs, undefined);
  }
});

test("an item the ledger measured, on disk, but missing from the inventory is warned about, not added", () => {
  const dir = mkdtempSync(join(tmpdir(), "lane-timings-inventory-"));
  writeFileSync(join(dir, "kept.test.ts"), "");
  writeFileSync(join(dir, "dropped.test.ts"), "");
  const planPath = join(dir, "plan.json");
  const ledgerPath = join(dir, "ledger.json");
  writeFileSync(planPath, JSON.stringify({ mode: "full", enumerated: true, tests: ["kept.test.ts"] }));
  writeFileSync(ledgerPath, JSON.stringify({ files: { "kept.test.ts": 10, "dropped.test.ts": 10, "deleted.test.ts": 10 } }));
  const log = execFileSync("node", [SIZE, "--lane", "t", "--plan", planPath, "--ledger", ledgerPath], {
    cwd: dir, env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" }, encoding: "utf8",
  });
  assert.match(log, /::warning title=lane-timings \(t\): the inventory misses measured items::1 item\(s\).*first dropped\.test\.ts/);
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  assert.deepEqual(plan.timings.notInInventory, ["dropped.test.ts"]);
  assert.deepEqual(plan.legs.flat(), ["kept.test.ts"]);
});

test("a leg priced past the target is named, whatever set the count", () => {
  const { log } = run({ mode: "full", enumerated: true, tests: ["huge", "x"] }, { concurrency: 1, files: { huge: 900, x: 10 } }, ["--max-shards", "8"]);
  assert.match(log, /::warning title=legs past the target \(t\)::leg \d ~15m00s priced past 10m00s; largest item huge/);
});

test("sizing keeps the plan's distance cut", () => {
  const distance = { maxSteps: 3, applied: true, why: "far", dropped: { z: 4 } };
  const { plan, outputs } = run({ mode: "narrowed", tests: ["a"], counts: { selected: 1, dropped: 1, shardTotal: 1 }, distance }, { files: { a: 5 } });
  assert.equal(outputs.sized, "true");
  assert.deepEqual(plan.distance, distance);
  assert.equal(plan.counts.dropped, 1);
});
