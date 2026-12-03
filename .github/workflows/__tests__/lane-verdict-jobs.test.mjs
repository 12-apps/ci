// A single-job lane verdict follows resolution of its immutable selection and
// runtime, precedes dependency setup/work, and is recorded LAST. The corrected
// placement adds a small startup cost; an unresolved context cannot be skipped.
//
// Three placements, each of which fails silently when broken:
//
//   - a lookup AFTER the install still "works": the job pays the install it
//     was meant to skip and the log still says the lane was skipped;
//   - a work step WITHOUT the gate still runs on a hit — lint or the build
//     executes, the job stays green, and the skip is a fiction in the summary;
//   - a record that is not the last step, or not gated on `success()`, makes a
//     claim before the job has finished earning it: a later step fails, the
//     key is saved anyway, and the next identical tree skips the failing lane.
//
// So the four jobs are asserted over the workflow text, and the action's own
// probe is pinned to `lookup-only`.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { jobBlocks } from "./matrix-zero-guard.test.mjs";

const WORKFLOWS = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFileSync(path.join(WORKFLOWS, file), "utf8");
const ACTION = readFileSync(path.join(WORKFLOWS, "../actions/lane-verdict/action.yml"), "utf8");
const VERDICT = readFileSync(path.join(WORKFLOWS, "../actions/lane-verdict/verdict.mjs"), "utf8");
const PROVENANCE = readFileSync(path.join(WORKFLOWS, "../actions/lane-verdict/provenance.mjs"), "utf8");

/** Every job that carries a lane verdict, and the input that turns it on. */
const JOBS = [
  { file: "monorepo-static.yml", job: "lint", lane: "lint", input: "lint-fingerprint-command" },
  { file: "monorepo-static.yml", job: "type-check", lane: "type-check", input: "type-check-fingerprint-command" },
  { file: "monorepo-tests.yml", job: "build", lane: "build", input: "build-fingerprint-command" },
  { file: "package-gates.yml", job: "gates", lane: "gates", input: "fingerprint-command" },
];

/** A job's steps as [{ head, block }], split on the 6-space `- ` that opens each. */
function steps(body) {
  const lines = body.split("\n");
  const starts = lines.map((l, i) => (/^ {6}- /.test(l) ? i : -1)).filter((i) => i !== -1);
  return starts.map((s, k) => ({ head: lines[s], block: lines.slice(s, k + 1 < starts.length ? starts[k + 1] : lines.length).join("\n") }));
}

