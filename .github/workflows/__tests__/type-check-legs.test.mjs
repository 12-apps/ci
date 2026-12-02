import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runBlock } from "./run-block.mjs";

// future-pay FUT-6001: off a pull request, the full type check peaks at the
// SUM of the tsc processes turbo runs at once (web 10.9 GB beside admin,
// prisma and the rest OOM-killed a 14.1 GB slot, FUT-6047). `type-check-legs`
// splits that one job into parallel jobs, one slot each, so the peaks no
// longer add up. A pull request, and a caller that passes nothing, keep the
// one job named Type Check. This pins the matrix, the REAL `run:` block of the
// "Type check" step (with a fake `pnpm` that records its arguments) and the
// one leg that writes the turbo cache.

const WORKFLOW = new URL("../monorepo-static.yml", import.meta.url);
const source = readFileSync(WORKFLOW, "utf8");

/** The lines of the `type-check` job, up to the next job. */
function jobText(name) {
  const lines = source.split("\n");
  const at = lines.indexOf(`  ${name}:`);
  assert.ok(at >= 0, `no job ${name}`);
  let end = at + 1;
  while (end < lines.length && !/^ {2}\S/.test(lines[end])) end += 1;
  return lines.slice(at, end).join("\n");
}

const job = jobText("type-check");

/** The matrix expression's two operands: the caller's legs and the default. */
function matrixOperands() {
  const m = /^ {8}leg: \$\{\{ fromJSON\(\(github\.event_name != 'pull_request' && inputs\.type-check-legs\) \|\| '(.+)'\) \}\}$/m.exec(job);
  assert.ok(m, "the matrix reads type-check-legs off a pull request only, with a literal default");
  return { fallback: m[1] };
}

/** GitHub's evaluation of the matrix: the first truthy operand, then fromJSON. */
function legs(event, input) {
  const { fallback } = matrixOperands();
  return JSON.parse((event !== "pull_request" && input) || fallback);
}

const SPLIT = JSON.stringify([
  { name: "Type Check", filter: "--filter=!web" },
  { name: "Type Check · web", filter: "--filter=web", "save-cache": false },
]);

test("nothing passed: one leg named Type Check, with no filter, as before", () => {
  assert.deepEqual(legs("push", ""), [{ name: "Type Check", filter: "" }]);
  assert.deepEqual(legs("workflow_dispatch", ""), [{ name: "Type Check", filter: "" }]);
  assert.match(job, /^ {4}name: \$\{\{ matrix\.leg\.name \}\}$/m);
});

test("a pull request keeps one leg even when the caller passes legs", () => {
  assert.deepEqual(legs("pull_request", SPLIT), [{ name: "Type Check", filter: "" }]);
});

test("off a pull request, the caller's legs are the jobs", () => {
  assert.deepEqual(legs("workflow_dispatch", SPLIT).map((l) => l.name), ["Type Check", "Type Check · web"]);
});

test("a leg failing does not cancel the other: each reports its own errors", () => {
  assert.match(job, /^ {6}fail-fast: false$/m);
});

test("only a leg without save-cache: false writes the turbo cache", () => {
  const save = /- name: Save turbo cache\n\s+if: \$\{\{ (.+) \}\}/.exec(job);
  assert.ok(save, "the save step has an if");
  assert.match(save[1], /matrix\.leg\.save-cache != false/);
  assert.match(save[1], /github\.event_name != 'pull_request'/);
});

const FAKE_PNPM = `#!/bin/bash
echo "$*" >> "$CALLS"
exit 0
`;

function run(vars) {
  const dir = mkdtempSync(join(tmpdir(), "type-check-legs-"));
  try {
    writeFileSync(join(dir, "step.sh"), runBlock(source, "Type check"));
    writeFileSync(join(dir, "pnpm"), FAKE_PNPM);
    chmodSync(join(dir, "pnpm"), 0o755);
    const calls = join(dir, "calls");
    writeFileSync(calls, "");
    const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", join(dir, "step.sh")], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: calls, GITHUB_EVENT_NAME: "workflow_dispatch", SELECTION_BASE: "", TYPE_CHECK_ALONE: "", LEG_FILTER: "", ...vars },
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a leg runs check-types with its own filter, once", () => {
  assert.deepEqual(run({ LEG_FILTER: "--filter=!web" }).calls, ["turbo run check-types --filter=!web"]);
  assert.deepEqual(run({ LEG_FILTER: "--filter=web" }).calls, ["turbo run check-types --filter=web"]);
  assert.deepEqual(run({ LEG_FILTER: " --filter=!web  --filter=!admin " }).calls, ["turbo run check-types --filter=!web --filter=!admin"]);
});

test("a leg's filter wins over type-check-alone, which applies to the one-job form only", () => {
  assert.deepEqual(run({ LEG_FILTER: "--filter=web", TYPE_CHECK_ALONE: "web" }).calls, ["turbo run check-types --filter=web"]);
});

test("a pull request is unchanged: --affected", () => {
  assert.deepEqual(run({ GITHUB_EVENT_NAME: "pull_request", SELECTION_BASE: "abc123", LEG_FILTER: "--filter=web" }).calls, ["turbo run check-types --affected"]);
});

test("no leg filter: one invocation over everything, as before", () => {
  assert.deepEqual(run({}).calls, ["turbo run check-types"]);
});

test("anything but a --filter= argument fails the leg and runs nothing", () => {
  for (const bad of ["--force", "web", "--filter=", "--filter=web --concurrency=1"]) {
    const r = run({ LEG_FILTER: bad });
    assert.equal(r.status, 2, `${bad} is refused`);
    assert.deepEqual(r.calls, [], `${bad} runs nothing`);
    assert.match(r.out, /type-check-legs: '.+' is not a --filter=… argument/);
  }
});
