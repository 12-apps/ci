import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

// future-pay FUT-6047: the full type check (`Static / Type Check` off a pull
// request) peaks at 100% of a 4-core, ~14 GB slot on every cold run and is
// OOM-killed (exit 137, a kernel cgroup kill, no V8 heap error) about 1 run in
// 15: web's tsc alone is 10.7 GB, and turbo starts up to ten at once. On a
// 28 GB slot the same job peaks at 15-19 GB and nothing dies. `memory-runner`
// lets a caller send THAT job, and no other, to a pool of memory-sized slots
// (scripts/runner-host, a memory pool). The caller decides when, with an
// expression; a caller that passes nothing sees no change.
//
// The list is exact in both directions: another job that picks up the label by
// a copy-paste (Unit Tests, Build) fails below, and so does Type Check losing it.

/** `<file>` → the jobs that read `memory-runner`, and nothing else in the file. */
export const MEMORY_JOBS = new Map([["monorepo-static.yml", ["type-check"]]]);

/** The operand a job of this workflow carries after any light/medium one, or "". */
export const memoryOperand = (job, file) => (MEMORY_JOBS.get(file)?.includes(job) ? "inputs.memory-runner || " : "");

const TODAY = "inputs.runner || vars.CI_RUNNER || 'ubuntu-latest'";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

/** `runs-on:` at the job's own indent, verbatim. */
const runnerOf = (source, name) => {
  const lines = source.split("\n");
  const at = lines.indexOf(`  ${name}:`);
  if (at < 0) return undefined;
  for (let i = at + 1; i < lines.length && !/^ {0,2}\S/.test(lines[i]); i += 1) {
    const m = /^ {4}runs-on:\s*(.+?)\s*$/.exec(lines[i]);
    if (m) return m[1];
  }
  return undefined;
};

/** Evaluates a runs-on expression as GitHub does: the first nonempty operand. */
function choose(expression, values) {
  const inner = /^\$\{\{ (.*) \}\}$/.exec(expression)?.[1];
  assert.ok(inner, `not an expression: ${expression}`);
  for (const operand of inner.split(" || ")) {
    if (operand === "'ubuntu-latest'") return "ubuntu-latest";
    assert.ok(Object.hasOwn(values, operand), `unexpected operand ${operand}`);
    if (values[operand]) return values[operand];
  }
  return "";
}

/** Every job of a workflow that declares its own runs-on. */
const jobsWithRunner = (source) =>
  [...source.matchAll(/^ {2}([a-z][a-z0-9-]*):\n/gm)].map((m) => m[1]).filter((name) => runnerOf(source, name) !== undefined);

const values = (memory, runner = "", fleet = "future-pay-ci") => ({
  "inputs.light-runner": "",
  "inputs.medium-runner": "",
  "inputs.memory-runner": memory,
  "inputs.runner": runner,
  "vars.CI_RUNNER": fleet,
});

/** Whether a mutated source still satisfies the contract this suite pins. */
function contractHolds(source) {
  const runsOn = runnerOf(source, "type-check");
  if (runsOn !== `\${{ inputs.memory-runner || ${TODAY} }}`) return false;
  const moved = jobsWithRunner(source).filter((j) => choose(runnerOf(source, j), values("future-pay-ci-memory")) === "future-pay-ci-memory");
  return moved.length === 1 && moved[0] === "type-check";
}

const STATIC = "monorepo-static.yml";
const source = read(STATIC);

test("memory-runner is an optional input that defaults to empty", () => {
  const block = /^ {6}memory-runner:\n([\s\S]*?)(?=^ {6}\S|^ {4}\S)/m.exec(source)?.[1];
  assert.ok(block, "memory-runner has its own block");
  assert.match(block, /^ {8}type: string$/m);
  assert.match(block, /^ {8}required: false$/m);
  assert.match(block, /^ {8}default: ''$/m);
});

test("Type Check reads memory-runner first, and only Type Check reads it", () => {
  assert.equal(runnerOf(source, "type-check"), `\${{ inputs.memory-runner || ${TODAY} }}`);
  const jobs = jobsWithRunner(source);
  assert.ok(jobs.length >= 5, `the sweep reads the workflow's jobs, saw ${jobs.length}`);
  const reading = jobs.filter((j) => /inputs\.memory-runner/.test(runnerOf(source, j)));
  assert.deepEqual(reading, ["type-check"]);
});

test("an empty memory-runner runs every job where it ran before", () => {
  for (const j of jobsWithRunner(source)) {
    const runsOn = runnerOf(source, j);
    const before = runsOn.replace("inputs.memory-runner || ", "");
    for (const v of [values(""), values("", "", ""), values("", "ubuntu-latest")]) {
      assert.equal(choose(runsOn, v), choose(before, v), `${j}`);
    }
  }
  assert.equal(choose(runnerOf(source, "type-check"), values("")), "future-pay-ci");
  assert.equal(choose(runnerOf(source, "type-check"), values("", "", "")), "ubuntu-latest");
});

test("a memory label moves Type Check and no other job, and wins over runner", () => {
  const moved = jobsWithRunner(source).filter((j) => choose(runnerOf(source, j), values("future-pay-ci-memory")) === "future-pay-ci-memory");
  assert.deepEqual(moved, ["type-check"]);
  assert.equal(choose(runnerOf(source, "type-check"), values("future-pay-ci-memory", "ubuntu-latest")), "future-pay-ci-memory");
});

test("Type Check losing the label, or another job gaining it, is caught", () => {
  assert.ok(contractHolds(source), "the contract holds on the real file");
  const lost = source.replace("inputs.memory-runner || inputs.runner", "inputs.runner");
  assert.notEqual(lost, source);
  assert.equal(contractHolds(lost), false);
  const gained = source.replace(
    /(^ {2}lint:\n(?:(?! {4}runs-on:).*\n)*? {4}runs-on: \$\{\{ )/m,
    "$1inputs.memory-runner || ",
  );
  assert.notEqual(gained, source);
  assert.equal(contractHolds(gained), false);
});

test("no workflow outside the list reads or declares memory-runner", () => {
  const files = readdirSync(new URL("../", import.meta.url)).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.length >= 30, `the sweep reads the workflows directory, saw ${files.length}`);
  for (const file of files) {
    if (!MEMORY_JOBS.has(file)) assert.doesNotMatch(read(file), /inputs\.memory-runner|^ {6}memory-runner:/m, file);
  }
});

test("the pool the input's description points to is documented", () => {
  assert.match(source, /\(scripts\/runner-host, a memory pool\)/);
  const readme = readFileSync(new URL("../../../scripts/runner-host/README.md", import.meta.url), "utf8");
  assert.match(readme, /^## A memory pool$/m);
  assert.match(readme, /SLOTS_PER_HOST=1 HOST_SLOTS=1/);
});

test("the hosted self-test executes this suite", () => {
  assert.match(read("self-test.yml"), /^        run: node --test \.github\/workflows\/__tests__\/memory-runner\.test\.mjs$/m);
});
