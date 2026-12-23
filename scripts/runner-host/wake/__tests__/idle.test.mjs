import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { makeGithub } from "../github.mjs";
import { makeIdlePublisher } from "../idle.mjs";
import { makeScaler } from "../scale.mjs";

// FUT-6459: a light or medium scaler writes the idle runners it saw to SSM
// (IDLE_PARAMETER), so a main host can share its slot 1 only while that pool
// has none idle, without a GitHub request of its own. These pin what is
// written, how rarely, and that the scaler pays no extra GitHub request for it.

const REPO = "acme/app";
const runnersPath = `/repos/${REPO}/actions/runners?per_page=100`;
const label = (name, type = "custom") => ({ name, type });
const RUNNERS = {
  runners: [
    { status: "online", busy: false, labels: [label("self-hosted", "read-only"), label("Linux", "read-only"), label("fp-ci-light")] },
    { status: "online", busy: false, labels: [label("self-hosted", "read-only"), label("fp-ci-light"), label("fp-ci"), label("fp-ci-medium")] },
    { status: "online", busy: true, labels: [label("fp-ci-light")] },
    { status: "offline", busy: false, labels: [label("fp-ci-light")] },
    { status: "online", busy: false, labels: [label("fp-ci")] },
  ],
};

function fakeFetch(body) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, etag: init.headers["If-None-Match"] });
    const headers = { "x-ratelimit-limit": "15000", "x-ratelimit-remaining": "14000", etag: '"v1"' };
    if (init.headers["If-None-Match"] === '"v1"') return new Response(null, { status: 304, headers });
    return new Response(JSON.stringify(body), { status: 200, headers });
  };
  return { calls, fetchFn };
}

test("idleSets counts the idle runners by their custom labels, from the one read idleRunners makes", async () => {
  const { calls, fetchFn } = fakeFetch(RUNNERS);
  const github = makeGithub({ repo: REPO, label: "fp-ci-light", token: () => "t", fetchFn });
  assert.deepEqual(await github.idleSets("fp-ci-light"), { count: 2, by: { "fp-ci-light": 1, "fp-ci,fp-ci-light,fp-ci-medium": 1 } });
  assert.equal(await github.idleRunners("fp-ci-light"), 2, "the same answer, from a 304");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].etag, '"v1"');
  assert.deepEqual(github.take(), { billed: 1, free: 1, remaining: 14000 });
});

test("the publisher writes when the value changes, or as a heartbeat, never the same value twice in a row", async () => {
  let clock = 1_800_000_000_000;
  const writes = [];
  const publish = makeIdlePublisher({ put: async (v) => { writes.push(JSON.parse(v)); }, now: () => clock, refreshSeconds: 120 });
  assert.equal(await publish({ count: 1, by: { "fp-ci-light": 1 } }), true);
  assert.deepEqual(writes, [{ idle: 1, by: { "fp-ci-light": 1 }, at: 1_800_000_000 }]);
  clock += 30_000;
  assert.equal(await publish({ count: 1, by: { "fp-ci-light": 1 } }), false, "unchanged and fresh: no write");
  clock += 30_000;
  assert.equal(await publish({ count: 0, by: {} }), true, "changed: written at once");
  assert.equal(writes.at(-1).at, 1_800_000_060);
  clock += 119_000;
  assert.equal(await publish({ count: 0, by: {} }), false);
  clock += 1_000;
  assert.equal(await publish({ count: 0, by: {} }), true, "120 s after the last write: the heartbeat");
  // The same counts in another key order are the same value.
  await publish({ count: 2, by: { b: 1, a: 1 } });
  const n = writes.length;
  assert.equal(await publish({ count: 2, by: { a: 1, b: 1 } }), false);
  assert.equal(writes.length, n);
});