for (const { file, job, lane, input } of JOBS) {
  const source = read(file);
  const body = Object.fromEntries(jobBlocks(source).map((j) => [j.name, j.body]))[job];

  test(`${file} declares ${input}, opt-in and empty by default`, () => {
    const block = new RegExp(`^      ${input}:\\n((?:(?:        .*|)\\n)+)`, "m").exec(source);
    assert.ok(block, `${input} is not declared — a caller passing it is a startup failure`);
    assert.match(block[1], /required: false/);
    assert.match(block[1], /default: ''/);
  });

  test(`${job}: lookup follows context resolution but precedes dependency setup and work`, () => {
    const all = steps(body);
    const checkout = all.findIndex((s) => /actions\/checkout@/.test(s.block));
    const lookup = all.findIndex((s) => /id: lane-verdict/.test(s.block));
    assert.notEqual(lookup, -1, `${job} has no lane-verdict lookup`);
    assert.ok(checkout < lookup);
    // `green-restore` / `green` (FUT-4557) resolve the lane's last green head: context the key carries.
    const allowed = /actions\/checkout@|id: verdict-node|id: base\n|id: selection\n|id: ratchet-base\n|id: green-restore\n|id: green\n/;
    assert.deepEqual(all.slice(0, lookup).filter((s) => !allowed.test(s.block)), [], "only checkout and verifiable context resolution precede lookup");
    const node = all.findIndex((s) => /id: verdict-node/.test(s.block));
    assert.ok(checkout < node && node < lookup, "the actual Node patch is resolved before lookup");
    assert.doesNotMatch(all[node].block, /\n\s+cache:/, "dependency-cache work stays after a miss");
    const setup = all.findIndex((s) => /pnpm\/action-setup@/.test(s.block));
    assert.ok(lookup < setup, "the lookup must precede pnpm setup and dependency installation");
    assert.match(all[lookup].block, new RegExp(`if: \\$\\{\\{ inputs\\.${input} != '' && github\\.event_name == 'pull_request'`), "opt-in, and never off a pull request");
    assert.match(all[lookup].block, /uses: 12-apps\/ci\/\.github\/actions\/lane-verdict@v2/);
    assert.match(all[lookup].block, new RegExp(`lane: ${lane}\\n`));
    assert.match(all[lookup].block, new RegExp(`fingerprint-command: \\$\\{\\{ inputs\\.${input} \\}\\}`));
    assert.match(all[lookup].block, /key-material: \|\n\s+node=\$\{\{ inputs\.node-version \}\}/, "the Node version is part of how the lane runs");
    assert.match(all.find((s) => /actions\/setup-node@/.test(s.block) && !/id: verdict-node/.test(s.block)).block,
      /node-version: \$\{\{ steps\.verdict-node\.outputs\.node-version \|\| inputs\.node-version \}\}/,
      "execution reuses the exact resolved patch rather than resolving a floating version twice");
  });

  test(`${job}: E7/E8 identity uses the resolved base, central implementation and actual runtime`, () => {
    const lookup = steps(body).find((s) => /id: lane-verdict/.test(s.block)).block;
    if (job === "gates") {
      assert.match(lookup, /ratchet-base=\$\{\{ steps\.ratchet-base\.outputs\.base-sha \}\}/);
      assert.match(lookup, /ratchet-merge-base=\$\{\{ steps\.ratchet-base\.outputs\.merge-base \}\}/);
    } else {
      assert.match(lookup, /base=\$\{\{ steps\.selection\.outputs\.base-sha \}\}/);
      assert.match(lookup, /merge-base=\$\{\{ steps\.selection\.outputs\.merge-base \}\}/);
      if (file === "monorepo-static.yml") assert.match(body, /STACK_BASE: \$\{\{ needs\.changes\.outputs\.stack-base \}\}/);
    }
    // The action adds this automatically instead of relying on a workflow
    // context property to identify an independently moving @v2 action.
    assert.match(VERDICT, /identity = executionIdentity/);
    assert.match(VERDICT, /context = identity\(\)/);
    assert.match(VERDICT, /JSON\.stringify\(\[context, material, fingerprintCommand\]\)/);
    assert.match(PROVENANCE, /implementation: implementationHash\(sourceRoot\)/);
    for (const name of ["process.version", "process.platform", "process.arch", "env.RUNNER_OS", "env.RUNNER_ARCH", "env.ImageOS", "env.ImageVersion"]) {
      assert.ok(PROVENANCE.includes(name), name);
    }
    assert.doesNotMatch(lookup, /github\.job_workflow_sha|github\.event\.pull_request\.base\.sha/);
  });

  test(`${job}: every step after the lookup is gated on the verdict, and the record is last`, () => {
    const all = steps(body);
    const lookup = all.findIndex((s) => /id: lane-verdict/.test(s.block));
    const after = all.slice(lookup + 1);
    const record = after.at(-1);
    assert.match(record.block, /name: Record the lane verdict/, "the record must be the LAST step of the job");
    assert.match(record.block, /mode: record/);
    // FUT-5279: a job with the since-green narrowing step skips on its empty range too.
    const narrows = all.some((s) => /\n\s+id: green\n/.test(s.block));
    const gate = narrows ? String.raw` && steps\.green\.outputs\.empty != 'true'` : "";
    assert.match(record.block, new RegExp(String.raw`if: \$\{\{ success\(\) && steps\.lane-verdict\.outputs\.key != '' && steps\.lane-verdict\.outputs\.hit != 'true'${gate} \}\}`), "record only from a job whose every step passed, only when a key exists, never after a hit or an empty range");
    assert.match(record.block, /key: \$\{\{ steps\.lane-verdict\.outputs\.key \}\}/);
    const ungated = after.slice(0, -1).filter((s) => !new RegExp(String.raw`^        if: .*steps\.lane-verdict\.outputs\.hit != 'true'${gate}`, "m").test(s.block));
    assert.deepEqual(ungated.map((s) => s.head.trim()), [], `${job}: a step that runs on a hit or on an empty range makes the skip a fiction (FUT-5279)`);
  });

  test(`${job}: a step that already had a condition keeps it`, () => {
    // The gate is ADDED to a condition, never substituted for it: a turbo cache
    // save gated off pull requests must stay gated off pull requests.
    const all = steps(body);
    const gate = all.some((s) => /\n\s+id: green\n/.test(s.block)) ? String.raw` && steps\.green\.outputs\.empty != 'true'` : "";
    for (const s of all) {
      if (/actions\/cache\/save@/.test(s.block) && /turbo-/.test(s.block)) {
        // type-check-legs (type-check-legs.test.mjs) adds its one-writer leg
        // condition between the two; it never replaces either.
        const leg = job === "type-check" ? String.raw` && matrix\.leg\.save-cache != false` : "";
        assert.match(s.block, new RegExp(String.raw`if: \$\{\{ \(github\.event_name != 'pull_request'\)${leg} && steps\.lane-verdict\.outputs\.hit != 'true'${gate} \}\}`));
      }
    }
  });
}

test("the action probes with lookup-only and records only in record mode with a key", () => {
  assert.match(ACTION, /uses: actions\/cache\/restore@v4\n\s+with:\n\s+path: \.lane-verdict\/\$\{\{ inputs\.lane \}\}\n\s+key: \$\{\{ steps\.key\.outputs\.key \}\}\n\s+lookup-only: true/);
  assert.match(ACTION, /if: \$\{\{ inputs\.mode == 'lookup' && steps\.key\.outputs\.key != '' \}\}\n\s+uses: actions\/cache\/restore@v4/, "no key, no probe");
  const saves = [...ACTION.matchAll(/if: (.*)\n\s+uses: actions\/cache\/save@v4/g)].map((m) => m[1]);
  assert.deepEqual(saves, ["${{ inputs.mode == 'record' && inputs.key != '' }}"]);
  assert.match(ACTION, /hit:\n\s+description:.*\n\s+value: \$\{\{ steps\.report\.outputs\.hit \}\}/);
  assert.match(ACTION, /key:\n\s+description:.*\n\s+value: \$\{\{ steps\.key\.outputs\.key \}\}/);
});
