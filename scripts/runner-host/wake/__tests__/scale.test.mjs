import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { fleetRequest, makeScaler, PRIORITIZED, prioritized, regionOrder, spotAttempts } from "../scale.mjs";

// The fleet grows to the queue and never past the cap. Getting it wrong one
// way leaves PRs waiting for a slot; the other way bills idle machines.

const SECRET = "s3cret";
const NOW = 1_800_000_000_000;

function fleet({ queued, idle, hosts = [], startFails = false, lost = 0, issued = new Map() }) {
  const reruns = [];
  const launches = [];
  const tokens = [];
  const starts = [];
  const scaler = makeScaler({
    secret: SECRET, label: "fp-ci", repo: "acme/app", slotsPerHost: 3, maxHosts: 5, bootSeconds: 180, now: () => NOW,
    github: {
      queuedJobs: async () => queued, idleRunners: async () => idle,
      lostJobs: async () => lost, rerunFailed: async (id) => { reruns.push(id); },
    },
    ec2: {
      hosts: async () => hosts,
      // EC2's ClientToken: a token already used returns its host, not a new one.
      launch: async (batch) => {
        launches.push(batch.length);
        tokens.push(...batch);
        return batch.map((t) => (issued.has(t) ? issued.get(t) : issued.set(t, `i-${issued.size}`).get(t)));
      },
      start: async (ids) => {
        if (startFails) throw Object.assign(new Error("no spot capacity"), { name: "InsufficientInstanceCapacity" });
        starts.push(...ids);
        return ids;
      },
    },
  });
  const deliver = async ({ action = "queued", labels = ["fp-ci"], repo = "acme/app", sig } = {}) => {
    const body = JSON.stringify({ action, repository: { full_name: repo }, workflow_job: { labels } });
    const res = await scaler({
      headers: { "x-github-event": "workflow_job", "x-hub-signature-256": sig ?? `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}` },
      body,
    });
    return { status: res.statusCode, ...JSON.parse(res.body) };
  };
  const finish = async ({ conclusion = "failure", attempt = 1, repo = "acme/app", action = "completed" } = {}) => {
    const body = JSON.stringify({ action, repository: { full_name: repo }, workflow_run: { id: 77, conclusion, run_attempt: attempt } });
    const res = await scaler({
      headers: { "x-github-event": "workflow_run", "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}` },
      body,
    });
    return { status: res.statusCode, ...JSON.parse(res.body) };
  };
  return { deliver, finish, launches, tokens, starts, reruns, issued, scaler };
}

const up = (ageSeconds) => ({ id: "i-x", state: "running", launchedAt: NOW - ageSeconds * 1000 });

test("a queue with no free slot launches enough hosts for all of it, at once", async () => {
  const { deliver, launches } = fleet({ queued: 10, idle: 0 });
  const r = await deliver();
  assert.equal(r.launched, 4, "10 jobs / 3 slots = 4 hosts");
  assert.deepEqual(launches, [4]);
});

test("idle runners absorb the queue first", async () => {
  const { deliver, launches } = fleet({ queued: 3, idle: 3, hosts: [up(600)] });
  assert.equal((await deliver()).launched, 0);
  assert.deepEqual(launches, []);
});

test("hosts still booting count as capacity, so a burst of deliveries does not over-launch", async () => {
  const { deliver } = fleet({ queued: 6, idle: 0, hosts: [up(30), { id: "i-p", state: "pending", launchedAt: NOW }] });
  assert.equal((await deliver()).launched, 0, "2 booting hosts already bring 6 slots");
});

test("a host up past the boot window with no idle runner is busy, not incoming", async () => {
  const { deliver } = fleet({ queued: 3, idle: 0, hosts: [up(600)] });
  assert.equal((await deliver()).launched, 1);
});

test("the fleet never grows past the cap", async () => {
  const { deliver } = fleet({ queued: 100, idle: 0, hosts: [up(600), up(600)] });
  assert.equal((await deliver()).launched, 3, "cap 5, 2 running");
});

test("stopped and terminated hosts do not count", async () => {
  const { deliver } = fleet({ queued: 3, idle: 0, hosts: [{ id: "a", state: "stopped", launchedAt: NOW }, { id: "b", state: "terminated", launchedAt: NOW }] });
  assert.equal((await deliver()).launched, 1);
});

test("a completed job re-evaluates, so backlog left by the cap is picked up", async () => {
  const { deliver } = fleet({ queued: 4, idle: 0 });
  assert.equal((await deliver({ action: "completed" })).launched, 2);
});

test("unsigned, foreign or unrelated deliveries launch nothing", async () => {
  for (const opts of [{ sig: "sha256=00" }, { repo: "evil/fork" }, { labels: ["ubuntu-latest"] }, { action: "in_progress" }]) {
    const { deliver, launches } = fleet({ queued: 50, idle: 0 });
    await deliver(opts);
    assert.deepEqual(launches, [], JSON.stringify(opts));
  }
});

test("two evaluations that reach the same answer at once launch it once", async () => {
  const issued = new Map();
  const a = fleet({ queued: 6, idle: 0, issued });
  const b = fleet({ queued: 6, idle: 0, issued });
  await Promise.all([a.deliver(), b.deliver()]);
  assert.equal(issued.size, 2, "6 jobs / 3 slots = 2 hosts, launched once");
  assert.deepEqual(a.tokens.map((t) => t.replace(/-\d+-/, "-W-")), ["fleet-fp-ci-W-1", "fleet-fp-ci-W-2"]);
});

test("overlapping evaluations that see different queues launch the larger answer, not the sum", async () => {
  // Future-pay #1978's re-run: 16 and 17 queued jobs, seen a moment apart,
  // launched 8 + 9 hosts under per-answer tokens.
  const issued = new Map();
  // Here: 10 and 13 queued at 3 slots a host want 4 and 5 hosts.
  const a = fleet({ queued: 10, idle: 0, issued });
  const b = fleet({ queued: 13, idle: 0, issued });
  await Promise.all([a.deliver(), b.deliver()]);
  assert.equal(issued.size, 5, "max(4, 5) hosts, not 4 + 5");
});

test("the next position after hosts already running gets a new token", async () => {
  const issued = new Map();
  await fleet({ queued: 3, idle: 0, issued }).deliver();
  await fleet({ queued: 3, idle: 0, hosts: [up(600)], issued }).deliver();
  assert.equal(issued.size, 2, "position 1, then position 2 once the first host is live and busy");
});

const parked = (id, state = "stopped") => ({ id, state, launchedAt: NOW - 86_400_000, pool: true });

test("stopped pool hosts are started before anything is launched", async () => {
  const { deliver, launches, starts } = fleet({ queued: 4, idle: 0, hosts: [parked("p1"), parked("p2"), parked("p3")] });
  const r = await deliver();
  assert.deepEqual(starts, ["p1", "p2"], "4 jobs need 2 hosts; the pool has them");
  assert.deepEqual(launches, []);
  assert.equal(r.started, 2);
});

test("a queue bigger than the pool starts all of it and launches the rest", async () => {
  const { deliver, launches, starts } = fleet({ queued: 12, idle: 0, hosts: [parked("p1"), parked("p2")] });
  await deliver();
  assert.deepEqual(starts, ["p1", "p2"]);
  assert.deepEqual(launches, [2]);
});

test("a pool host that cannot start is launched instead, so the queue still gets its slots", async () => {
  const { deliver, launches } = fleet({ queued: 6, idle: 0, hosts: [parked("p1"), parked("p2")], startFails: true });
  const r = await deliver();
  assert.deepEqual(launches, [2]);
  assert.equal(r.started, 0);
});

test("a pool host still stopping is not started, and a running one is capacity like any other", async () => {
  const { deliver, launches, starts } = fleet({ queued: 3, idle: 0, hosts: [parked("p1", "stopping"), { ...parked("p2", "running"), launchedAt: NOW - 30_000 }] });
  assert.equal((await deliver()).launched, 0, "p2 is booting and brings 3 slots");
  assert.deepEqual(starts, []);
  assert.deepEqual(launches, []);
});

test("a queued delivery counts itself even before the jobs API lists it", async () => {
  const { deliver, launches } = fleet({ queued: 0, idle: 0, hosts: [up(600)] });
  assert.equal((await deliver()).launched, 1, "GitHub delivered the job; it is waiting somewhere");
  assert.deepEqual(launches, [1]);
});

test("a completed delivery adds no demand of its own", async () => {
  const { deliver, launches } = fleet({ queued: 0, idle: 0, hosts: [up(600)] });
  assert.equal((await deliver({ action: "completed" })).launched, 0);
  assert.deepEqual(launches, []);
});

test("a failed run that lost a job to a reclaimed host re-runs its failed jobs", async () => {
  const { finish, reruns } = fleet({ queued: 0, idle: 0, lost: 2 });
  const r = await finish();
  assert.equal(r.status, 200);
  assert.deepEqual(reruns, [77]);
});

test("a run that failed on its own merits is not re-run", async () => {
  const { finish, reruns } = fleet({ queued: 0, idle: 0, lost: 0 });
  await finish();
  assert.deepEqual(reruns, []);
});

test("re-runs stop at the attempt cap, successes and foreign runs are ignored", async () => {
  for (const opts of [{ attempt: 3 }, { conclusion: "success" }, { conclusion: "cancelled" }, { repo: "evil/fork" }, { action: "requested" }]) {
    const { finish, reruns } = fleet({ queued: 0, idle: 0, lost: 5 });
    await finish(opts);
    assert.deepEqual(reruns, [], JSON.stringify(opts));
  }
});

const pools = (...names) => names.map((n) => ({ InstanceType: n.split("@")[0], SubnetId: n.split("@")[1] }));
const plan = (attempts) => attempts.map((a) => `${a.region}: ${a.overrides.map((p) => `${p.InstanceType}@${p.SubnetId}`).join(" ")}`);

test("a pool at the cap is skipped, so a burst spreads across pools", () => {
  const offered = new Map([["ohio", pools("m7a@a", "m7a@b", "r7a@a")]]);
  const inPool = new Map([["m7a@a", 2], ["m7a@b", 1]]);
  assert.deepEqual(plan(spotAttempts(["ohio"], offered, inPool, 2)), ["ohio: m7a@b r7a@a", "ohio: m7a@a m7a@b r7a@a"]);
});

test("a cheaper region whose pools are all at the cap is still tried before a dearer one (FUT-6459)", () => {
  const offered = new Map([["ohio", pools("m7a@a")], ["virginia", pools("m7a@x", "r7a@y")]]);
  assert.deepEqual(plan(spotAttempts(["ohio", "virginia"], offered, new Map([["m7a@a", 2]]), 2)), ["ohio: m7a@a", "virginia: m7a@x r7a@y"]);
});

test("when every pool of every region is at the cap, all of them stay open: a waiting job costs more", () => {
  const offered = new Map([["ohio", pools("m7a@a", "r7a@a")], ["virginia", pools("m7a@x")], ["nowhere", []]]);
  const inPool = new Map([["m7a@a", 2], ["r7a@a", 5], ["m7a@x", 2]]);
  assert.deepEqual(plan(spotAttempts(["ohio", "virginia", "nowhere"], offered, inPool, 2)), ["ohio: m7a@a r7a@a", "virginia: m7a@x"]);
});

test("regions go cheapest first by live spot price; only a crowded score (1-3) demotes one (FUT-6459)", () => {
  const regions = ["eu-north-1", "us-east-1", "eu-west-3"];
  const prices = new Map([["eu-north-1", 0.094], ["us-east-1", 0.179], ["eu-west-3", 0.059]]);
  assert.deepEqual(regionOrder(regions, new Map(), prices), ["eu-west-3", "eu-north-1", "us-east-1"]);
  // A middling score does not send the fleet to a dearer region.
  assert.deepEqual(regionOrder(regions, new Map([["eu-west-3", 5], ["us-east-1", 9]]), prices), ["eu-west-3", "eu-north-1", "us-east-1"]);
  // A crowded Paris drops behind both.
  assert.deepEqual(regionOrder(regions, new Map([["eu-west-3", 3]]), prices), ["eu-north-1", "us-east-1", "eu-west-3"]);
  // A region whose price could not be read goes after every priced one.
  assert.deepEqual(regionOrder(regions, new Map(), new Map([["us-east-1", 0.179]])), ["us-east-1", "eu-north-1", "eu-west-3"]);
});

test("without scores the configured order decides", () => {
  assert.deepEqual(regionOrder(["b", "a"], new Map()), ["b", "a"]);
  assert.deepEqual(regionOrder(["b", "a"], new Map([["a", 2]])), ["b", "a"]);
});

// ── AMD first, every pool kept (FUT-4427) ───────────────────────────────────
// The live fleet's types, in INSTANCE_TYPES order, and the pools one region
// offers: each type in two zones.
const LIVE_TYPES = ["m7a.2xlarge", "m6a.2xlarge", "m7i.2xlarge", "m6i.2xlarge", "r7a.2xlarge", "r7i.2xlarge"];
const AMD_FIRST = ["r7a.2xlarge", "m7a.2xlarge", "m6a.2xlarge"];
const REGION_POOLS = LIVE_TYPES.flatMap((t) => ["subnet-a", "subnet-b"].map((s) => ({ InstanceType: t, SubnetId: s })));

// The request index.mjs sent before TYPE_PRIORITY existed, written out by hand
// from that code (5e71df6): the golden every unprioritized request must equal.
const before = (market, strategy, overrides) => ({
  Type: "instant",
  ClientToken: "fleet-fp-ci-60000000-7",
  TargetCapacitySpecification: { TotalTargetCapacity: 1, DefaultTargetCapacityType: market },
  ...(market === "spot"
    ? { SpotOptions: { AllocationStrategy: strategy, InstanceInterruptionBehavior: "terminate" } }
    : { OnDemandOptions: { AllocationStrategy: "lowest-price" } }),
  LaunchTemplateConfigs: [{
    LaunchTemplateSpecification: { LaunchTemplateName: "ci-runner-fleet-fp-ci", Version: "$Default" },
    Overrides: overrides,
  }],
});
const request = (market, strategy, priority) => fleetRequest({
  clientToken: "fleet-fp-ci-60000000-7", market, overrides: REGION_POOLS, template: "ci-runner-fleet-fp-ci", strategy, priority, types: LIVE_TYPES,
});

test("without the prioritized strategy, or without TYPE_PRIORITY, the request is byte for byte what it was", () => {
  for (const strategy of ["capacity-optimized", "price-capacity-optimized", "lowest-price", PRIORITIZED]) {
    for (const priority of [[], AMD_FIRST]) {
      if (strategy === PRIORITIZED && priority.length) continue;
      const sent = request("spot", strategy, priority);
      assert.equal(JSON.stringify(sent), JSON.stringify(before("spot", strategy, REGION_POOLS)), `${strategy} [${priority}]`);
      assert.ok(!JSON.stringify(sent).includes("Priority"), `${strategy}: no Priority is sent`);
    }
  }
  // The same array, not a copy: nothing downstream can tell the difference.
  assert.equal(prioritized(REGION_POOLS, "capacity-optimized", AMD_FIRST, LIVE_TYPES), REGION_POOLS);
});

test("an on-demand request is untouched, whatever the spot strategy and priority", () => {
  for (const strategy of ["capacity-optimized", PRIORITIZED]) {
    assert.equal(JSON.stringify(request("on-demand", strategy, AMD_FIRST)), JSON.stringify(before("on-demand", strategy, REGION_POOLS)));
  }
});

test("prioritized: the listed types first, every other pool kept after them in INSTANCE_TYPES order", () => {
  const sent = request("spot", PRIORITIZED, AMD_FIRST);
  assert.equal(sent.SpotOptions.AllocationStrategy, PRIORITIZED);
  const overrides = sent.LaunchTemplateConfigs[0].Overrides;
  // Counterexample guard: an "AMD only" implementation drops the Intel pools
  // and leaves eu-north-1 with 9 spot pools instead of 15. Every pool stays.
  assert.equal(overrides.length, REGION_POOLS.length);
  assert.deepEqual(overrides.map(({ InstanceType, SubnetId }) => ({ InstanceType, SubnetId })), REGION_POOLS);
  const priorityOf = Object.fromEntries(overrides.map((o) => [o.InstanceType, o.Priority]));
  // 0 is the highest priority (EC2 Fleet: lower number, higher priority).
  assert.deepEqual(priorityOf, {
    "r7a.2xlarge": 0, "m7a.2xlarge": 1, "m6a.2xlarge": 2, "m7i.2xlarge": 3, "m6i.2xlarge": 4, "r7i.2xlarge": 5,
  });
  // Both zones of a type share its priority.
  for (const t of LIVE_TYPES) assert.equal(new Set(overrides.filter((o) => o.InstanceType === t).map((o) => o.Priority)).size, 1, t);
  // Every Intel pool ranks below every AMD pool.
  const worstAmd = Math.max(...overrides.filter((o) => /a\./.test(o.InstanceType)).map((o) => o.Priority));
  const bestIntel = Math.min(...overrides.filter((o) => /i\./.test(o.InstanceType)).map((o) => o.Priority));
  assert.ok(worstAmd < bestIntel, `AMD ${worstAmd} before Intel ${bestIntel}`);
  // The pools passed in are not mutated: a later on-demand request reuses them.
  assert.ok(REGION_POOLS.every((o) => !("Priority" in o)));
});

test("a type offered but in neither list ranks last; a listed type no region offers is harmless", () => {
  const offered = [{ InstanceType: "c7a.2xlarge", SubnetId: "s" }, { InstanceType: "m7i.2xlarge", SubnetId: "s" }];
  assert.deepEqual(prioritized(offered, PRIORITIZED, ["m9z.2xlarge", "m7a.2xlarge"], LIVE_TYPES).map((o) => `${o.InstanceType}=${o.Priority}`),
    ["c7a.2xlarge=7", "m7i.2xlarge=3"]);
});

test("index.mjs builds every launch with fleetRequest, from SPOT_STRATEGY and TYPE_PRIORITY", async () => {
  const { readFileSync } = await import("node:fs");
  const index = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  assert.match(index, /const typePriority = list\(env\.TYPE_PRIORITY\);/);
  assert.match(index, /new CreateFleetCommand\(fleetRequest\(\{\n\s+clientToken, market, overrides: allowed, template: env\.LAUNCH_TEMPLATE, strategy: spotStrategy, priority: typePriority, types,\n/);
  assert.equal(index.match(/new CreateFleetCommand\(/g).length, 1, "one request builder, so no launch skips it");
});
