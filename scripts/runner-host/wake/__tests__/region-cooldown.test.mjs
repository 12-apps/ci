import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { reclaimedAt } from "../budget.mjs";
import { HOT_RECLAIMS, hotSpots, regionOrder, spotAttempts } from "../scale.mjs";

// A region that is taking its spot hosts back goes last until it calms down
// (FUT-9414). On 2026-12-29 the scaler went back to the cheapest region two
// minutes after each reclaim, and AWS took the new hosts too: 71 lost jobs in
// five hours. Getting it wrong the other way is worse: a region dropped, or a
// launch stopped by a list that could not be read, leaves jobs with no host.

const MIN = 60_000;
const pools = (...names) => names.map((n) => ({ InstanceType: n.split("@")[0], SubnetId: n.split("@")[1] }));
const plan = (attempts) => attempts.map((a) => `${a.region}: ${a.overrides.map((p) => `${p.InstanceType}@${p.SubnetId}`).join(" ")}`);
const gmt = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
/** A host AWS took back `minutes` ago, as DescribeInstances lists it. */
const reclaimed = (minutes, from = Date.now(), type = "m7a.2xlarge") => ({
  InstanceId: `i-r${minutes}`, InstanceType: type, LaunchTime: new Date(from - (minutes + 8) * MIN), State: { Name: "terminated" },
  StateReason: { Code: "Server.SpotInstanceTermination" }, StateTransitionReason: `Service initiated (${gmt(from - minutes * MIN)} GMT)`,
});

/** Hosts of two types taken back `minutes` ago: a wave, which moves the region. */
const wave = (...minutes) => minutes.map((m, i) => reclaimed(m, Date.now(), i % 2 ? "m6i.2xlarge" : "m7a.2xlarge"));

// ── The order, pure ─────────────────────────────────────────────────────────
const REGIONS = ["paris", "stockholm", "ohio"];
const PRICES = new Map([["paris", 0.059], ["stockholm", 0.094], ["ohio", 0.159]]);
/** `reclaims`: per region, a count of a two-type wave, or `{ type: count }`. */
const spots = (reclaims) => hotSpots(new Map(Object.entries(reclaims).map(([r, n]) => [r, typeof n === "number"
  ? new Map([["m7a", Math.ceil(n / 2)], ["m6i", Math.floor(n / 2)]].filter(([, c]) => c)) : new Map(Object.entries(n))])));
const order = (reclaims, scores = new Map()) => regionOrder(REGIONS, scores, PRICES, spots(reclaims).regions);

test("a region with two reclaims goes last, and stays in the list; one reclaim changes nothing", () => {
  assert.equal(HOT_RECLAIMS, 2);
  assert.deepEqual(order({}), ["paris", "stockholm", "ohio"]);
  assert.deepEqual(order({ paris: 1 }), ["paris", "stockholm", "ohio"]);
  assert.deepEqual(order({ paris: 2 }), ["stockholm", "ohio", "paris"]);
});

test("two reclaims of one type move that type, not the region; two types move the region", () => {
  assert.deepEqual(order({ paris: { m6a: 2 } }), ["paris", "stockholm", "ohio"]);
  assert.deepEqual([...spots({ paris: { m6a: 2 } }).types.get("paris")], ["m6a"]);
  assert.deepEqual(order({ paris: { m6a: 1, m7i: 1 } }), ["stockholm", "ohio", "paris"]);
  assert.equal(spots({ paris: { m6a: 1, m7i: 1 } }).types.size, 0, "a moved region needs no moved type");
  assert.deepEqual(order({ paris: { m6a: 1 } }), ["paris", "stockholm", "ohio"]);
});

