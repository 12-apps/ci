import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { jobsOf } from "./job-timeouts.test.mjs";
import { declaredInputs } from "./declared-inputs.test.mjs";

// FUT-6265: a main-fleet slot is 4 pinned cores and ~14 GB on an m host or
// ~28 GB on an r host, and the scaler picks m or r by spot price. The jobs
// below need the four cores but little memory (future-pay PR #6500, 2026-12-04:
// Unit Tests 2.8 GB, Integration Tests 5.0, Build 5.6).
// `cpu-runner` lets a caller send exactly those to a pool of compute-sized
// slots, 4 cores and ~7 GB (scripts/runner-host/README.md, "A cpu pool").
// Every other job keeps its runner, and a caller that passes nothing sees no
// change.
//
// The list is exact in both directions: a memory-heavy job (Type Check, Static
// Gates, SPA E2E) or a plan that picks up the cpu label by a copy-paste fails
// below.

/** `<file>` → the jobs that read `cpu-runner`, and nothing else in the file. */
export const CPU_JOBS = new Map([
  ["monorepo-tests.yml", ["unit-tests", "build", "integration-tests"]],
]);

/**
 * The inputs that route one job apart from the other two (FUT-8318): that job
 * reads its own before `cpu-runner`, and no other job reads it.
 */
const OWN_INPUT = new Map([
  ["integration-tests", "integration-runner"],
  ["build", "build-runner"],
]);

/** The operands a job of this workflow puts just before its usual runner, or "". */
export const cpuOperand = (job, file) => {
  if (!CPU_JOBS.get(file)?.includes(job)) return "";
  const own = OWN_INPUT.get(job);
  return `${own ? `inputs.${own} || ` : ""}inputs.cpu-runner || `;
};

const todayOf = (source) =>
  declaredInputs(source)?.includes("runner")
    ? "inputs.runner || vars.CI_RUNNER || 'ubuntu-latest'"
    : "vars.CI_RUNNER || 'ubuntu-latest'";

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

const runnerOf = (source, name) => {
  const lines = source.split("\n");
  const at = lines.indexOf(`  ${name}:`);
  for (let i = at + 1; i < lines.length && !/^ {0,2}\S/.test(lines[i]); i += 1) {
    const m = /^ {4}runs-on:\s*(.+?)\s*$/.exec(lines[i]);
    if (m) return m[1];
  }
  return undefined;
};

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const empty = { "inputs.light-runner": "", "inputs.medium-runner": "", "inputs.memory-runner": "", "inputs.cpu-runner": "", "inputs.integration-runner": "", "inputs.build-runner": "", "inputs.runner": "" };

for (const [file, cpu] of CPU_JOBS) {
  const source = read(file);
  const jobs = jobsOf(source).filter((j) => j.definesRunner);

  for (const input of ["cpu-runner", ...OWN_INPUT.values()]) {
    test(`${file}: ${input} is an optional input that defaults to empty`, () => {
      assert.ok(declaredInputs(source)?.includes(input), `${input} is declared`);
      const block = new RegExp(`^ {6}${input}:\\n([\\s\\S]*?)(?=^ {6}\\S|^ {4}\\S)`, "m").exec(source)?.[1];
      assert.ok(block, `${input} has its own block`);
      assert.match(block, /^ {8}type: string$/m);
      assert.match(block, /^ {8}required: false$/m);
      assert.match(block, /^ {8}default: ''$/m);
    });
  }

  test(`${file}: only ${cpu.join(", ")} read cpu-runner, first`, () => {
    for (const name of cpu) assert.ok(jobs.some((j) => j.name === name), `${file} has no job ${name}`);
    const reading = jobs.filter((j) => /inputs\.cpu-runner/.test(runnerOf(source, j.name) ?? "")).map((j) => j.name);
    assert.deepEqual(reading.sort(), [...cpu].sort());
    for (const name of cpu) assert.equal(runnerOf(source, name), `\${{ ${cpuOperand(name, file)}${todayOf(source)} }}`, name);
  });

  test(`${file}: an empty cpu-runner yields exactly today's expression`, () => {
    for (const vars of ["future-pay-ci", ""]) {
      for (const name of cpu) {
        const values = { ...empty, "vars.CI_RUNNER": vars };
        assert.equal(choose(runnerOf(source, name), values), choose(`\${{ ${todayOf(source)} }}`, values), `${name} with CI_RUNNER='${vars}'`);
      }
    }
  });

  test(`${file}: a cpu label moves the listed jobs and no other`, () => {
    const values = { ...empty, "inputs.cpu-runner": "future-pay-ci-cpu", "vars.CI_RUNNER": "future-pay-ci" };
    const moved = jobs.filter((j) => choose(runnerOf(source, j.name), values) === "future-pay-ci-cpu").map((j) => j.name);
    assert.deepEqual(moved.sort(), [...cpu].sort());
  });

  // The ways a caller splits the lanes, and where each job of the file goes.
  const usual = "future-pay-ci";
  for (const [title, labels, expected] of [
    ["integration-runner alone moves only Integration Tests", { "inputs.integration-runner": "medium" }, ["integration-tests"]],
    ["the usual label next to cpu-runner moves only Unit Tests and Build", { "inputs.cpu-runner": "medium", "inputs.integration-runner": usual }, ["build", "unit-tests"]],
    ["build-runner alone moves only Build", { "inputs.build-runner": "medium" }, ["build"]],
    ["build-runner wins over cpu-runner", { "inputs.build-runner": "medium", "inputs.cpu-runner": usual }, ["build"]],
  ]) {
    test(`${file}: ${title}`, () => {
      const values = { ...empty, ...labels, "vars.CI_RUNNER": usual };
      const moved = jobs.filter((j) => choose(runnerOf(source, j.name), values) === "medium").map((j) => j.name);
      assert.deepEqual(moved.sort(), expected);
      assert.ok(jobs.every((j) => [usual, "medium"].includes(choose(runnerOf(source, j.name), values))), "every other job keeps its runner");
    });
  }
}

