// Runs the action's entry script against a local fake of the GitHub API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slotOf } from "../lib/assign.mjs";

const script = new URL("../assign.mjs", import.meta.url).pathname;
const registry = {
  control: [0, 1],
  experiments: [{ name: "probe", start: "2026-11-27T15:00:00-03:00", allocation: [{ from: "2026-11-27T15:00:00-03:00", digits: [9] }] }],
};

function fakeApi(routes) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    const hit = routes[req.url.split("?")[0]];
    if (!hit) {
      res.statusCode = 404;
      return res.end("{}");
    }
    res.setHeader("content-type", "application/json");
    res.end(typeof hit === "string" ? hit : JSON.stringify(hit));
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

function run(vars) {
  const dir = mkdtempSync(join(tmpdir(), "bucket-"));
  const out = join(dir, "out");
  const childVars = {
    PATH: process.env.PATH,
    GITHUB_OUTPUT: out,
    GH_TOKEN: "t",
    REPO: "o/r",
    FILE: ".github/ci-experiments.json",
    DEFAULT_BRANCH: "main",
    EVENT: "pull_request",
    OFF: "",
    ...vars,
  };
  return new Promise((resolve) =>
    execFile("node", [script], { env: childVars }, (err, stdout) => {
      let written = "";
      try {
        written = readFileSync(out, "utf8");
      } catch {}
      resolve({ err, stdout, out: written });
    }),
  );
}

test("reads the registry from the default branch and the run's creation time", async () => {
  const api = await fakeApi({
    "/repos/o/r/actions/runs/1239": { created_at: "2026-11-28T12:00:00Z" },
    "/repos/o/r/contents/.github/ci-experiments.json": JSON.stringify(registry),
  });
  const r = await run({ GITHUB_API_URL: api.url, RUN_ID: "1239" });
  api.server.close();
  assert.equal(r.err, null);
  assert.match(r.out, /^experiment=probe$/m);
  assert.match(r.out, /^digit=9$/m);
  assert.match(r.stdout, /ci-experiment run=1239 digit=9 experiment=probe/);
  const contents = api.seen.find((s) => s.url.startsWith("/repos/o/r/contents/"));
  assert.match(contents.url, /\?ref=main$/);
  assert.equal(contents.auth, "Bearer t");
});

test("an unreadable registry leaves the run in control, warns, and exits 0", async () => {
  const api = await fakeApi({ "/repos/o/r/actions/runs/1239": { created_at: "2026-11-28T12:00:00Z" } });
  const r = await run({ GITHUB_API_URL: api.url, RUN_ID: "1239" });
  api.server.close();
  assert.equal(r.err, null);
  assert.match(r.out, /^experiment=$/m);
  assert.match(r.stdout, /::warning title=CI experiment bucket::HTTP 404/);
});

test("an API that is down leaves the run in control and exits 0", async () => {
  const r = await run({ GITHUB_API_URL: "http://127.0.0.1:9", RUN_ID: "1239" });
  assert.equal(r.err, null);
  assert.match(r.out, /^experiment=$/m);
});

test("a hung API costs the timeout, not the job's limit, and the run is control", async () => {
  const { createServer: make } = await import("node:http");
  const server = make(() => {}); // never answers
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const started = Date.now();
  const r = await run({ GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, RUN_ID: "1239", EXPERIMENT_BUCKET_TIMEOUT_MS: "300" });
  server.closeAllConnections?.();
  server.close();
  assert.equal(r.err, null);
  assert.match(r.out, /^experiment=$/m);
  assert.ok(Date.now() - started < 5000, "two bounded calls");
});

test("a registry that makes the assignment throw leaves the run in control and exits 0", async () => {
  const api = await fakeApi({
    "/repos/o/r/actions/runs/1239": { created_at: "2026-11-28T12:00:00Z" },
    "/repos/o/r/contents/.github/ci-experiments.json": JSON.stringify({ control: 7, experiments: [{ name: "a", start: "2026-11-01T00:00:00Z", allocation: [{ from: "2026-11-01T00:00:00Z", digits: [9] }] }] }),
  });
  const r = await run({ GITHUB_API_URL: api.url, RUN_ID: "1239" });
  api.server.close();
  assert.equal(r.err, null);
  assert.match(r.out, /^experiment=/m);
});