test("a hot type is tried after every other pool of every region, the region's other types stay first", () => {
  const offered = new Map([["paris", pools("m6a@p1", "m6i@p1")], ["stockholm", pools("m7a@s1")]]);
  const hot = new Map([["paris", new Set(["m6a"])]]);
  assert.deepEqual(plan(spotAttempts(["paris", "stockholm"], offered, new Map(), 2, hot)), ["paris: m6i@p1", "stockholm: m7a@s1", "paris: m6a@p1"]);
  // Its pools keep the cap: room first, then the type whole.
  assert.deepEqual(plan(spotAttempts(["paris", "stockholm"], offered, new Map([["m6a@p1", 2]]), 2, hot)), ["paris: m6i@p1", "stockholm: m7a@s1", "paris: m6a@p1"]);
  // Without a hot type nothing changes.
  assert.deepEqual(plan(spotAttempts(["paris", "stockholm"], offered, new Map(), 2)), ["paris: m6a@p1 m6i@p1", "stockholm: m7a@s1"]);
});

test("a hot region goes after a crowded one too: last means last", () => {
  assert.deepEqual(order({ paris: 2 }, new Map([["ohio", 1]])), ["stockholm", "ohio", "paris"]);
});

test("several hot regions keep the price order among them; with every region hot it is the whole order", () => {
  assert.deepEqual(order({ paris: 9, stockholm: 2 }), ["ohio", "paris", "stockholm"]);
  assert.deepEqual(order({ paris: 9, stockholm: 2, ohio: 3 }), ["paris", "stockholm", "ohio"]);
});

test("the time of a reclaim is read from the host; any other end has none", () => {
  const at = Date.parse("2026-12-29T12:25:16Z");
  assert.equal(reclaimedAt(reclaimed(0, at)), at);
  assert.ok(Number.isNaN(reclaimedAt({ ...reclaimed(0, at), StateReason: { Code: "Client.InstanceInitiatedShutdown" } })));
  assert.ok(Number.isNaN(reclaimedAt({ ...reclaimed(0, at), StateTransitionReason: "" })));
});

// ── The handler, with AWS and GitHub faked at the wire ──────────────────────
// index.mjs builds its clients at import, and the SDK exists only inside the
// Lambda, so `@aws-sdk/*` resolves to a stub that hands every command to
// `globalThis.aws`. Each scenario imports a fresh copy: a new invocation of
// the scaler, with nothing kept from the one before.
const SDK = `
  const command = (name) => class { constructor(input) { this.name = name; this.input = input; } };
  class Client { constructor(cfg) { this.region = cfg?.region ?? "home"; } send(c) { return globalThis.aws(this.region, c.name, c.input); } }
  export const EC2Client = Client, DynamoDBClient = Client, SSMClient = Client;
  ${["CreateFleet", "DescribeInstanceTypeOfferings", "DescribeInstances", "DescribeSubnets", "DescribeSpotPriceHistory",
    "GetSpotPlacementScores", "StartInstances", "DeleteItem", "PutItem", "Scan", "UpdateItem", "GetParameter", "PutParameter"]
    .map((n) => `export const ${n}Command = command("${n}");`).join("\n")}`;
registerHooks({
  resolve: (specifier, context, next) => (specifier.startsWith("@aws-sdk/")
    ? { url: `data:text/javascript,${encodeURIComponent(SDK)}`, shortCircuit: true } : next(specifier, context)),
});

const failure = (name) => Object.assign(new Error(name), { name });
let scenario = 0;

/**
 * One sweep of the real handler over a queue of `queued` jobs.
 * @param {{ ended?: Record<string, object[] | Error>, live?: number, queued?: number, spent?: number, full?: string[], scores?: Record<string, number> }} s
 *   `ended`: what AWS lists as reclaimed per region; `full`: regions with no spot room; `scores`: placement scores
 */