for (const [job, input] of OWN_INPUT) {
  test(`only monorepo-tests.yml's ${job} reads ${input}`, () => {
    for (const file of readdirSync(new URL("../", import.meta.url)).filter((f) => /\.ya?ml$/.test(f))) {
      const source = read(file);
      const reading = jobsOf(source).filter((j) => (runnerOf(source, j.name) ?? "").includes(`inputs.${input}`)).map((j) => j.name);
      assert.deepEqual(reading, file === "monorepo-tests.yml" ? [job] : [], file);
    }
  });
}

test("no workflow outside the list reads or declares cpu-runner", () => {
  const files = readdirSync(new URL("../", import.meta.url)).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.length >= 30, `the sweep reads the workflows directory, saw ${files.length}`);
  for (const file of files) {
    if (!CPU_JOBS.has(file)) assert.doesNotMatch(read(file), /inputs\.cpu-runner|^ {6}cpu-runner:/m, file);
  }
});

test("no job reads the cpu label together with another class's label", () => {
  for (const file of readdirSync(new URL("../", import.meta.url)).filter((f) => /\.ya?ml$/.test(f))) {
    assert.doesNotMatch(read(file), /^ {4}runs-on: .*inputs\.cpu-runner.*inputs\.(light|medium|memory)-runner|^ {4}runs-on: .*inputs\.(light|medium|memory)-runner.*inputs\.cpu-runner/m, file);
  }
});

/** Prepends the cpu operand to one job's runs-on, as a copy-paste would. */
const giveCpu = (source, job) =>
  source.replace(new RegExp(`(^  ${job}:\\n(?:(?! {4}runs-on:).*\\n)*? {4}runs-on: \\$\\{\\{ )`, "m"), "$1inputs.cpu-runner || ");

test("a memory-heavy job or a plan given the cpu label is caught", () => {
  // Type Check peaks at 8.3 GB and SPA E2E at 11.7: more than a ~7 GB slot.
  for (const [file, job] of [["monorepo-static.yml", "type-check"], ["monorepo-tests.yml", "unit-plan"], ["monorepo-tests.yml", "integration-postgres"]]) {
    const source = read(file);
    const mutated = giveCpu(source, job);
    assert.notEqual(mutated, source, `${file}:${job} was mutated`);
    const reading = jobsOf(mutated).filter((j) => j.definesRunner && /inputs\.cpu-runner/.test(runnerOf(mutated, j.name) ?? "")).map((j) => j.name);
    assert.notDeepEqual(reading.sort(), [...(CPU_JOBS.get(file) ?? [])].sort(), `${file}:${job}`);
  }
});

test("a cpu job that loses the label is caught", () => {
  const source = read("monorepo-tests.yml");
  const lost = source.replace(/(^  build:\n(?:(?! {4}runs-on:).*\n)*? {4}runs-on: \$\{\{ )inputs\.build-runner \|\| inputs\.cpu-runner \|\| /m, "$1inputs.build-runner || ");
  assert.notEqual(lost, source);
  assert.notEqual(runnerOf(lost, "build"), `\${{ ${cpuOperand("build", "monorepo-tests.yml")}${todayOf(lost)} }}`);
});

test("the hosted self-test executes this suite", () => {
  const selfTest = read("self-test.yml");
  assert.match(selfTest, /^        run: node --test \.github\/workflows\/__tests__\/cpu-runner\.test\.mjs$/m);
});
