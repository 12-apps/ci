import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// The retry gate replays what the previous run of this branch already proved
// broken. A non-zero exit fails this tier, and through the tier's RESULT it
// stops every lane the consumer gates on it. It does not hold lint, type-check
// or actionlint: they start beside it, as soon as `changes` ends.
//
// Two mistakes would leave every run looking healthy:
//
//   - A `needs: retry-gate` back on one of the three. Nothing breaks; every
//     pull request only waits for one more runner before that job starts.
//   - `!cancelled()` or `always()` in their conditions. Without a status
//     function GitHub adds `success()`, so a failed `changes` leaves them not
//     run. With one, they start after a FAILED `changes` on a push, where
//     `code` is forced to 'true'.
//
// And one would break the gate itself: `continue-on-error` on its job or on a
// step keeps the tier green after a failed replay, so the consumer's lanes
// start on a tree already proved broken.
//
// Dependency-free (node: builtins, raw-text scan), matching its neighbours:
// they run in self-test.yml's `action-scripts` job, which has no install step.

const WORKFLOWS = fileURLToPath(new URL("../", import.meta.url));
const STATIC_WORKFLOW = path.join(WORKFLOWS, "monorepo-static.yml");
const MAJORS = path.join(WORKFLOWS, "../majors.json");

/** The jobs that start beside the gate, each with the output that selects it. */
const BESIDE = [
  ["lint", "code"],
  ["type-check", "code"],
  ["actionlint", "workflows"],
];

/**
 * The `jobs:` blocks of a workflow, as `{ name, body }`.
 *
 * matrix-zero-guard.test.mjs exports an identical splitter, and importing it
 * would be the obvious move — but self-test.yml runs each file as its own
 * `node --test <file>` step, and importing a TEST file executes its tests too.
 * The other file's assertions would then be reported under this step's name,
 * so a failure there would be read as a failure here. Fourteen lines of text
 * splitting is the cheaper of the two.
 */
function jobBlocks(source) {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (start === -1) return [];
  const heads = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = /^ {2}([A-Za-z_][\w-]*):\s*$/.exec(lines[i]);
    if (m) heads.push({ name: m[1], line: i });
  }
  return heads.map(({ name, line }, i) => ({
    name,
    body: lines.slice(line, i + 1 < heads.length ? heads[i + 1].line : lines.length).join("\n"),
  }));
}

const source = () => readFileSync(STATIC_WORKFLOW, "utf8");
const jobs = () => new Map(jobBlocks(source()).map((j) => [j.name, j]));

/** A job's block without its comment lines, which may name what it must not use. */
const code = (job) => job.body.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

/** One job-level key with its value, up to the next key of the same level. */
const jobKey = (job, key) =>
  new RegExp(`^ {4}${key}:.*(?:\\n {5,}.*)*`, "m").exec(code(job))?.[0] ?? "";

test("the retry gate is a job, bounded, and downstream of Detect Changes", () => {
  const gate = jobs().get("retry-gate");
  assert.ok(gate, "monorepo-static.yml defines no `retry-gate` job");
  assert.match(
    jobKey(gate, "needs"),
    /^ {4}needs:\s*changes$/,
    "the retry gate must run AFTER Detect Changes — it is what decides the tier runs at all",
  );
  assert.match(
    gate.body,
    /timeout-minutes:/,
    "every lane the caller gates on this tier waits for the gate; an unbounded hang here stalls them all",
  );
});

test("the gate is opt-in, and pull-request only", () => {
  const gate = jobs().get("retry-gate");
  assert.match(
    gate.body,
    /inputs\.retry-gate-command != ''/,
    "an unconfigured consumer must skip the lane entirely, not run an empty command",
  );
  assert.match(
    gate.body,
    /github\.event_name == 'pull_request'/,
    "on push this tier IS the post-merge safety net, whose contract is to skip nothing",
  );
});

