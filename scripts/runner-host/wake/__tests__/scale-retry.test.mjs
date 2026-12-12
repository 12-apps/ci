import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { makeQueue } from "../queue.mjs";
import { DAILY_BACKOFF_MINUTES, DAILY_MAX_ATTEMPTS, isDailyRun, MAX_ATTEMPTS, makeScaler, RECOVERY_TRIES, retryPolicy } from "../scale.mjs";

// A run that lost a host is re-run. The daily run gets more attempts, each
// re-run after the first waits longer, and a wait or a GitHub error is kept
// in the queue table for the sweep (FUT-6806: on 2026-12-11 one 502 on the
// lost-jobs read cost the daily run its third attempt, and it stayed red).

const SECRET = "s";
const MIN = 60_000;

// Just enough of DynamoDB: items by id, a delete that returns what it removed.
function fakeDynamo() {
  const items = new Map();
  const cmd = (type) => class { constructor(input) { this.type = type; this.input = input; } };
  const commands = { PutItemCommand: cmd("put"), DeleteItemCommand: cmd("delete"), ScanCommand: cmd("scan"), UpdateItemCommand: cmd("update") };
  const client = {
    async send({ type, input }) {
      if (type === "put") items.set(input.Item.id.S, input.Item);
      if (type === "delete") {
        const old = items.get(input.Key.id.S);
        items.delete(input.Key.id.S);
        return input.ReturnValues === "ALL_OLD" && old ? { Attributes: old } : {};
      }
      if (type === "scan") return { Items: [...items.values()].filter((i) => i.id.S.startsWith(input.ExpressionAttributeValues[":j"].S)) };
      if (type === "update") {
        const v = input.ExpressionAttributeValues;
        const cur = items.get(input.Key.id.S);
        if (!cur || Number(cur.at.N) > Number(v[":now"].N)) throw Object.assign(new Error("condition"), { name: "ConditionalCheckFailedException" });
        items.set(input.Key.id.S, { ...cur, at: v[":lease"], tries: { N: String(Number(cur.tries?.N ?? 0) + 1) } });
      }
      return {};
    },
  };
  return { client, commands, items };
}

