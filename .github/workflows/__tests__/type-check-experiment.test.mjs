import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

// future-pay FUT-8863: the type check starts inside the tier that buckets the
// run, so a caller cannot switch it with `needs.static.outputs.experiment`.
// The job gets the name in its environment instead. '' is control, off a pull
// request and with no registry, so a caller without experiments sees no change.

const DIR = new URL("../", import.meta.url);
const source = readFileSync(new URL("monorepo-static.yml", DIR), "utf8");
const LINE = "      CI_EXPERIMENT: ${{ needs.changes.outputs.experiment }}";

/** A job's block, from its name to the next key at the same indent. */
function jobBlock(text, name) {
  const lines = text.split("\n");
  const at = lines.indexOf(`  ${name}:`);
  assert.ok(at >= 0, `no job ${name}`);
  const end = lines.findIndex((l, i) => i > at && /^ {2}[a-z][a-z0-9-]*:$/.test(l));
  return lines.slice(at, end < 0 ? undefined : end);
}

/** The lines of the job's own environment block, not a step's. */
function jobEnv(text, name) {
  const block = jobBlock(text, name);
  const at = block.indexOf("    env:");
  if (at < 0) return [];
  const end = block.findIndex((l, i) => i > at && /^ {0,4}\S/.test(l));
  return block.slice(at + 1, end);
}

test("Type Check carries the run's experiment in its job environment", () => {
  assert.ok(jobEnv(source, "type-check").includes(LINE));
  assert.ok(jobBlock(source, "type-check").includes("    needs: changes"), "the job must need the one that assigns the bucket");
  assert.match(jobBlock(source, "changes").join("\n"), /^ {6}experiment: \$\{\{ steps\.experiment\.outputs\.experiment \}\}$/m);
});

test("Type Check carries every experiment of the run beside it", () => {
  assert.ok(jobEnv(source, "type-check").includes("      CI_EXPERIMENTS: ${{ needs.changes.outputs.experiments }}"));
  assert.match(jobBlock(source, "changes").join("\n"), /^ {6}experiments: \$\{\{ steps\.experiment\.outputs\.experiments \}\}$/m);
});

test("the contract goes red when the line is gone or moves to one step", () => {
  assert.ok(!jobEnv(source.replace(`${LINE}\n`, ""), "type-check").includes(LINE));
  const step = "      - name: Pre-typecheck setup\n";
  const inStep = source.replace(`    env:\n${LINE}\n`, "").replace(step, `${step}        env:\n    ${LINE}\n`);
  assert.ok(inStep.includes(LINE.trim()));
  assert.ok(!jobEnv(inStep, "type-check").includes(LINE));
});

test("no other workflow sets CI_EXPERIMENT", () => {
  const files = readdirSync(DIR).filter((f) => f.endsWith(".yml"));
  const setters = files.flatMap((f) => [...readFileSync(new URL(f, DIR), "utf8").matchAll(/^\s+CI_EXPERIMENT:/gm)].map(() => f));
  assert.deepEqual(setters, ["monorepo-static.yml"]);
});

test("this suite is on a line of self-test.yml, which lists its suites by hand", () => {
  assert.match(readFileSync(new URL("self-test.yml", DIR), "utf8"), /run: node --test \S*__tests__\/type-check-experiment\.test\.mjs$/m);
});
