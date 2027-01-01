// skip-green must FILTER in the plan job, before the matrix is sized and before
// the plan artifact the shards download is uploaded; and RECORD in the verdict
// job, after the matrix, from a lane whose result is `success`.
//
// Both are placement rules and both fail silently when broken:
//
//   - a filter that runs after `affected-plan` uploaded its document rewrites
//     a file nobody runs — the shards download the unfiltered plan, every test
//     runs, and the log still says "skipped";
//   - a matrix sized from the UNFILTERED count boots shards for tests the
//     filtered plan no longer holds; sized without honouring a filtered zero,
//     it boots a shard to discover it has nothing to do;
//   - a record step gated on anything weaker than the lane's own `success`
//     writes a manifest a failed or cancelled run did not earn, and the next
//     push skips a test that was never green.
//
// Every rule below is asserted over the workflow text, per lane.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { jobBlocks } from "./matrix-zero-guard.test.mjs";
import { runBlock } from "./run-block.mjs";

const source = readFileSync(path.join(fileURLToPath(new URL("../", import.meta.url)), "monorepo-tests.yml"), "utf8");
const jobs = Object.fromEntries(jobBlocks(source).map((j) => [j.name, j.body]));
const LANES = ["unit", "integration"];

const UNIT_POLICY = "inputs.skip-green";
const INTEGRATION_POLICY = "inputs.integration-skip-green || inputs.skip-green";
/** The expression of every `policy:` in a job, in order. */
const policiesOf = (body) => [...body.matchAll(/^\s+policy: \$\{\{ (.*?) \}\}$/gm)].map((m) => m[1]);
/** GitHub's `a || b` over string inputs: the first that is not empty. */
const evaluate = (expression, inputs) =>
  expression.split(" || ").reduce((value, name) => value || (inputs[name.replace("inputs.", "")] ?? ""), "");

test("the skip-green inputs are declared, opt-in and empty by default", () => {
  for (const name of ["skip-green", "integration-skip-green", "skip-green-always-run"]) {
    // A folded description may hold blank lines; the block ends at the next
    // key indented like the input name itself.
    const block = new RegExp(`^      ${name}:\\n((?:(?:        .*|)\\n)+)`, "m").exec(source);
    assert.ok(block, `${name} is declared under workflow_call.inputs`);
    assert.match(block[1], /required: false/);
    assert.match(block[1], /default: ''/);
  }
});