test("annotate: 'true' also publishes the line as a notice annotation; off by default", async () => {
  const routes = {
    "/repos/o/r/actions/runs/1239": { created_at: "2026-11-28T12:00:00Z" },
    "/repos/o/r/contents/.github/ci-experiments.json": JSON.stringify(registry),
  };
  const on = await fakeApi(routes);
  const a = await run({ GITHUB_API_URL: on.url, RUN_ID: "1239", ANNOTATE: "true" });
  on.server.close();
  assert.match(a.stdout, /^::notice title=ci-experiment::ci-experiment run=1239 digit=9 experiment=probe reason="assigned"$/m);
  const off = await fakeApi(routes);
  const b = await run({ GITHUB_API_URL: off.url, RUN_ID: "1239" });
  off.server.close();
  assert.doesNotMatch(b.stdout, /::notice/);
  assert.match(b.stdout, /ci-experiment run=1239 digit=9 experiment=probe/);
});

async function entry(reg, vars = {}) {
  const api = await fakeApi({
    "/repos/o/r/actions/runs/1239": { created_at: "2026-11-28T12:00:00Z" },
    "/repos/o/r/contents/.github/ci-experiments.json": JSON.stringify(reg),
  });
  const r = await run({ GITHUB_API_URL: api.url, RUN_ID: "1239", ...vars });
  api.server.close();
  assert.equal(r.err, null);
  return r;
}

test("without groups the log line is the old one, and the outputs only gain `experiments`", async () => {
  const r = await entry(registry);
  assert.equal(r.stdout, 'ci-experiment run=1239 digit=9 experiment=probe reason="assigned"\n');
  assert.equal(r.out, "experiment=probe\ndigit=9\nexperiments=,probe,\n");
});

test("a group's answer follows the old line, in the log and in the annotation", async () => {
  const live = { start: "2026-11-27T15:00:00-03:00" };
  const step = (slots) => [{ from: "2026-11-27T15:00:00-03:00", slots }];
  const lint = slotOf("1239", "lint", 2);
  const build = slotOf("1239", "build", 2);
  const grouped = {
    ...registry,
    groups: [{ name: "lint", slots: 2, control: [1 - lint] }, { name: "build", slots: 2, control: [build] }],
    experiments: [
      ...registry.experiments,
      { name: "fast-lint", group: "lint", ...live, allocation: step([lint]) },
      { name: "warm-build", group: "build", ...live, allocation: step([1 - build]) },
    ],
  };
  const line = 'ci-experiment run=1239 digit=9 experiment=probe reason="assigned" groups="lint:fast-lint build:control"';
  const r = await entry(grouped, { ANNOTATE: "true" });
  assert.equal(r.stdout, `${line}\n::notice title=ci-experiment::${line}\n`);
  assert.equal(r.out, "experiment=probe\ndigit=9\nexperiments=,probe,fast-lint,\n");
  assert.deepEqual(line.match(/ci-experiment run=\d+ digit=(\d) experiment=([a-z0-9-]+)/).slice(1), ["9", "probe"]);
});

test("on a control digit a crossed group's arm is in `experiments` and never in `experiment`", async () => {
  const live = { start: "2026-11-27T15:00:00-03:00" };
  const slot = slotOf("1239", "lint", 2);
  const group = { name: "lint", slots: 2, control: [1 - slot] };
  const experiments = [{ name: "fast-lint", group: "lint", ...live, allocation: [{ from: live.start, slots: [slot] }] }];
  const crossed = await entry({ control: [9], groups: [{ ...group, crossed: true }], experiments });
  assert.equal(crossed.stdout, 'ci-experiment run=1239 digit=9 experiment=control reason="control digit" groups="lint:fast-lint"\n');
  assert.equal(crossed.out, "experiment=\ndigit=9\nexperiments=,fast-lint,\n");
  const ordinary = await entry({ control: [9], groups: [group], experiments });
  assert.equal(ordinary.stdout, 'ci-experiment run=1239 digit=9 experiment=control reason="control digit"\n');
  assert.equal(ordinary.out, "experiment=\ndigit=9\nexperiments=\n");
});

test("garbage groups leave the digit experiment standing", async () => {
  for (const groups of [7, "x", {}, [null], [{ name: 'a"\nexperiment=evil', slots: 5, control: [0] }], [{ name: "a", slots: "5" }]]) {
    const r = await entry({ ...registry, groups });
    assert.equal(r.out, "experiment=probe\ndigit=9\nexperiments=,probe,\n");
    assert.match(r.stdout, /^ci-experiment run=1239 digit=9 experiment=probe reason="assigned; [^"\n]+"\n$/);
  }
});
