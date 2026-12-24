import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The hand-over of a generated folder (.github/actions/generated-artifact) is
// opt-in. Off, its steps are SKIPPED, not run as a no-op, and every job keeps
// the steps, commands and order it had: a consumer may be measuring one of
// these jobs while another caller tries the hand-over.

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const USES = "uses: 12-apps/ci/.github/actions/generated-artifact@v2";
const MISS = "steps.lane-verdict.outputs.hit != 'true'";
const NOT_EMPTY = "steps.green.outputs.empty != 'true'";
const ON = "inputs.generated-artifact != ''";
const DECIDED = `${ON} && (inputs.generated-artifact-experiment == '' || contains(needs.changes.outputs.experiments, format(',{0},', inputs.generated-artifact-experiment)))`;

/** A job's steps, each as its trimmed lines, comments and blanks dropped. */
function steps(text, job) {
  const lines = text.split("\n");
  const at = lines.indexOf(`  ${job}:`);
  assert.ok(at >= 0, `no job ${job}`);
  const end = lines.findIndex((l, i) => i > at && /^ {2}\S/.test(l) && !l.trimStart().startsWith("#"));
  const out = [];
  for (const line of lines.slice(at, end < 0 ? undefined : end)) {
    if (/^ {6}- /.test(line)) out.push([]);
    if (out.length && line.trim() && !line.trimStart().startsWith("#")) out.at(-1).push(line.trim().replace(/^- /, ""));
  }
  return out;
}
const nameOf = (step) => (step.find((l) => l.startsWith("name: ")) ?? step[0]).replace(/^(name|uses): /, "").replace(/^(\S+\/\S+)@.*$/, "$1");
const isOurs = (step) => step.includes(USES);
const conditionOf = (step) => step.find((l) => l.startsWith("if: ")).replace(/^if: \$\{\{ (.*) \}\}$/, "$1");

const consumers = [
  ["monorepo-tests.yml", "unit-tests", "Pre-test setup", [ON]],
  ["monorepo-tests.yml", "build", "Pre-build setup", [ON, MISS, NOT_EMPTY]],
  ["monorepo-tests.yml", "integration-tests", "Pre-integration setup", [ON]],
  ["monorepo-tests.yml", "integration-postgres", "Pre-integration setup", [ON]],
  ["package-gates.yml", "gates", "Pre-command", [ON, MISS]],
  ["quality.yml", "e2e-reliability", "Pre-e2e setup", [ON, "steps.changed-specs.outputs.any == 'true'"]],
  ["nextjs-prod-smoke.yml", "smoke", "Pre-command", [ON, "steps.probe.outputs.present == 'true'"]],
];

for (const [file, job, before, condition] of consumers) {
  test(`${file} ${job}: the restore sits between the install and the first command that generates`, () => {
    const all = steps(read(file), job);
    const names = all.map(nameOf);
    const ours = all.filter(isOurs);
    assert.equal(ours.length, 1);
    const at = all.findIndex(isOurs);
    assert.ok(names.indexOf("Install dependencies") < at && at < names.indexOf(before), names.join(" > "));
    assert.equal(conditionOf(ours[0]), condition.join(" && "));
    assert.ok(ours[0].includes("mode: restore"));
    assert.ok(ours[0].includes("continue-on-error: true"), "a hand-over problem never fails the job");
    assert.ok(ours[0].some((l) => /^timeout-minutes: [1-3]$/.test(l)), "a hung download is cut short");
  });
}

/** The steps of Type Check without the hand-over, in order. */
const TYPE_CHECK = [
  "Checkout",
  "Resolve Node for the verdict",
  "Fetch the base for turbo --affected",
  "Pin the affected selection context",
  "Restore the lane's last green head",
  "Narrow to the lane's last green head",
  "Look up a recorded lane verdict",
  "pnpm/action-setup",
  "actions/setup-node",
  "Install dependencies",
  "Pre-typecheck setup",
  "Restore turbo cache",
  "Type check",
  "Save turbo cache",
  "Remember this head as the lane's last green",
  "Save the lane's last green head",
  "Record the lane verdict",
];

test("Type Check publishes right after its generate, and only when asked", () => {
  const all = steps(read("monorepo-static.yml"), "type-check");
  const at = all.findIndex(isOurs);
  assert.equal(all.filter(isOurs).length, 1);
  assert.equal(nameOf(all[at - 1]), "Pre-typecheck setup");
  assert.equal(nameOf(all[at + 1]), "Restore turbo cache");
  assert.equal(conditionOf(all[at]), [
    DECIDED, "strategy.job-index == 0", MISS, NOT_EMPTY,
  ].join(" && "));
  assert.ok(all[at].includes("mode: produce"));
  assert.ok(all[at].includes("continue-on-error: true"));
  assert.ok(all[at].some((l) => /^timeout-minutes: [1-3]$/.test(l)));
});

test("off, Type Check is the job it was: one skipped step, and nothing else reads the switch", () => {
  const all = steps(read("monorepo-static.yml"), "type-check");
  assert.deepEqual(all.filter((s) => !isOurs(s)).map(nameOf), TYPE_CHECK);
  // Skipped, not a no-op: a false `if:` starts no process and downloads nothing the job waits for.
  assert.ok(conditionOf(all.find(isOurs)).startsWith(`${DECIDED} && `));
  // No other step, key, command or environment line of the job mentions it.
  const rest = all.filter((s) => !isOurs(s)).flat().join("\n");
  assert.doesNotMatch(rest, /generated-artifact/);
  // No step reads an output of ours: it has no id to be read by.
  assert.ok(!all.find(isOurs).some((l) => l.startsWith("id:")));
});

