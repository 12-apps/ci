import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { SCHEMA, isRetryGate } from "../lib/ledger.mjs";
import { MAX_LEDGERS, collectLedger } from "../probe.mjs";

// A run stopped by its own retry gate leaves a ledger that names the gate and
// no test file. Reading that ledger alone forgets the failure the gate has just
// reproduced, and nothing goes red to say so: a consumer whose plan leaves the
// test out can then merge it broken. These pin the walk back to the run that
// did name it.

const T = "apps/web/lib/x/__tests__/t.test.ts";
const U = "apps/web/lib/x/__tests__/u.test.ts";
const I = "apps/api/__tests__/i.test.ts";

const entry = (lane, ...files) => ({ lane, job: `Tests / ${lane}`, step: "Run", files });
const gateFailure = { job: "Static / Retry Gate", step: "Replay", why: "no replay lane matches this job" };
const ledger = (id, replay, unreplayable = []) => ({ schema: SCHEMA, run: { id: String(id) }, replay, unreplayable });
const gated = (id, replay = []) => ledger(id, replay, [gateFailure]);

/** Walk `history` (newest first); an Error in it is thrown by the fetch. */
async function walk(history) {
  const read = [];
  const document = await collectLedger(
    history.map((_, i) => ({ id: 100 - i, i })),
    async ({ i }) => {
      read.push(i);
      if (history[i] instanceof Error) throw history[i];
      return structuredClone(history[i]);
    },
  );
  return { document, read: read.length };
}

test("A fails T, B's gate replays it: C still replays T", async () => {
  const { document, read } = await walk([gated(2), ledger(1, [entry("unit", T)])]);
  assert.deepEqual(document, gated(2, [entry("unit", T)]));
  assert.equal(read, 2);
});

test("a newest ledger that names the gate AND Lint still walks back", async () => {
  // Lint and Type Check run beside the gate, so one run can fail in both.
  const lintFailure = { job: "Static / Lint", step: "Lint", why: "no replay lane matches this job" };
  for (const unreplayable of [[gateFailure, lintFailure], [lintFailure, gateFailure]]) {
    const { document, read } = await walk([ledger(2, [], unreplayable), ledger(1, [entry("unit", T)])]);
    assert.deepEqual(document, ledger(2, [entry("unit", T)], unreplayable));
    assert.equal(read, 2);
  }
});

test("two gate failures in a row still reach the run that named T", async () => {
  const { document, read } = await walk([gated(3), gated(2), ledger(1, [entry("unit", T)])]);
  assert.deepEqual(document.replay, [entry("unit", T)]);
  assert.equal(read, 3);
});

test("the walk ends with the first ledger that does not name the gate", async () => {
  // What came before that run was already answered by its lanes running.
  const { document, read } = await walk([gated(3), ledger(2, [entry("unit", T)]), ledger(1, [entry("unit", U)])]);
  assert.deepEqual(document.replay, [entry("unit", T)]);
  assert.equal(read, 2);
});

test("one lane is a union of files, and another lane is added", async () => {
  const { document } = await walk([
    gated(2, [entry("unit", T)]),
    ledger(1, [entry("unit", T, U), entry("integration", I)]),
  ]);
  assert.deepEqual(document.replay, [entry("unit", T, U), entry("integration", I)]);
});

test("a newest ledger without the gate is the document, unread beyond", async () => {
  const newest = ledger(2, [entry("unit", T), entry("unit", U)], [{ job: "Static / Lint", step: "Lint", why: "x" }]);
  const { document, read } = await walk([newest, ledger(1, [entry("unit", I)])]);
  assert.deepEqual(document, newest);
  assert.equal(read, 1);
});

for (const [what, bad] of [
  ["missing or expired", null],
  ["unreadable", new Error("could not read the ledger artifact")],
  ["of another schema", { ...ledger(1, [entry("unit", U)]), schema: SCHEMA + 1 }],
]) {
  test(`an older ledger that is ${what} ends the walk with what was collected`, async () => {
    const { document, read } = await walk([gated(3), gated(2, [entry("unit", T)]), bad, ledger(0, [entry("unit", U)])]);
    assert.deepEqual(document.replay, [entry("unit", T)]);
    assert.equal(read, 3);
  });
}

test("a malformed older ledger costs only its own entries", async () => {
  const malformed = { schema: SCHEMA, replay: [null, { lane: "unit", files: "x" }, { lane: "unit", files: [7, U] }] };
  const { document } = await walk([gated(2, [entry("unit", T)]), malformed]);
  assert.deepEqual(document.replay, [entry("unit", T, U)]);
});

test("no older failed run leaves the newest ledger as it was", async () => {
  assert.deepEqual(await walk([gated(1)]), { document: gated(1), read: 1 });
});

test("the newest ledger's own absence, error or schema is passed through", async () => {
  assert.deepEqual(await walk([null, ledger(1, [entry("unit", T)])]), { document: null, read: 1 });
  await assert.rejects(walk([new Error("boom")]), /boom/);
  const future = { ...gated(2), schema: SCHEMA + 1 };
  assert.deepEqual(await walk([future, ledger(1, [])]), { document: future, read: 1 });
});