test("a failed write is logged and tried again on the next evaluation; a value too long for SSM goes without `by`", async () => {
  const lines = [];
  let fail = true;
  const writes = [];
  const publish = makeIdlePublisher({
    put: async (v) => { if (fail) throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" }); writes.push(JSON.parse(v)); },
    now: () => 1_800_000_000_000, log: (l) => lines.push(l),
  });
  assert.equal(await publish({ count: 0, by: {} }), false);
  assert.match(lines[0], /idle: cannot write the idle runners \(ThrottlingException: Rate exceeded\)/);
  fail = false;
  assert.equal(await publish({ count: 0, by: {} }), true, "not remembered as written");
  const by = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`label-${i}-${"x".repeat(20)}`, 1]));
  await publish({ count: 200, by });
  assert.deepEqual(writes.at(-1), { idle: 200, at: 1_800_000_000 });
});

function scaler({ publishIdle, idleSets, reads }) {
  let clock = 1_800_000_000_000;
  let count = 0;
  const queue = {
    count: async () => count, add: async () => { count++; }, remove: async () => { count = Math.max(0, count - 1); },
    claimReconcile: async () => false, claimSettle: async () => true, dueRecoveries: async () => [],
  };
  const github = {
    queuedJobIds: async () => [], queuedJobs: async () => count,
    idleRunners: async () => { reads.idleRunners++; return 0; },
    idleSets: async (l) => { reads.idleSets++; return idleSets(l); },
    lostJobs: async () => 0, rerunFailed: async () => {},
  };
  const handler = makeScaler({
    secret: "s", label: "fp-ci-light", repo: REPO, slotsPerHost: 2, maxHosts: 10, now: () => clock, queue, github, publishIdle,
    ec2: { hosts: async () => [], launch: async (t) => t.map((_, i) => `i-${i}`), start: async (ids) => ids },
  });
  const deliver = async (action, id) => {
    const body = JSON.stringify({ action, repository: { full_name: REPO }, workflow_job: { id, labels: ["fp-ci-light"] } });
    const res = await handler({ headers: { "x-github-event": "workflow_job", "x-hub-signature-256": `sha256=${createHmac("sha256", "s").update(body).digest("hex")}` }, body });
    return JSON.parse(res.body);
  };
  return { handler, deliver, advance: (s) => { clock += s * 1000; } };
}

test("an evaluation publishes what its one runners read saw, and the empty-queue sweep reads the runners for it alone", async () => {
  const reads = { idleRunners: 0, idleSets: 0 };
  const seen = [];
  const s = scaler({ reads, publishIdle: async (v) => { seen.push(v); return true; }, idleSets: () => ({ count: 1, by: { "fp-ci-light": 1 } }) });
  const r = await s.deliver("queued", 1);
  assert.equal(r.idle, 1);
  assert.deepEqual(seen, [{ count: 1, by: { "fp-ci-light": 1 } }]);
  assert.deepEqual(reads, { idleRunners: 0, idleSets: 1 }, "idleSets replaces idleRunners: no extra request");
  await s.deliver("completed", 1);
  assert.deepEqual(await s.handler.sweep(), { swept: false, reason: "queue empty", idle: 1 });
  assert.equal(seen.length, 2);
  assert.equal(reads.idleSets, 2);
});

test("without IDLE_PARAMETER nothing changes: idleRunners as before and an empty sweep reads nothing", async () => {
  const reads = { idleRunners: 0, idleSets: 0 };
  const s = scaler({ reads, publishIdle: undefined, idleSets: () => ({ count: 9, by: {} }) });
  await s.deliver("queued", 1);
  await s.deliver("completed", 1);
  assert.deepEqual(await s.handler.sweep(), { swept: false, reason: "queue empty" });
  assert.deepEqual(reads, { idleRunners: 1, idleSets: 0 });
});

test("an empty-queue sweep whose runners read fails logs it and still returns", async () => {
  const reads = { idleRunners: 0, idleSets: 0 };
  const seen = [];
  const s = scaler({ reads, publishIdle: async (v) => { seen.push(v); return true; }, idleSets: () => { throw new Error("GitHub 403"); } });
  assert.deepEqual(await s.handler.sweep(), { swept: false, reason: "queue empty" });
  assert.equal(seen.length, 0);
});