for (const lane of LANES) {
  const plan = jobs[`${lane}-plan`];
  const verdict = jobs[`${lane}-verdict`];

  test(`${lane}-plan: the plan is not uploaded by affected-plan when skip-green is on`, () => {
    // With a timings ledger the plan is rewritten after the filter, so affected-plan leaves the upload then too.
    assert.match(
      plan,
      new RegExp(`upload-artifact: \\$\\{\\{ inputs\\.skip-green == '' && inputs\\.${lane}-timings-ledger == ''${lane === "integration" ? " && inputs\\.integration-postgres-tests == ''" : ""} \\}\\}`),
      "affected-plan must leave the upload to the filter path",
    );
  });

  test(`${lane}-plan: restore → filter → upload, in that order, and all after affected-plan`, () => {
    const at = (needle) => {
      const i = plan.indexOf(needle);
      assert.notEqual(i, -1, `${lane}-plan is missing: ${needle}`);
      return i;
    };
    const affected = at("id: affected");
    const restore = at("- name: Restore the green manifest");
    const filter = at("id: skipgreen");
    const upload = at("- name: Upload the filtered plan");
    const size = at("- name: Compute the shard list");
    assert.ok(affected < restore && restore < filter && filter < upload && upload < size, "order: affected-plan, restore, filter, upload, then size the matrix");
  });

  test(`${lane}-plan: the manifest is restored by a per-PR, per-lane-key PREFIX`, () => {
    assert.match(
      plan,
      new RegExp(`restore-keys: \\|\\n\\s+green-${lane}-\\$\\{\\{ steps\\.skip-green-key\\.outputs\\.value \\}\\}-pr\\$\\{\\{ github\\.event\\.pull_request\\.number \\}\\}-\\n`),
      "the newest manifest of THIS pull request, for a lane run THIS way",
    );
  });

  test(`${lane}-plan: skip-green is never active off a pull request`, () => {
    assert.match(plan, /id: skip-green-key\n\s+if: \$\{\{ inputs\.skip-green != '' && inputs\.affected-plan-config != '' && github\.event_name == 'pull_request' \}\}/);
  });

  test(`${lane}-plan: the matrix is sized from the FILTERED plan, zero included`, () => {
    assert.match(plan, /SKIP_GREEN_FILTERED: \$\{\{ steps\.skipgreen\.outputs\.filtered \}\}/);
    assert.match(plan, /SKIP_GREEN_ASKED: \$\{\{ steps\.skipgreen\.outputs\.shard-total \}\}/);
    assert.match(
      plan,
      /if \[ "\$\{SKIP_GREEN_FILTERED:-\}" = "true" \] && \[\[ "\$\{SKIP_GREEN_ASKED:-\}" =~ \^\[0-9\]\+\$ \]\]; then\n\s+PLAN_ASKED="\$SKIP_GREEN_ASKED"/,
      "a bash decision, not an expression `||`, so a filtered 0 is honoured",
    );
  });

  test(`${lane}-plan: the filter reads the same policy and always-run list the caller set`, () => {
    assert.deepEqual(policiesOf(plan), lane === "unit" ? [UNIT_POLICY] : [INTEGRATION_POLICY, INTEGRATION_POLICY]);
    assert.match(plan, /always-run: \$\{\{ inputs\.skip-green-always-run \}\}/);
    assert.match(plan, new RegExp(`skip-green-key: \\$\\{\\{ steps\\.skip-green-key\\.outputs\\.value \\}\\}`), "the key is an output for the verdict job");
  });

  test(`${lane}-verdict: records only from a lane whose result is success, after the matrix`, () => {
    assert.match(verdict, new RegExp(`needs\\.${lane}-tests\\.result == 'success'`), "the job itself is gated on the lane passing");
    assert.match(verdict, new RegExp(`lane-result: \\$\\{\\{ needs\\.${lane}-tests\\.result \\}\\}`), "and the record step is told the result, so it can refuse on its own");
    assert.match(verdict, new RegExp(`needs: \\[${lane}-plan, ${lane}-tests, ${lane}-signal${lane === "integration" ? ", integration-postgres" : ""}\\]`));
    assert.match(verdict, /mode: record/);
  });

  test(`${lane}-verdict: the manifest is saved only when something was recorded, under the run-scoped key`, () => {
    assert.match(verdict, /- name: Save the green manifest\n\s+if: \$\{\{ steps\.record\.outputs\.recorded == 'true' \}\}/);
    assert.match(
      verdict,
      new RegExp(`key: green-${lane}-\\$\\{\\{ needs\\.${lane}-plan\\.outputs\\.skip-green-key \\}\\}-pr\\$\\{\\{ github\\.event\\.pull_request\\.number \\}\\}-\\$\\{\\{ github\\.run_id \\}\\}`),
    );
  });

  test(`${lane}-verdict: the record reads the plan the shards RAN (the filtered artifact) and names the PR head`, () => {
    assert.match(verdict, new RegExp(`name: affected-plan-${lane}\\n\\s+path: \\.affected-plan`));
    assert.match(verdict, new RegExp(`plan: \\.affected-plan/affected-plan\\.${lane}\\.json`));
    assert.match(verdict, /head-sha: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/, "the skip line names a commit a human can find, not the merge ref");
  });

  test(`${lane}-verdict: still runs for skip-green alone, and the fingerprint steps stand down without a fingerprint`, () => {
    assert.match(verdict, new RegExp(`\\(needs\\.${lane}-plan\\.outputs\\.fingerprint != '' \\|\\| needs\\.${lane}-plan\\.outputs\\.skip-green-key != ''\\)`));
    assert.match(verdict, new RegExp(`- name: Note what passed\\n\\s+if: \\$\\{\\{ needs\\.${lane}-plan\\.outputs\\.fingerprint != '' \\}\\}`));
    assert.match(verdict, new RegExp(`- name: Save the lane verdict\\n\\s+if: \\$\\{\\{ needs\\.${lane}-plan\\.outputs\\.fingerprint != '' \\}\\}`));
  });
}