async function sweep({ ended = {}, live = 0, queued = 2, spent = 0, full = [], scores = {}, types = ["m7a.2xlarge"] }) {
  const launched = [];
  const requested = [];
  const asked = [];
  const logs = [];
  const answers = {
    GetParameter: (r, { Name }) => ({ Parameter: { Value: Name === "/spend" ? JSON.stringify({ day: today(), spent, live: {}, alerted: 80, at: Date.now() }) : "token" } }),
    PutParameter: () => ({}),
    // Nothing to reconcile this time: the queue is what the table holds.
    UpdateItem: () => { throw failure("ConditionalCheckFailedException"); },
    Scan: (r, { ExpressionAttributeValues: v }) => ({
      Items: v[":j"].S === "r#" ? [] : Array.from({ length: queued }, (_, i) => ({ id: { S: `${v[":j"].S}${i}` } })),
    }),
    DescribeSubnets: (r) => ({ Subnets: [{ AvailabilityZone: `${r}a`, SubnetId: `subnet-${r}` }] }),
    DescribeInstanceTypeOfferings: (r) => ({ InstanceTypeOfferings: types.map((InstanceType) => ({ InstanceType, Location: `${r}a` })) }),
    DescribeSpotPriceHistory: (r) => ({ SpotPriceHistory: types.map((InstanceType) => ({ InstanceType, AvailabilityZone: `${r}a`, SpotPrice: String(PRICES.get(r)) })) }),
    GetSpotPlacementScores: () => ({ SpotPlacementScores: Object.entries(scores).map(([Region, Score]) => ({ Region, Score })) }),
    DescribeInstances: (r, { Filters }) => {
      const filter = Object.fromEntries(Filters.map((f) => [f.Name, f.Values]));
      assert.deepEqual(filter["tag:ci-runner-fleet"], ["fp-ci"], "only this fleet's hosts are read");
      if (filter["state-reason-code"]) {
        assert.deepEqual(filter["state-reason-code"], ["Server.SpotInstanceTermination"]);
        if (ended[r] instanceof Error) throw ended[r];
        return { Reservations: [{ Instances: ended[r] ?? [] }] };
      }
      const up = r === "ohio" ? live : 0;
      return { Reservations: [{ Instances: Array.from({ length: up }, (_, i) => ({
        InstanceId: `i-${r}-${i}`, InstanceType: "m7a.2xlarge", InstanceLifecycle: "spot", SubnetId: `subnet-${r}`,
        Placement: { AvailabilityZone: `${r}a` }, LaunchTime: new Date(Date.now() - 60 * MIN), State: { Name: "running" }, Tags: [],
      })) }] };
    },
    CreateFleet: (r, input) => {
      asked.push(r);
      if (full.includes(r)) return { Errors: [{ ErrorCode: "InsufficientInstanceCapacity", ErrorMessage: "" }] };
      launched.push(r);
      const InstanceType = input.LaunchTemplateConfigs[0].Overrides[0].InstanceType;
      requested.push(`${input.LaunchTemplateConfigs[0].Overrides.map((o) => o.InstanceType).join("+")}@${r}`);
      return { Instances: [{ InstanceIds: [`i-new-${launched.length}`], LaunchTemplateAndOverrides: { Overrides: { InstanceType, SubnetId: `subnet-${r}` } } }] };
    },
  };
  globalThis.aws = async (region, name, input) => answers[name](region, input);
  Object.assign(process.env, {
    MODE: "scale", RUNNER_LABEL: "fp-ci", REPOSITORY: "acme/app", WEBHOOK_SECRET: "s", TOKEN_PARAMETER: "/token", SPEND_PARAMETER: "/spend",
    REGIONS: REGIONS.join(","), INSTANCE_TYPES: types.join(","), LAUNCH_TEMPLATE: "t", SLOTS_PER_HOST: "2", MAX_HOSTS: "4", DAILY_BUDGET: "80",
  });
  const real = { log: console.log, fetch: globalThis.fetch };
  console.log = (line) => logs.push(String(line));
  globalThis.fetch = async () => new Response(JSON.stringify({ runners: [] }));
  try {
    const { handler } = await import(`../index.mjs?scenario=${++scenario}`);
    const result = await handler({ sweep: true });
    return { launched, requested, asked, result, moved: logs.filter((l) => /reclaim/.test(l)) };
  } finally {
    console.log = real.log;
    globalThis.fetch = real.fetch;
  }
}
const today = () => new Date(Date.now() - 3 * 60 * MIN).toISOString().slice(0, 10);