test("the walk is bounded", async () => {
  assert.equal(MAX_LEDGERS, 10);
  const { document, read } = await walk([
    ...Array.from({ length: MAX_LEDGERS }, (_, i) => gated(50 - i)),
    ledger(1, [entry("unit", T)]),
  ]);
  assert.equal(read, MAX_LEDGERS);
  assert.deepEqual(document.replay, []);
});

test("the gate pattern matches the job monorepo-static.yml declares", () => {
  const workflow = readFileSync(new URL("../../../workflows/monorepo-static.yml", import.meta.url), "utf8");
  const name = /^ {2}retry-gate:\n {4}name: (.+)$/m.exec(workflow)?.[1];
  assert.ok(name, "monorepo-static.yml declares no named `retry-gate` job");
  assert.ok(isRetryGate(name), `"${name}" is not matched`);
  assert.ok(isRetryGate(`Static / ${name}`));
  assert.ok(isRetryGate(`CI / Static / ${name}`));
  for (const other of ["Static / Lint", "Retry Gate Report", "Not A Retry Gate", undefined]) {
    assert.equal(isRetryGate(other), false, `${other}`);
  }
});

/**
 * Run the real program, with GitHub stubbed at `fetch` and `unzip` at PATH.
 *
 * The cases above hold the walk; these hold what `main` does with it. `ledgers`
 * is keyed by run id, all below the current run's.
 */
function probe(ledgers, { present = [], quarantine = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "probe-walk-"));
  try {
    for (const file of present) writeFileSync(join(dir, file), "");
    writeFileSync(join(dir, "flaky.json"), JSON.stringify(quarantine));
    writeFileSync(join(dir, "unzip"), '#!/bin/sh\ncat "$2"\n');
    chmodSync(join(dir, "unzip"), 0o755);
    const runs = Object.keys(ledgers).map((id) => ({ id: Number(id), name: "CI", conclusion: "failure" }));
    writeFileSync(
      join(dir, "stub.mjs"),
      `const ledgers = ${JSON.stringify(ledgers)};
      globalThis.fetch = async (url) => {
        console.log("GET " + url);
        const run = /runs\\/(\\d+)\\/artifacts/.exec(url)?.[1];
        if (run) return Response.json({ artifacts: [{ name: "ci-failure-ledger", archive_download_url: "zip:" + run }] });
        if (url.startsWith("zip:")) return Response.json(ledgers[url.slice(4)]);
        return Response.json({ workflow_runs: ${JSON.stringify(runs)} });
      };`,
    );
    const { stdout } = spawnSync(
      process.execPath,
      ["--import", join(dir, "stub.mjs"), fileURLToPath(new URL("../probe.mjs", import.meta.url))],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          GH_TOKEN: "x",
          GITHUB_REPOSITORY: "o/r",
          GITHUB_HEAD_REF: "b",
          GITHUB_WORKFLOW: "CI",
          GITHUB_RUN_ID: "99",
          LEDGER_OUT: "out.json",
          LEDGER_QUARANTINE_FILE: "flaky.json",
        },
      },
    );
    assert.match(stdout, /any=true/, stdout);
    return { stdout, written: readFileSync(join(dir, "out.json"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the probe itself lists runs once, walks, and writes the merged ledger", () => {
  const { stdout, written } = probe(
    { 2: gated(2), 1: ledger(1, [entry("unit", "t.test.ts")]) },
    { present: ["t.test.ts"] },
  );
  assert.equal(stdout.match(/GET .*actions\/runs\?/g).length, 1);
  assert.equal(stdout.match(/GET .*\/artifacts/g).length, 2);
  assert.deepEqual(JSON.parse(written), gated(2, [entry("unit", "t.test.ts")]));
});

// The replay command runs what the document names. A file it cannot run is a
// false red, and the walk would repeat that red for as long as it remembers.
for (const [what, options] of [
  ["deleted", { present: ["u.test.ts", "v.test.ts"] }],
  ["quarantined", { present: ["t.test.ts", "u.test.ts", "v.test.ts"], quarantine: ["t.test.ts"] }],
]) {
  test(`a ${what} file is not handed to the replay, nor a lane it leaves empty`, () => {
    const older = ledger(1, [entry("integration", "t.test.ts"), entry("unit", "u.test.ts", "t.test.ts", "v.test.ts")]);
    const { written } = probe({ 2: gated(2), 1: older }, options);
    assert.deepEqual(JSON.parse(written), gated(2, [entry("unit", "u.test.ts", "v.test.ts")]));
  });
}

test("with nothing filtered and no gate, the document is the newest ledger itself", () => {
  const newest = {
    ...ledger(2, [entry("unit", "t.test.ts"), entry("unit", "u.test.ts")], [{ job: "Static / Lint", step: "Lint", why: "x" }]),
    branch: "b",
    headSha: "abc",
  };
  const { written } = probe(
    { 2: newest, 1: ledger(1, [entry("unit", "v.test.ts")]) },
    { present: ["t.test.ts", "u.test.ts", "v.test.ts"] },
  );
  assert.equal(written, `${JSON.stringify(newest, null, 2)}\n`);
});