function setup({ table = true, failingLaunch = false } = {}) {
  let clock = 1_800_000_000_000;
  const db = fakeDynamo();
  const queue = table ? makeQueue({ ...db, table: "q", now: () => clock }) : undefined;
  const gh = {
    lost: 1, reruns: [], runs: new Map(), lostFails: 0, rerunFails: 0, rerunStatus: 502,
    async lostJobs() {
      if (this.lostFails > 0) { this.lostFails--; throw new Error("GitHub 502 on GET /attempts/2/jobs: Server Error"); }
      return this.lost;
    },
    async rerunFailed(id) {
      if (this.rerunFails > 0) { this.rerunFails--; throw Object.assign(new Error(`GitHub ${this.rerunStatus} on POST /rerun-failed-jobs`), { status: this.rerunStatus }); }
      this.reruns.push(id);
      const r = this.runs.get(id);
      if (r) r.run_attempt++;
    },
    async run(id) { return this.runs.get(id); },
  };
  const handler = makeScaler({
    secret: SECRET, label: "fp-ci", repo: "acme/app", slotsPerHost: 2, maxHosts: 10, now: () => clock, queue,
    github: {
      queuedJobIds: async () => (failingLaunch ? [1] : []), queuedJobs: async () => (failingLaunch ? 1 : 0), idleRunners: async () => 0,
      lostJobs: (...a) => gh.lostJobs(...a), rerunFailed: (id) => gh.rerunFailed(id), run: (id) => gh.run(id),
    },
    ec2: { hosts: async () => [], launch: async () => { if (failingLaunch) throw new Error("launch failed"); return []; }, start: async (ids) => ids },
  });
  // A run finished as a failure on `attempt`; GitHub now reports it so too.
  const finish = async ({ id = 77, attempt = 1, event = "workflow_dispatch", branch = "main", conclusion = "failure" } = {}) => {
    gh.runs.set(id, { id, status: "completed", conclusion, run_attempt: attempt });
    const body = JSON.stringify({
      action: "completed", repository: { full_name: "acme/app", default_branch: "main" },
      workflow_run: { id, conclusion, run_attempt: attempt, event, head_branch: branch },
    });
    const res = await handler({ headers: { "x-github-event": "workflow_run", "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}` }, body });
    return { status: res.statusCode, ...JSON.parse(res.body) };
  };
  return { gh, finish, sweep: () => handler.sweep(), advance: (ms) => { clock += ms; }, db, queue };
}

test("the daily run is a scheduled or dispatched run on the default branch", () => {
  assert.equal(isDailyRun({ event: "workflow_dispatch", head_branch: "main" }, "main"), true);
  assert.equal(isDailyRun({ event: "schedule", head_branch: "main" }, "main"), true);
  assert.equal(isDailyRun({ event: "pull_request", head_branch: "main" }, "main"), false);
  assert.equal(isDailyRun({ event: "workflow_dispatch", head_branch: "fix/x" }, "main"), false);
  assert.equal(isDailyRun({ event: "push", head_branch: "main" }, "main"), false);
});

test("the daily run gets five re-runs, waiting 0, 5, 10, 20 and 40 minutes", () => {
  assert.equal(DAILY_MAX_ATTEMPTS, 6);
  assert.deepEqual(DAILY_BACKOFF_MINUTES, [0, 5, 10, 20, 40]);
  const waits = [1, 2, 3, 4, 5].map((a) => retryPolicy({ event: "schedule", head_branch: "main", run_attempt: a }, "main").waitMs / MIN);
  assert.deepEqual(waits, [0, 5, 10, 20, 40]);
  assert.deepEqual(retryPolicy({ event: "pull_request", head_branch: "x", run_attempt: 2 }, "main"), { max: MAX_ATTEMPTS, waitMs: 0 });
});

test("a pull request run keeps three attempts and no wait", async () => {
  const s = setup();
  assert.equal((await s.finish({ attempt: 1, event: "pull_request", branch: "fix/x" })).message, "re-run");
  assert.equal((await s.finish({ attempt: 2, event: "pull_request", branch: "fix/x" })).message, "re-run");
  assert.equal((await s.finish({ attempt: 3, event: "pull_request", branch: "fix/x" })).message, "attempt 3; not re-running");
  assert.deepEqual(s.gh.reruns, [77, 77]);
});

test("a dispatched run on another branch is not the daily run", async () => {
  const s = setup();
  assert.equal((await s.finish({ attempt: 3, branch: "fix/x" })).message, "attempt 3; not re-running");
});

test("the daily run's first re-run is immediate; the second waits five minutes for the sweep", async () => {
  const s = setup();
  assert.equal((await s.finish({ attempt: 1 })).message, "re-run");
  assert.deepEqual(s.gh.reruns, [77]);
  assert.equal((await s.finish({ attempt: 2 })).message, "deferred");
  assert.deepEqual(s.gh.reruns, [77], "not re-run before the wait");
  s.advance(4 * MIN);
  await s.sweep();
  assert.deepEqual(s.gh.reruns, [77], "four minutes is not five");
  s.advance(1 * MIN);
  const swept = await s.sweep();
  assert.deepEqual(s.gh.reruns, [77, 77]);
  assert.equal(swept.recovered[0].message, "re-run");
  await s.sweep();
  assert.deepEqual(s.gh.reruns, [77, 77], "a re-run is made once");
});

test("every daily re-run up to the sixth attempt is made, each after its wait", async () => {
  const s = setup();
  await s.finish({ attempt: 1 });
  for (const [attempt, wait] of [[2, 5], [3, 10], [4, 20], [5, 40]]) {
    await s.finish({ attempt });
    s.advance(wait * MIN - 1);
    await s.sweep();
    assert.equal(s.gh.reruns.length, attempt - 1, `attempt ${attempt} not re-run before ${wait} min`);
    s.advance(1);
    await s.sweep();
    assert.equal(s.gh.reruns.length, attempt, `attempt ${attempt} re-run after ${wait} min`);
  }
  assert.equal((await s.finish({ attempt: 6 })).message, "attempt 6; not re-running");
  assert.equal(s.gh.reruns.length, 5);
});

test("2026-12-11: a 502 on the lost-jobs read is kept and re-tried, not dropped", async () => {
  const s = setup();
  s.gh.lostFails = 1;
  assert.equal((await s.finish({ attempt: 2 })).message, "deferred");
  s.advance(5 * MIN);
  await s.sweep();
  assert.deepEqual(s.gh.reruns, [77]);
});

test("a failed re-run of a pull request run goes to the sweep", async () => {
  const s = setup();
  s.gh.rerunFails = 1;
  assert.equal((await s.finish({ attempt: 1, event: "pull_request", branch: "fix/x" })).message, "deferred");
  await s.sweep();
  assert.deepEqual(s.gh.reruns, [77]);
});

test("a re-run the sweep cannot make is put back for the next sweep", async () => {
  const s = setup();
  await s.finish({ attempt: 2 });
  s.advance(5 * MIN);
  s.gh.rerunFails = 1;
  const first = await s.sweep();
  assert.match(first.recovered[0].failed, /502/);
  assert.deepEqual(s.gh.reruns, []);
  await s.sweep();
  assert.deepEqual(s.gh.reruns, [], "leased until the next sweep");
  s.advance(5 * MIN);
  await s.sweep();
  assert.deepEqual(s.gh.reruns, [77]);
  assert.equal(s.db.items.size, 0, "taken off once re-run");
});

test("a deferred re-run that keeps failing is given up after RECOVERY_TRIES sweeps", async () => {
  const s = setup();
  await s.finish({ attempt: 2 });
  s.gh.rerunFails = 1000;
  for (let i = 0; i < RECOVERY_TRIES + 3; i++) { s.advance(5 * MIN); await s.sweep(); }
  assert.equal(s.db.items.size, 0);
  assert.deepEqual(s.gh.reruns, []);
});

test("an error GitHub will repeat (404) is given up at once; a rate limit (403) is not", async () => {
  const s = setup();
  await s.finish({ attempt: 2 });
  s.gh.rerunFails = 1; s.gh.rerunStatus = 404;
  s.advance(5 * MIN);
  assert.match((await s.sweep()).recovered[0].gaveUp, /404/);
  assert.equal(s.db.items.size, 0);

  const t = setup();
  await t.finish({ attempt: 2 });
  t.gh.rerunFails = 1; t.gh.rerunStatus = 403;
  t.advance(5 * MIN);
  assert.match((await t.sweep()).recovered[0].failed, /403/);
  t.advance(5 * MIN);
  await t.sweep();
  assert.deepEqual(t.gh.reruns, [77]);
});

test("an invocation that dies holding the lease leaves the re-run for a later sweep", async () => {
  const s = setup();
  await s.finish({ attempt: 2 });
  s.advance(5 * MIN);
  assert.equal(await s.queue.claimRecovery(77, 2, 270), true, "a sweep leases it, then dies");
  await s.sweep();
  assert.deepEqual(s.gh.reruns, [], "still leased");
  s.advance(5 * MIN);
  await s.sweep();
  assert.deepEqual(s.gh.reruns, [77]);
});

test("an expired item is not re-run, even before DynamoDB deletes it", async () => {
  const s = setup();
  await s.finish({ attempt: 2 });
  s.advance(7 * 3600 * 1000);
  assert.equal((await s.sweep()).recovered, undefined);
  assert.deepEqual(s.gh.reruns, []);
});

test("a newer attempt's deferral is never overwritten by an older one", async () => {
  const s = setup();
  await s.finish({ attempt: 2 });
  s.gh.runs.get(77).run_attempt = 3; // re-run by hand, and attempt 3 lost a host too
  await s.finish({ attempt: 3 });
  assert.equal(s.db.items.size, 2);
  s.advance(10 * MIN);
  await s.sweep();
  assert.deepEqual(s.gh.reruns, [77], "attempt 2 skipped, attempt 3 re-run");
  assert.equal(s.db.items.size, 0);
});

test("a run already on a newer attempt, or that lost nothing, is not re-run by the sweep", async () => {
  const s = setup();
  await s.finish({ attempt: 2 });
  s.gh.runs.get(77).run_attempt = 3; // someone re-ran it by hand
  s.advance(5 * MIN);
  assert.match((await s.sweep()).recovered[0].skipped, /attempt 3/);
  assert.deepEqual(s.gh.reruns, []);

  s.gh.lost = 0;
  assert.equal((await s.finish({ id: 78, attempt: 2 })).message, "no job lost to a reclaimed host");
  s.advance(5 * MIN);
  assert.equal((await s.sweep()).recovered, undefined);
});

test("two sweeps at once re-run a deferred run once", async () => {
  const s = setup();
  await s.finish({ attempt: 2 });
  s.advance(5 * MIN);
  await Promise.all([s.sweep(), s.sweep()]);
  assert.deepEqual(s.gh.reruns, [77]);
});

test("without the queue table the daily run is re-run at once, as before", async () => {
  const s = setup({ table: false });
  assert.equal((await s.finish({ attempt: 2 })).message, "re-run");
  assert.equal((await s.finish({ attempt: 5 })).message, "re-run");
  assert.deepEqual(s.gh.reruns, [77, 77]);
});

test("a sweep whose evaluation fails still makes the due re-runs, then reports the failure", async () => {
  const s = setup({ failingLaunch: true });
  await s.finish({ attempt: 2 });
  await s.queue.add(1); // a job waits, so the sweep evaluates and launches
  s.advance(5 * MIN);
  await assert.rejects(s.sweep(), /launch failed/);
  assert.deepEqual(s.gh.reruns, [77]);
});