// ── The integration lane's own policy (FUT-8864) ─────────────────────────────

test("empty integration-skip-green leaves every filter on skip-green; a set one reaches both integration filters and no unit step", () => {
  const all = (inputs) => ["unit-plan", "integration-plan"].flatMap((job) => policiesOf(jobs[job]).map((e) => `${job}: ${evaluate(e, inputs)}`));
  for (const policy of ["shadow", "enforce"]) {
    assert.deepEqual(all({ "skip-green": policy, "integration-skip-green": "" }), [`unit-plan: ${policy}`, `integration-plan: ${policy}`, `integration-plan: ${policy}`]);
  }
  assert.deepEqual(all({ "skip-green": "enforce", "integration-skip-green": "shadow" }), ["unit-plan: enforce", "integration-plan: shadow", "integration-plan: shadow"]);
  assert.deepEqual(all({ "skip-green": "shadow", "integration-skip-green": "enforce" }), ["unit-plan: shadow", "integration-plan: enforce", "integration-plan: enforce"]);
});

test("integration-skip-green is read by the two filters' policy and nowhere else — so no key, no `if:` and no record depends on it", () => {
  const readers = source.split("\n").filter((line) => line.includes("inputs.integration-skip-green"));
  assert.deepEqual(readers.map((line) => line.trim()), Array(2).fill(`policy: \${{ ${INTEGRATION_POLICY} }}`));
  // Reading ALL inputs at once would carry it into a key without naming it.
  assert.doesNotMatch(source, /toJSON\(\s*(inputs|github|github\.event)\s*\)/i);
});