/**
 * A workflow expression over plain strings, evaluated as GitHub does: `contains`
 * on a string is a case-insensitive substring, `format` fills `{0}`.
 */
function evaluate(expression, values) {
  const js = expression.replace(/\b(?:inputs|needs|jobs|steps|strategy)(?:\.[\w-]+)+/g, (name) => {
    assert.ok(name in values, `${name} has no value in this test`);
    return JSON.stringify(values[name]);
  });
  const contains = (text, part) => text.toLowerCase().includes(part.toLowerCase());
  const format = (text, value) => text.replace("{0}", value);
  return new Function("contains", "format", `return ${js};`)(contains, format);
}

test("a run takes part when its experiments hold the named one, whole", () => {
  const text = read("monorepo-static.yml");
  const output = /\n {6}generated-artifact:\n(?: {8}description: >-\n(?: {10}.*\n)+) {8}value: \$\{\{ (.*) \}\}\n/.exec(text)?.[1];
  assert.ok(output, "the tier says what the later jobs should restore");
  const publish = conditionOf(steps(text, "type-check").find(isOurs));
  const cases = [
    ["hand-over", ",hand-over,", true],
    ["hand-over", ",other,hand-over,another,", true],
    ["hand-over", "", false],
    ["hand-over", ",other,", false],
    ["hand-over", ",hand-over-2,", false],
    ["hand-over", ",no-hand-over,", false],
    // No name given: every run that sets the input.
    ["", "", true],
    ["", ",other,", true],
  ];
  for (const [name, experiments, on] of cases) {
    for (const input of ["a.json", ""]) {
      const values = {
        "inputs.generated-artifact": input,
        "inputs.generated-artifact-experiment": name,
        "jobs.changes.outputs.experiments": experiments,
        "needs.changes.outputs.experiments": experiments,
        "strategy.job-index": 0,
        "steps.lane-verdict.outputs.hit": "",
        "steps.green.outputs.empty": "",
      };
      const said = `${name || "(none)"} in "${experiments}", input "${input}"`;
      assert.equal(evaluate(output, values), on ? input : "", said);
      assert.equal(evaluate(publish, values), on && input !== "", said);
    }
  }
});

test("no other job of the tier takes part", () => {
  const text = read("monorepo-static.yml");
  assert.equal(text.split(USES).length - 1, 1);
  assert.equal(read("monorepo-tests.yml").split(USES).length - 1, 4);
});

test("the inputs are optional and off by default", () => {
  const files = ["monorepo-static.yml", "monorepo-tests.yml", "package-gates.yml", "nextjs-prod-smoke.yml", "quality.yml"];
  for (const file of files) {
    const block = /\n {6}generated-artifact:\n([\s\S]*?)\n {6}\S/.exec(read(file));
    assert.ok(block, file);
    assert.match(block[1], /required: false\n {8}default: ''$/, file);
  }
  assert.match(read("monorepo-static.yml"), /\n {6}generated-artifact-experiment:\n[\s\S]*?required: false\n {8}default: ''\n/);
});

test("the artifact lives one day, needs no attempt number, and no step of it can fail a job", () => {
  const action = readFileSync(new URL("../../actions/generated-artifact/action.yml", import.meta.url), "utf8");
  assert.match(action, /retention-days: 1\n/);
  assert.match(action, /if-no-files-found: error/);
  assert.doesNotMatch(action, /run_attempt/);
  const body = action.slice(action.indexOf("  steps:"));
  const count = (re) => (body.match(re) ?? []).length;
  assert.equal(count(/^ {4}- /gm), 5);
  assert.equal(count(/^ {6}continue-on-error: true$/gm), 5);
});

test("every suite is on a line of self-test.yml, which lists its suites by hand", () => {
  const text = read("self-test.yml");
  assert.match(text, /run: node --test \S*__tests__\/generated-artifact-wiring\.test\.mjs$/m);
  assert.match(text, /run: node --test \S*__tests__\/generated-artifact-recipe\.test\.mjs$/m);
  assert.match(text, /run: node --test \.github\/actions\/generated-artifact\/__tests__\/\*\.test\.mjs$/m);
});

test("the action uploads only what was packed, and downloads only its own artifact", () => {
  const action = readFileSync(new URL("../../actions/generated-artifact/action.yml", import.meta.url), "utf8");
  const parts = action.slice(action.indexOf("\n  steps:\n")).split(/\n {4}- /).slice(1);
  const line = (part, key) => new RegExp(`(?:^|\\n) *${key}: (.*)`).exec(part)?.[1];
  assert.deepEqual(parts.map((p) => [line(p, "id") ?? line(p, "uses"), line(p, "if")]), [
    ["begin", undefined],
    ["pack", "${{ inputs.mode == 'produce' && steps.begin.outputs.name != '' }}"],
    ["actions/upload-artifact@v4", "${{ inputs.mode == 'produce' && steps.pack.outputs.ready == 'true' }}"],
    ["actions/download-artifact@v4", "${{ inputs.mode == 'restore' && steps.begin.outputs.name != '' }}"],
    ["restore", "${{ inputs.mode == 'restore' && steps.begin.outputs.name != '' }}"],
  ]);
  for (const part of parts) assert.equal(line(part, "continue-on-error"), "true");
  const [, , upload, download] = parts;
  assert.equal(line(upload, "name"), "Publish the generated folder to this run");
  assert.match(upload, /\n {8}name: \$\{\{ steps\.begin\.outputs\.name \}\}\n/);
  assert.equal(line(upload, "retention-days"), "1");
  assert.equal(line(download, "pattern"), "${{ steps.begin.outputs.name }}");
  assert.equal(line(upload, "path"), "${{ steps.begin.outputs.directory }}");
  assert.equal(line(download, "path"), "${{ steps.begin.outputs.directory }}");
});