test("a failed replay fails the gate, and the gate fails the tier", () => {
  assert.doesNotMatch(
    code(jobs().get("retry-gate")),
    /continue-on-error/,
    "with `continue-on-error`, on the job or on a step, the tier stays green after a failed " +
      "replay and every lane the caller gates on it starts",
  );
});

test("the probe is the shared action, by its full path", () => {
  // A relative `./.github/actions/...` resolves against the CALLER's checkout,
  // so it works in every self-test here and dies for the consumer.
  // reusable-workflow-refs.test.mjs enforces that repo-wide; this pins that the
  // probe specifically is the shared action rather than a consumer command,
  // which is the whole point of the move — the job-name table it reads is a set
  // of strings THESE workflows own.
  //
  // The major is READ from `.github/majors.json`, not spelled here. It was
  // spelled here, as `@v1`, and that is the same hardcoded-tag rot FUT-959 was
  // about one level down: this assertion would have gone red on the sweep that
  // moved the pin and invited someone to "fix" it by editing the digit, which
  // buys nothing and rots again at the next major. major-pin-refs.test.mjs
  // already enforces that the pin IS the supported major; this one only cares
  // that the probe is the shared action addressed by full path.
  const supported = JSON.parse(
    readFileSync(MAJORS, "utf8"),
  ).supported;
  const gate = jobs().get("retry-gate");
  assert.match(
    gate.body,
    new RegExp(String.raw`uses:\s*12-apps/ci/\.github/actions/failure-ledger@${supported}\b`),
  );
  assert.match(gate.body, /mode:\s*probe/);
});

test("nothing in the gate installs a toolchain before the probe has spoken", () => {
  const gate = jobs().get("retry-gate");
  const lines = gate.body.split(/\r?\n/);
  const probeAt = lines.findIndex((l) => /id:\s*ledger/.test(l));
  assert.ok(probeAt !== -1, "the probe step must carry `id: ledger` so later steps can read it");

  // Every step that costs real time must be gated on the probe's answer —
  // that gating is the entire reason this lane is free on a green branch.
  for (const marker of [/pnpm\/action-setup/, /actions\/setup-node/, /pnpm install/]) {
    const at = lines.findIndex((l) => marker.test(l));
    assert.ok(at !== -1, `expected a step matching ${marker} in the retry gate`);
    assert.ok(at > probeAt, `the step matching ${marker} must come after the probe`);
    const window = lines.slice(Math.max(0, at - 6), at + 6).join("\n");
    assert.match(
      window,
      /steps\.ledger\.outputs\.any == 'true'/,
      `the step matching ${marker} must be gated on the probe — an ungated install ` +
        "costs every green push the toolchain this lane exists to avoid",
    );
  }
});

for (const [name, output] of BESIDE) {
  test(`${name} starts beside the retry gate, not behind it`, () => {
    const job = jobs().get(name);
    assert.ok(job, `monorepo-static.yml defines no \`${name}\` job`);
    assert.match(
      jobKey(job, "needs"),
      /^ {4}needs:\s*changes$/,
      `${name} must declare \`needs: changes\` alone; behind the gate it waits for one more ` +
        "runner on every pull request",
    );
    assert.doesNotMatch(
      jobKey(job, "if"),
      /retry-gate/,
      `${name} must not read the gate's result; it does not wait for the gate`,
    );
  });

  test(`${name} runs on its own output, and not after a failed Detect Changes`, () => {
    const condition = jobKey(jobs().get(name), "if");
    assert.ok(
      condition.includes(`needs.changes.outputs.${output} == 'true'`),
      `${name} must be selected by the \`${output}\` output of Detect Changes`,
    );
    assert.doesNotMatch(
      condition,
      /\b(?:always|cancelled|failure)\s*\(/,
      `${name} must use no status function: one of them removes the implicit \`success()\`, ` +
        "and the job then starts after a failed Detect Changes",
    );
  });
}