test("a run under one policy reads what a run under the other recorded: same key, same manifest", () => {
  const key = jobs["integration-plan"].slice(jobs["integration-plan"].indexOf("- name: Key the green manifest to how this lane runs"));
  const env = [...key.slice(0, key.indexOf("run: |")).matchAll(/^\s+([A-Z_]+): \$\{\{ (.*?) \}\}$/gm)].map((m) => ({ name: m[1], expression: m[2] }));
  assert.deepEqual(env.map((e) => e.name), ["LANE_NODE", "EXECUTION_ID", "LANE_VARS", "LANE_PRE", "LANE_CMD", "NEUTRAL_ENV", "PR_NUMBER"], "every input of the key is known here; a new one must be judged for policy dependence");
  const TMP = mkdtempSync(path.join(tmpdir(), "skip-green-policy-"));
  try {
    // The key step as the workflow runs it, each value a function of its own
    // expression and of the inputs the expression names.
    const keyUnder = (inputs) => {
      const out = path.join(TMP, "output");
      writeFileSync(out, "");
      // NEUTRAL_ENV holds variable names, so its probe value is the input itself.
      const values = Object.fromEntries(env.map(({ name, expression }) => [name, name === "NEUTRAL_ENV" ? inputs["skip-green-neutral-env"] ?? "" : `${expression}=${inputs[expression.replace("inputs.", "")] ?? "fixed"}`]));
      const run = spawnSync("bash", ["-c", runBlock(source.slice(source.indexOf("\n  integration-plan:")), "Key the green manifest to how this lane runs")], { env: { PATH: process.env.PATH, ...values, GITHUB_OUTPUT: out }, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      return /^value=(.+)$/m.exec(readFileSync(out, "utf8"))[1];
    };
    const base = { "skip-green": "enforce", "integration-command": "run it" };
    assert.equal(keyUnder({ ...base, "integration-skip-green": "shadow" }), keyUnder({ ...base, "integration-skip-green": "enforce" }));
    assert.notEqual(keyUnder(base), keyUnder({ ...base, "integration-command": "run it differently" }), "the probe sees an input the key does read");

    // And the manifest itself, through the real scripts, in both directions.
    const action = fileURLToPath(new URL("../../actions/skip-green/", import.meta.url));
    const node = (script, ...args) => {
      const run = spawnSync(process.execPath, [path.join(action, script), ...args], { env: { PATH: process.env.PATH }, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      return run.stdout;
    };
    const T = "tests/integration/a.integration.test.ts";
    const newPlan = (file) => writeFileSync(file, JSON.stringify({ lane: "integration", mode: "narrowed", why: "x", tests: [T], counts: { selected: 1 }, inputsVersion: "v", inputs: { [T]: "1".repeat(64) } }));
    for (const [first, second] of [["shadow", "enforce"], ["enforce", "shadow"]]) {
      const plan = path.join(TMP, `${first}.json`);
      const manifest = path.join(TMP, first, "integration.json");
      const filter = (policy) => (newPlan(plan), node("filter.mjs", "--lane", "integration", "--plan", plan, "--manifest", manifest, "--policy", policy), JSON.parse(readFileSync(plan, "utf8")));
      const id = ["--head-sha", "a".repeat(40), "--run-id", "7"];
      const shards = path.join(TMP, `${first}-shards`);
      const shard = (failures) => {
        const junit = path.join(TMP, "junit.xml");
        const log = path.join(TMP, "lane.log");
        writeFileSync(junit, `<testsuites><testsuite name="${T}" tests="1" failures="${failures}" errors="0" skipped="0"></testsuite></testsuites>`);
        writeFileSync(log, failures ? `FAIL ${T}\n` : "ok\n");
        node("shard.mjs", "--lane", "integration", "--plan", plan, "--shard", "1", "--shard-total", "1", "--outcome", failures ? "failure" : "success", "--reports", junit, "--log", log, "--out", path.join(shards, "s1.json"), ...id);
        return JSON.parse(readFileSync(path.join(shards, "s1.json"), "utf8"));
      };
      filter(first);
      const record = shard(0);
      assert.equal(record.passed, true, `a lane under ${first} writes its shard record`);
      node("record.mjs", "--lane", "integration", "--plan", plan, "--manifest", manifest, "--lane-result", "success", "--shard-records", shards, "--shard-total", "1", ...id);
      const next = filter(second);
      assert.equal((second === "enforce" ? next.skipped : next.wouldSkip)?.[0]?.greenRun, "7", `${second} reads what ${first} recorded`);
      assert.deepEqual(next.tests, second === "enforce" ? [] : [T], "shadow runs everything it reports");
      if (second === "shadow") {
        // A would-be skip that fails in the same run shows in both lists.
        const red = shard(1);
        assert.equal(red.passed, false);
        assert.deepEqual(red.evict, next.wouldSkip.map((s) => s.test));
      }
    }
  } finally {
    rmSync(TMP, { recursive: true, force: true });
  }
});

test("integration's shard records outlive the run for a later read; unit's do not", () => {
  const retention = Object.fromEntries(LANES.map((lane) => {
    const steps = Object.values(jobs).flatMap((body) => body.split(/^ {6}- /m)).filter((step) => step.includes(`name: skip-green-${lane}-a\${{ github.run_attempt }}-s\${{ matrix.shard }}`));
    assert.equal(steps.length, 1, `${lane}: one step uploads the shard record`);
    return [lane, steps[0].match(/^\s+retention-days: (\d+)$/m)?.[1]];
  }));
  assert.deepEqual(retention, { unit: "1", integration: "7" });
});

// ── The real-PostgreSQL job, run as the workflow wires it (FUT-8864) ─────────

const ACTION = fileURLToPath(new URL("../../actions/skip-green/", import.meta.url));
const PG = "tests/integration/race.postgres.integration.test.ts";
const PG_CLEAN = "tests/integration/calm.postgres.integration.test.ts";
const PG_PLAN = ".affected-plan/affected-plan.integration-postgres.json";

/** The job's recording steps: name, id, `if`, action and `with`, read off the workflow. */
function recordingSteps() {
  const body = jobs["integration-postgres"];
  const after = body.slice(body.indexOf("- name: Verify the real-PostgreSQL tests executed"));
  return after.split(/^ {6}- /m).slice(1).map((text) => {
    const field = (name) => new RegExp(`^ {8}${name}: (.+)$`, "m").exec(text)?.[1];
    const inputs = Object.fromEntries([...text.matchAll(/^ {10}([a-z-]+): (?!\|)(.+)$/gm)].map((m) => [m[1], m[2]]));
    return { id: field("id"), when: field("if"), uses: field("uses"), inputs };
  });
}

/** A GitHub expression over flat values: `&&`, `||`, `==`, `!=` mean the same in JavaScript. */
function evaluateStep(expression, values) {
  const js = expression
    .replace(/^\$\{\{ | \}\}$/g, "")
    .replace(/\b(?:steps|needs|github|inputs)\.[\w.-]+/g, (name) => JSON.stringify(values[name] ?? ""))
    .replace(/ == /g, " === ")
    .replace(/ != /g, " !== ");
  return new Function("always", `return (${js});`)(() => true);
}

/** The recording steps after a test step with this outcome; `store` is the pull request's saved cache. */
function runPostgresJob({ cwd, store, run, outcome, reports, log, signal = "success", cancelled = false }) {
  const values = {
    "github.event_name": "pull_request",
    "github.event.pull_request.head.sha": run.repeat(40),
    "needs.integration-plan.outputs.skip-green-key": "k",
    "steps.integration.outcome": outcome,
    "steps.pg-signal.outcome": outcome === "success" ? signal : "skipped",
    "inputs.integration-junit-reports": "reports",
  };
  const green = !cancelled && outcome === "success" && signal === "success";
  mkdirSync(path.join(cwd, "reports"), { recursive: true });
  const row = ([name, failures]) => `<testsuite name="${name}" tests="1" failures="${failures}" errors="0" skipped="0"></testsuite>`;
  writeFileSync(path.join(cwd, "reports", "junit.xml"), `<testsuites>${Object.entries(reports).map(row).join("")}</testsuites>`);
  writeFileSync(path.join(cwd, "integration-postgres.log"), log);
  for (const dir of [".skip-green-postgres", ".skip-green-shard"]) rmSync(path.join(cwd, dir), { recursive: true, force: true });
  for (const step of recordingSteps()) {
    if (step.id === "pg-signal") continue; // its answer is `signal`
    // A condition with no status function carries GitHub's implicit success().
    if (!(green || step.when.includes("always()")) || !evaluateStep(step.when, values)) continue;
    if (step.uses.startsWith("actions/cache/restore")) {
      if (existsSync(store)) cpSync(store, path.join(cwd, step.inputs.path), { recursive: true });
    } else if (step.uses.startsWith("actions/cache/save")) {
      rmSync(store, { recursive: true, force: true });
      cpSync(path.join(cwd, step.inputs.path), store, { recursive: true });
    } else {
      const { mode, ...inputs } = step.inputs;
      const args = Object.entries(inputs).flatMap(([k, v]) => [`--${k}`, v.startsWith("${{ ") ? String(evaluateStep(v, values)) : v]);
      const output = path.join(cwd, "output");
      writeFileSync(output, "");
      const ran = spawnSync(process.execPath, [path.join(ACTION, `${mode}.mjs`), ...args, "--run-id", run], { cwd, env: { PATH: process.env.PATH, GITHUB_OUTPUT: output }, encoding: "utf8" });
      assert.equal(ran.status, 0, ran.stderr);
      for (const m of readFileSync(output, "utf8").matchAll(/^([a-z-]+)=(.*)$/gm)) values[`steps.${step.id}.outputs.${m[1]}`] = m[2];
    }
  }
}

/** The plan job's half: filter the lane's plan against the saved manifest under `policy`. */
function filterPostgres({ cwd, store, policy }) {
  mkdirSync(path.join(cwd, ".affected-plan"), { recursive: true });
  writeFileSync(path.join(cwd, PG_PLAN), JSON.stringify({ lane: "integration-postgres", mode: "narrowed", why: "x", tests: [PG, PG_CLEAN], counts: { selected: 2 }, inputsVersion: "v", inputs: { [PG]: "1".repeat(64), [PG_CLEAN]: "2".repeat(64) } }));
  const ran = spawnSync(process.execPath, [path.join(ACTION, "filter.mjs"), "--lane", "integration-postgres", "--plan", PG_PLAN, "--manifest", path.join(store, "integration-postgres.json"), "--policy", policy], { cwd, env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  return JSON.parse(readFileSync(path.join(cwd, PG_PLAN), "utf8"));
}

function inTemp(body) {
  const cwd = mkdtempSync(path.join(tmpdir(), "skip-green-postgres-"));
  try {
    return body({ cwd, store: path.join(cwd, "store") });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** Run 1 green under `enforce`, run 2 under `shadow` ends as `second`: the tests run 3 runs under `enforce`. */
const thirdRun = (second) => inTemp((at) => {
  filterPostgres({ ...at, policy: "enforce" });
  runPostgresJob({ ...at, run: "1", outcome: "success", reports: { [PG]: 0, [PG_CLEAN]: 0 }, log: "ok\n" });
  const shadow = filterPostgres({ ...at, policy: "shadow" });
  assert.deepEqual(shadow.wouldSkip?.map((s) => s.test).sort(), [PG_CLEAN, PG], "run 1 was recorded, and its proof is good");
  assert.equal(shadow.tests.length, 2, "shadow runs both anyway");
  runPostgresJob({ ...at, run: "2", ...second });
  return filterPostgres({ ...at, policy: "enforce" }).tests;
});

test("real PostgreSQL: green, then red under shadow, then enforce RUNS the red test, not skips it on the first run's proof", () => {
  const reports = { [PG]: 1, [PG_CLEAN]: 0 };
  assert.deepEqual(thirdRun({ outcome: "failure", reports, log: ` FAIL  ${PG} > race\n` }), [PG], "the clean file keeps its proof");
  assert.deepEqual(thirdRun({ outcome: "failure", cancelled: true, reports, log: ` FAIL  ${PG} > race\n` }), [PG], "also when the run is cancelled after the failure");
});

test("real PostgreSQL: a red no file can be blamed for evicts the whole list", () => {
  const clean = { [PG]: 0, [PG_CLEAN]: 0 };
  assert.deepEqual(thirdRun({ outcome: "failure", reports: clean, log: "⎯⎯ Unhandled Errors ⎯⎯\n" }), [PG, PG_CLEAN]);
  assert.deepEqual(thirdRun({ outcome: "success", signal: "failure", reports: {}, log: "ok\n" }), [PG, PG_CLEAN], "a pass that executed nothing");
});

test("real PostgreSQL: a cancelled job records nothing green, and evicts nothing it did not see fail", () => {
  assert.deepEqual(thirdRun({ outcome: "cancelled", cancelled: true, reports: { [PG]: 1 }, log: "" }), []);
  inTemp((at) => {
    filterPostgres({ ...at, policy: "enforce" });
    runPostgresJob({ ...at, run: "1", outcome: "success", cancelled: true, reports: { [PG]: 0, [PG_CLEAN]: 0 }, log: "ok\n" });
    assert.equal(existsSync(at.store), false);
  });
});

// Every output a workflow reads off a composite action must be one the action
// DECLARES. An undeclared one is not an error anywhere: the expression reads
// as empty, and a bash `if` on it silently takes the other branch. Measured on
// future-pay run 36672278601: `skip-green` wrote `filtered=true` to
// GITHUB_OUTPUT, the action had no `filtered:` under `outputs:`, and the plan
// job saw `SKIP_GREEN_FILTERED:` empty — an enforce that dropped a test still
// sized its matrix from the unfiltered count.
const WORKFLOWS = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFileSync(path.join(WORKFLOWS, file), "utf8");
for (const [action, stepId] of [["skip-green", "skipgreen"], ["lane-verdict", "lane-verdict"]]) {
  test(`every steps.${stepId}.outputs.* the workflows read is declared by the ${action} action`, () => {
    const actionYml = readFileSync(path.join(WORKFLOWS, `../actions/${action}/action.yml`), "utf8");
    const declared = new Set([...actionYml.slice(actionYml.indexOf("\noutputs:"), actionYml.indexOf("\nruns:")).matchAll(/^  ([a-z][a-z-]*):\s*$/gm)].map((m) => m[1]));
    const used = new Set();
    for (const file of ["monorepo-tests.yml", "monorepo-static.yml", "package-gates.yml"]) {
      for (const m of read(file).matchAll(new RegExp(`steps\\.${stepId}\\.outputs\\.([a-z][a-z-]*)`, "g"))) used.add(m[1]);
    }
    assert.ok(used.size > 0, `no workflow reads ${stepId} outputs — the sweep is aimed wrong`);
    assert.deepEqual([...used].filter((o) => !declared.has(o)), [], `read by a workflow, declared by no action output — reads as EMPTY at run time`);
  });
}