test("no reclaim, or one: the launch goes to the cheapest region and nothing is said", async () => {
  for (const ended of [{}, { paris: [reclaimed(5)] }]) {
    const { launched, moved } = await sweep({ ended });
    assert.deepEqual(launched, ["paris"]);
    assert.deepEqual(moved, []);
  }
});

test("two reclaims in 60 minutes send the next launch elsewhere, and one line says why", async () => {
  const { launched, moved } = await sweep({ ended: { paris: wave(5, 59) }, scores: { paris: 8, stockholm: 9 } });
  assert.deepEqual(launched, ["stockholm"]);
  assert.deepEqual(moved, ["fleet: spot hosts reclaimed in the last 60 min: paris=2 (score 8); moved last: paris"]);
});

test("the 61st minute brings the region back, with the host still in AWS's list", async () => {
  const { launched, moved } = await sweep({ ended: { paris: wave(5, 61) } });
  assert.deepEqual(launched, ["paris"]);
  assert.deepEqual(moved, []);
});

test("a hot region is still used when no other has room", async () => {
  const { launched, asked } = await sweep({ ended: { paris: wave(1, 1) }, full: ["stockholm", "ohio"] });
  assert.deepEqual(asked, ["stockholm", "ohio", "paris"]);
  assert.deepEqual(launched, ["paris"]);
});

test("with every region hot the price order stands, and the line says so", async () => {
  const hot = wave(1, 2);
  const { launched, moved } = await sweep({ ended: { paris: hot, stockholm: hot, ohio: hot } });
  assert.deepEqual(launched, ["paris"]);
  assert.deepEqual(moved, ["fleet: spot hosts reclaimed in the last 60 min: paris=2 (no score) stockholm=2 (no score) ohio=2 (no score); every region is hot, the price order stands"]);
});

test("a list that cannot be read never stops a launch: that region keeps its place", async () => {
  const denied = failure("UnauthorizedOperation");
  const all = await sweep({ ended: { paris: denied, stockholm: denied, ohio: denied } });
  assert.deepEqual(all.launched, ["paris"]);
  assert.equal(all.moved.length, 3, "one line per region that could not be read");
  // One unreadable region does not hide another's reclaims.
  const one = await sweep({ ended: { paris: wave(1, 2), ohio: denied } });
  assert.deepEqual(one.launched, ["stockholm"]);
});

test("the host cap and the daily budget still bound what a moved region launches", async () => {
  const ended = { paris: wave(1, 2) };
  // Cap 4 with 3 up: one launch, whatever the queue. 100 queued jobs want 50.
  const capped = await sweep({ ended, live: 3, queued: 100 });
  assert.deepEqual(capped.launched, ["stockholm"]);
  assert.equal(capped.result.cap, 4);
  // Over the day's budget: DEGRADED_MAX_HOSTS (2), and 2 are up.
  const broke = await sweep({ ended, live: 2, queued: 100, spent: 81 });
  assert.deepEqual(broke.asked, []);
  assert.equal(broke.result.cap, 2);
});

test("two reclaims of one type send that type elsewhere and keep the region's other types, and one line says so", async () => {
  const types = ["m6a.2xlarge", "m6i.2xlarge"];
  const ended = { paris: [reclaimed(3, Date.now(), "m6a.2xlarge"), reclaimed(9, Date.now(), "m6a.2xlarge")] };
  const { requested, moved } = await sweep({ ended, types, queued: 2 });
  assert.deepEqual(requested, ["m6i.2xlarge@paris"]);
  assert.deepEqual(moved, ["fleet: one type reclaimed in the last 60 min, moved after every other pool: m6a.2xlarge@paris=2"]);
  // With nothing else anywhere, the moved type is still launched in its region.
  const only = await sweep({ ended, types: ["m6a.2xlarge"], full: ["stockholm", "ohio"] });
  assert.deepEqual(only.launched, ["paris"]);
});
