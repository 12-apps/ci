// Lambda entry point. MODE=scale (default) sizes a fleet of throwaway hosts
// to the queue (scale.mjs); MODE=wake starts one stoppable host (wake.mjs).
// deploy.sh sets the environment:
//   WEBHOOK_SECRET, RUNNER_LABEL, REPOSITORY          both modes
//   WEBHOOK_SECRET_PARAMETER (scale, instead of WEBHOOK_SECRET): an SSM SecureString holding it
//   INSTANCE_ID                                       wake
//   LAUNCH_TEMPLATE, REGIONS, INSTANCE_TYPES, TOKEN_PARAMETER, SLOTS_PER_HOST, MAX_HOSTS   scale
//   GITHUB_APP_ID, GITHUB_APP_KEY_PARAMETER (scale, optional): read GitHub as that App (app-token.mjs)
//   SETTLE_SECONDS (0: launch at once; see scale.mjs, settling)                       scale
//   DAILY_BUDGET, DEGRADED_MAX_HOSTS, BUDGET_UTC_OFFSET, SPEND_PARAMETER, ALERT_PARAMETER   scale (budget.mjs)
//   SPOT_STRATEGY, TYPE_PRIORITY (with capacity-optimized-prioritized only; scale.mjs, prioritized)   scale
//   IDLE_PARAMETER (scale, optional): an SSM String this pool's idle runners are written to (idle.mjs, FUT-6459)
import {
  CreateFleetCommand, DescribeInstanceTypeOfferingsCommand, DescribeInstancesCommand, DescribeSubnetsCommand,
  DescribeSpotPriceHistoryCommand, EC2Client, GetSpotPlacementScoresCommand, StartInstancesCommand,
} from "@aws-sdk/client-ec2";
import { DeleteItemCommand, DynamoDBClient, PutItemCommand, ScanCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { makeAppToken } from "./app-token.mjs";
import { accrue, hostCap, RECLAIMED, reclaimedAt, reclaimLine } from "./budget.mjs";
import { makeGithub } from "./github.mjs";
import { makeIdlePublisher } from "./idle.mjs";
import { makeQueue } from "./queue.mjs";
import { fleetRequest, HOT_MINUTES, hotSpots, makeScaler, regionOrder, spotAttempts } from "./scale.mjs";
import { makeHandler } from "./wake.mjs";

const env = process.env;
const ec2 = new EC2Client({});
const FLEET_TAG = "ci-runner-fleet";
const POOL_TAG = "ci-runner-pool";

const ssm = new SSMClient({});
const parameter = async (name) => (await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }))).Parameter.Value.trim();

// The personal token at TOKEN_PARAMETER, read once per container. With
// GITHUB_APP_ID it only creates the webhook (ensureWebhook, once a deploy).
let pat;
async function patToken() {
  pat ??= await parameter(env.TOKEN_PARAMETER);
  return pat;
}

// With GITHUB_APP_ID, the scaler reads GitHub as that App: an installation
// token minted from the private key at GITHUB_APP_KEY_PARAMETER and renewed
// before its hour is up (app-token.mjs), on the installation's own allowance
// instead of a person's 5,000 an hour. Without it, the personal token as before.
const appToken = env.GITHUB_APP_ID
  ? makeAppToken({ appId: env.GITHUB_APP_ID, repo: env.REPOSITORY, key: () => parameter(env.GITHUB_APP_KEY_PARAMETER) })
  : undefined;
const githubToken = Object.assign(() => (appToken ? appToken() : patToken()), { reset: () => appToken?.reset() });

// The webhook's secret. A fleet whose webhook someone created by hand (a light
// pool's, README "A light pool") keeps it in an SSM SecureString named by
// WEBHOOK_SECRET_PARAMETER, so the value is never in the function's
// configuration, a deploy's checkout or a refresh's run; read once per
// container. Without the parameter, WEBHOOK_SECRET as before.
let webhookSecret;
async function secret() {
  if (!env.WEBHOOK_SECRET_PARAMETER) return env.WEBHOOK_SECRET;
  webhookSecret ??= (await ssm.send(new GetParameterCommand({ Name: env.WEBHOOK_SECRET_PARAMETER, WithDecryption: true })))
    .Parameter.Value.trim();
  return webhookSecret;
}

// The queue's reads carry ETags, so a 304 does not spend the token's hourly
// allowance (github.mjs).
const github = makeGithub({ repo: env.REPOSITORY, label: env.RUNNER_LABEL, token: githubToken });

// The queue, kept from the webhooks in DynamoDB (queue.mjs, created by
// deploy.sh). Without the table every call fails over to the API reads above.
const queue = makeQueue({
  client: new DynamoDBClient({}),
  commands: { PutItemCommand, DeleteItemCommand, ScanCommand, UpdateItemCommand },
  table: env.QUEUE_TABLE ?? `ci-runner-queue-${env.RUNNER_LABEL}`,
});

// A burst of deliveries is a burst of launch calls, and a new account's
// request bucket is small. A throttled call is retried with the same
// ClientToken, so two evaluations that aim at the same fleet size still
// launch it once.
async function throttled(call) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      if (e.name !== "RequestLimitExceeded" || attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt * (0.5 + Math.random() / 2)));
    }
  }
}

// The fleet spans REGIONS, cheapest first (deploy.sh copies the AMI and the
// launch template, same name, into each). A spot pool's price and its odds of
// being reclaimed move with the local working day, so a launch goes where AWS
// says a request is most likely to be filled and kept (regionOrder), and falls
// through region by region. A host anywhere reads its token from the home
// region's SSM (CI_RUNNER_REGION is baked into the image), so nothing on the
// host changes.
const list = (v) => (v ?? "").split(",").map((t) => t.trim()).filter(Boolean);
const regions = list(env.REGIONS).length ? list(env.REGIONS) : [env.AWS_REGION];
const types = list(env.INSTANCE_TYPES);
const clients = new Map(regions.map((r) => [r, new EC2Client({ region: r })]));
const client = (r) => clients.get(r) ?? ec2;

// The (type, subnet) pairs each region offers, one default subnet per zone.
// A type a zone lacks makes an instant fleet refuse the whole request
// (InvalidFleetConfiguration: m7i-flex in us-east-1e), so only offered pairs
// are listed. Read once per container; a region that cannot be read is left
// out of this evaluation and read again next time.
let offered;
async function offerings() {
  if (offered) return offered;
  const found = new Map();
  await Promise.all(regions.map(async (r) => {
    try {
      const { Subnets: subnets = [] } = await client(r).send(new DescribeSubnetsCommand({ Filters: [{ Name: "default-for-az", Values: ["true"] }] }));
      const { InstanceTypeOfferings: offers = [] } = await client(r).send(new DescribeInstanceTypeOfferingsCommand({
        LocationType: "availability-zone", MaxResults: 1000, Filters: [{ Name: "instance-type", Values: types }],
      }));
      found.set(r, offers.flatMap((o) => subnets.filter((sn) => sn.AvailabilityZone === o.Location)
        .map((sn) => ({ InstanceType: o.InstanceType, SubnetId: sn.SubnetId }))));
    } catch (e) {
      console.log(`fleet: ${r}: cannot list pools: ${e.name} ${e.message}`);
    }
  }));
  if (regions.every((r) => found.has(r))) offered = found;
  return found;
}

// Spot placement scores, read at most every five minutes. The request is the
// same every time (fixed capacity, the same types), because AWS limits how
// many different configurations an account may score in a day.
let scores = { at: 0, byRegion: new Map() };
async function placementScores() {
  if (regions.length < 2 || Date.now() - scores.at < 5 * 60_000) return scores.byRegion;
  let byRegion = new Map();
  try {
    const out = await ec2.send(new GetSpotPlacementScoresCommand({
      InstanceTypes: types, TargetCapacity: 10, TargetCapacityUnitType: "units", RegionNames: regions, SingleAvailabilityZone: false,
    }));
    byRegion = new Map((out.SpotPlacementScores ?? []).map((p) => [p.Region, p.Score]));
    console.log(`fleet: placement scores ${[...byRegion].map(([r, n]) => `${r}=${n}`).join(" ")}`);
  } catch (e) {
    console.log(`fleet: placement scores unavailable (${e.name}); configured order`);
  }
  scores = { at: Date.now(), byRegion };
  return byRegion;
}

const liveFilter = (states) => [
  { Name: `tag:${FLEET_TAG}`, Values: [env.RUNNER_LABEL] },
  { Name: "instance-state-name", Values: states },
];
const instancesIn = async (r, states) => (await client(r).send(new DescribeInstancesCommand({ Filters: liveFilter(states) })))
  .Reservations?.flatMap((res) => res.Instances ?? []) ?? [];
// How many of this fleet's hosts AWS took back in each region in the last
// HOT_MINUTES, per type, for hotSpots. The memory is AWS's own list of ended hosts, so
// a new container knows what the last one saw and nothing is stored: a
// terminated host stays describable, tags included, for about an hour. AWS
// promises no exact time. A host that leaves the list early stops counting
// early, and a region that cannot be read counts none: both fall back to the
// order without reclaims, and neither stops a launch.
async function recentReclaims() {
  const since = Date.now() - HOT_MINUTES * 60_000;
  const counts = new Map();
  await Promise.all(regions.map(async (r) => {
    try {
      const out = await client(r).send(new DescribeInstancesCommand({ Filters: [
        { Name: `tag:${FLEET_TAG}`, Values: [env.RUNNER_LABEL] }, { Name: "state-reason-code", Values: [RECLAIMED] },
      ] }));
      const byType = new Map();
      for (const i of (out.Reservations ?? []).flatMap((res) => res.Instances ?? []).filter((x) => reclaimedAt(x) > since)) {
        byType.set(i.InstanceType, (byType.get(i.InstanceType) ?? 0) + 1);
      }
      counts.set(r, byType);
    } catch (e) {
      console.log(`fleet: ${r}: cannot read its reclaims (${e.name}); it keeps its place`);
    }
  }));
  return counts;
}
// The lines that say which regions a launch moved last, which types it moved
// out of their region, and why. The placement score is only printed, to learn
// whether a low one comes before the reclaims: on 2026-12-29 eu-west-3 scored
// 8 while it was losing hosts.
function logHot(order, reclaims, scored, hot) {
  const score = (r) => (scored.has(r) ? `score ${scored.get(r)}` : "no score");
  const count = (r) => [...(reclaims.get(r)?.values() ?? [])].reduce((a, b) => a + b, 0);
  const regions = order.filter((r) => hot.regions.has(r));
  if (regions.length) {
    console.log(`fleet: spot hosts reclaimed in the last ${HOT_MINUTES} min: ${regions.map((r) => `${r}=${count(r)} (${score(r)})`).join(" ")}; ` +
      (regions.length === order.length ? "every region is hot, the price order stands" : `moved last: ${regions.join(" ")}`));
  }
  const types = order.flatMap((r) => [...(hot.types.get(r) ?? [])].map((t) => `${t}@${r}=${reclaims.get(r).get(t)}`));
  if (types.length) console.log(`fleet: one type reclaimed in the last ${HOT_MINUTES} min, moved after every other pool: ${types.join(" ")}`);
}
// Which region each host was last seen in, for start().
const regionOf = new Map();

// Which spot pool a launch asks for. price-capacity-optimized (the cheapest of
// the deep pools) lost 41 jobs on 2026-09-24, most to hosts reclaimed a median
// 7 minutes after launch: a burst of 20 hosts lands in pools at the edge of
// their capacity. capacity-optimized takes the pool with the most spare
// capacity instead, for a somewhat higher price; `reclaimed:` log lines
// (logReclaims) measure the difference.
const spotStrategy = env.SPOT_STRATEGY ?? "capacity-optimized";
// With capacity-optimized-prioritized only: the types a spot launch prefers,
// most preferred first (prioritized, scale.mjs). Every other pool stays in the
// request after them. Unset, or with any other strategy, nothing changes.
const typePriority = list(env.TYPE_PRIORITY);

// No spot capacity in a region, or no quota left there: the next region, then on-demand.
const NO_ROOM = new Set([
  "InsufficientInstanceCapacity", "UnfulfillableCapacity", "MaxSpotInstanceCountExceeded", "SpotMaxPriceTooLow",
  "VcpuLimitExceeded", "InstanceLimitExceeded",
]);

// ── Daily budget (budget.mjs) ────────────────────────────────────────────────
// Once today's spend reaches DAILY_BUDGET the fleet shrinks to
// DEGRADED_MAX_HOSTS spot hosts with no on-demand fallback: jobs queue and run
// slowly instead of failing, until the budget resets at local midnight. The
// crossing fires the alert hook once a day.
const budgetCfg = {
  budget: Number(env.DAILY_BUDGET ?? 10),
  maxHosts: Number(env.MAX_HOSTS ?? 30),
  degradedMaxHosts: Number(env.DEGRADED_MAX_HOSTS ?? 2),
  utcOffsetHours: Number(env.BUDGET_UTC_OFFSET ?? -3),
  parameter: env.SPEND_PARAMETER ?? `/ci-runner/spend-${env.RUNNER_LABEL}`,
};
// On-demand USD/hour, us-east-1 (the dearest of the fleet's regions, so a
// host billed from this table is never under-counted). Only used when a host
// is not spot or its pool's price cannot be read.
// The .large rows are a light pool's (README, "A light pool"): without them its
// on-demand hosts would be billed at the dearest 2xlarge rate.
const ON_DEMAND = {
  "m7a.2xlarge": 0.4637, "m6a.2xlarge": 0.3456, "m7i.2xlarge": 0.4032, "m6i.2xlarge": 0.384,
  "r7a.2xlarge": 0.6086, "r6a.2xlarge": 0.4536, "r7i.2xlarge": 0.5292, "r6i.2xlarge": 0.504,
  "m7a.large": 0.11592, "m6a.large": 0.0864, "m7i.large": 0.1008, "m6i.large": 0.096,
  "r7a.large": 0.15215, "r6a.large": 0.1134, "r7i.large": 0.1323, "r6i.large": 0.126,
};
// A host's gp3 root (120 GB, 3000 IOPS, 250 MB/s: $14.6 a month) and its public IPv4.
const PER_HOST_EXTRAS = 0.02 + 0.005;
const spotPrices = new Map(); // region -> { at, byPool: Map<"type@az", usd> }
async function spotPrice(region, type, az) {
  let cached = spotPrices.get(region);
  if (!cached || Date.now() - cached.at > 10 * 60_000) {
    const out = await client(region).send(new DescribeSpotPriceHistoryCommand({
      InstanceTypes: types, ProductDescriptions: ["Linux/UNIX"], StartTime: new Date(),
    }));
    cached = { at: Date.now(), byPool: new Map((out.SpotPriceHistory ?? []).map((p) => [`${p.InstanceType}@${p.AvailabilityZone}`, Number(p.SpotPrice)])) };
    spotPrices.set(region, cached);
  }
  return cached.byPool.get(`${type}@${az}`);
}
// The median spot price of each region's offered pools, from the same
// 10-minute cache hourlyRate reads; a region whose prices cannot be read is
// left unpriced and goes after the priced ones (regionOrder).
async function regionPrices(byRegion) {
  const prices = new Map();
  await Promise.all(regions.map(async (r) => {
    const offeredTypes = new Set((byRegion.get(r) ?? []).map((o) => o.InstanceType));
    if (!offeredTypes.size) return;
    try {
      await spotPrice(r, "", "");
    } catch (e) {
      console.log(`fleet: ${r}: no spot prices (${e.name})`);
      return;
    }
    const seen = [...(spotPrices.get(r)?.byPool ?? new Map())]
      .filter(([pool, p]) => offeredTypes.has(pool.split("@")[0]) && Number.isFinite(p)).map(([, p]) => p).sort((a, b) => a - b);
    if (seen.length) prices.set(r, seen[Math.floor(seen.length / 2)]);
  }));
  console.log(`fleet: spot median ${[...prices].sort((a, b) => a[1] - b[1]).map(([r, p]) => `${r}=${p}`).join(" ") || "unknown"}`);
  return prices;
}
async function hourlyRate(region, i) {
  const onDemand = ON_DEMAND[i.InstanceType] ?? Math.max(...Object.values(ON_DEMAND));
  if (i.InstanceLifecycle !== "spot") return onDemand + PER_HOST_EXTRAS;
  const spot = await spotPrice(region, i.InstanceType, i.Placement?.AvailabilityZone).catch(() => undefined);
  return (spot ?? onDemand) + PER_HOST_EXTRAS;
}

async function readSpend() {
  try {
    return JSON.parse((await ssm.send(new GetParameterCommand({ Name: budgetCfg.parameter }))).Parameter.Value);
  } catch (e) {
    if (e.name !== "ParameterNotFound") console.log(`budget: cannot read ${budgetCfg.parameter}: ${e.name}`);
    return null;
  }
}
async function writeSpend(state) {
  try {
    await ssm.send(new PutParameterCommand({ Name: budgetCfg.parameter, Value: JSON.stringify(state), Type: "String", Overwrite: true }));
  } catch (e) {
    // A burst of deliveries can outrun PutParameter's rate; the next sweep
    // bills from each host's last accounted moment, so nothing is lost.
    console.log(`budget: cannot write ${budgetCfg.parameter}: ${e.name}`);
  }
}

// The alert hook is a JSON SecureString at ALERT_PARAMETER:
//   { "url": "https://…", "headers": { "Authorization": "Bearer …" } }
// It is POSTed { "text": "…" } — the shape an agent routine's API trigger takes.
// No parameter, no alert; the guard itself does not depend on it.
async function alert(text) {
  let hook;
  try {
    hook = JSON.parse((await ssm.send(new GetParameterCommand({ Name: env.ALERT_PARAMETER ?? "/ci-runner/budget-alert", WithDecryption: true }))).Parameter.Value);
  } catch (e) {
    console.log(`budget: no alert hook (${e.name}); ${text}`);
    return false;
  }
  const res = await fetch(hook.url, {
    method: "POST", headers: { "Content-Type": "application/json", ...(hook.headers ?? {}) }, body: JSON.stringify({ text }),
  });
  console.log(`budget: alert hook answered ${res.status}`);
  return res.ok;
}

// Sweep at most every 30 s: a burst of deliveries reuses the last sweep.
let sweptAt = 0;
let lastState = null;
async function sweepSpend({ force = false } = {}) {
  if (!force && lastState && Date.now() - sweptAt < 30_000) return lastState;
  const stored = await readSpend();
  if (!force && stored && Date.now() - (stored.at ?? 0) < 30_000) {
    sweptAt = Date.now();
    return (lastState = stored);
  }
  const alive = (await Promise.all(regions.map(async (r) => {
    const found = await instancesIn(r, ["pending", "running", "stopping", "shutting-down"]).catch(() => null);
    if (found === null) throw new Error(`budget: cannot list hosts in ${r}`);
    return Promise.all(found.map(async (i) => ({
      id: i.InstanceId, launchedAt: new Date(i.LaunchTime).getTime(),
      // Only a host the ledger has not priced yet needs its rate looked up.
      rate: stored?.live?.[i.InstanceId]?.[1] ?? await hourlyRate(r, i),
    })));
  }))).flat();
  await logReclaims(Object.keys(stored?.live ?? {}).filter((id) => !alive.some((h) => h.id === id)));
  const state = accrue(stored, alive, Date.now(), { utcOffsetHours: budgetCfg.utcOffsetHours });
  // `alerted` holds the budget it fired for, so changing the budget re-arms it.
  if (budgetCfg.budget > 0 && state.spent >= budgetCfg.budget && state.alerted !== budgetCfg.budget) {
    state.alerted = budgetCfg.budget;
    console.log(`budget: ${state.day} spent $${state.spent.toFixed(2)} of $${budgetCfg.budget}; fleet capped at ${budgetCfg.degradedMaxHosts} hosts`);
    await alert(
      `CI fleet (${env.RUNNER_LABEL}) passed its daily budget: $${state.spent.toFixed(2)} spent on ${state.day} ` +
        `(budget $${budgetCfg.budget}). Until local midnight the fleet is capped at ${budgetCfg.degradedMaxHosts} ` +
        `spot hosts with no on-demand fallback, so jobs queue longer. ${Object.keys(state.live).length} host(s) up now.`,
    ).catch((e) => console.log(`budget: alert failed: ${e.name} ${e.message}`));
  }
  await writeSpend(state);
  sweptAt = Date.now();
  return (lastState = state);
}
// Hosts that left the ledger since the last sweep: say which ones AWS took
// back, with their pool and age (budget.mjs, reclaimLine). A terminated host
// stays describable for about an hour, which a sweep during CI always beats.
async function logReclaims(gone) {
  if (!gone.length) return;
  await Promise.all(regions.map(async (r) => {
    try {
      const out = await client(r).send(new DescribeInstancesCommand({ Filters: [{ Name: "instance-id", Values: gone }] }));
      for (const i of (out.Reservations ?? []).flatMap((res) => res.Instances ?? [])) {
        const line = reclaimLine(i, r);
        if (line) console.log(line);
      }
    } catch (e) {
      console.log(`reclaims: cannot describe ended hosts in ${r}: ${e.name}`);
    }
  }));
}

// A sweep that fails must not stop the fleet: it keeps the last known state.
const currentCap = async () => hostCap(await sweepSpend().catch((e) => {
  console.log(`budget: sweep failed (${e.message}); last known state`);
  return lastState;
}), budgetCfg);
const overBudget = () => hostCap(lastState, budgetCfg) < budgetCfg.maxHosts;

const fleet = {
  async hosts() {
    const all = await Promise.all(regions.map(async (r) => {
      try {
        return (await instancesIn(r, ["pending", "running", "stopping", "stopped"])).map((i) => ({ r, i }));
      } catch (e) {
        console.log(`fleet: ${r}: cannot list hosts: ${e.name} ${e.message}`);
        return [];
      }
    }));
    return all.flat().map(({ r, i }) => {
      regionOf.set(i.InstanceId, r);
      return {
        id: i.InstanceId, state: i.State?.Name, launchedAt: new Date(i.LaunchTime).getTime(),
        pool: (i.Tags ?? []).some((t) => t.Key === POOL_TAG),
      };
    });
  },
  // One call per host: a spot host with no capacity to start fails alone, and
  // the scaler launches a fresh host for it.
  async start(ids) {
    const started = [];
    for (const id of ids) {
      try {
        await client(regionOf.get(id)).send(new StartInstancesCommand({ InstanceIds: [id] }));
        started.push(id);
      } catch (e) {
        console.log(`start of pool host ${id} failed: ${e.name} ${e.message}`);
      }
    }
    if (started.length) console.log(`started ${started.length}/${ids.length} pool hosts: ${started.join(" ")}`);
    return started;
  },
  // One instant EC2 Fleet request per host, across every offered type and
  // zone of a region. The price-capacity-optimized strategy puts the host in
  // the spot pool least likely to be reclaimed: on the first real burst,
  // every host sat in one zone on one type, and that pool was both out of
  // capacity and the one AWS reclaimed a host from, mid-job.
  async launch(tokens) {
    const byRegion = await offerings();
    const [prices, scored, reclaims] = await Promise.all([regionPrices(byRegion), placementScores(), recentReclaims()]);
    const hot = hotSpots(reclaims);
    const order = regionOrder(regions, scored, prices, hot.regions).filter((r) => byRegion.get(r)?.length);
    logHot(order, reclaims, scored, hot);
    // At most MAX_PER_POOL live hosts in one spot pool (type + zone). Each
    // position is its own request, so without a cap every host of a burst goes
    // to whichever pool looks best at that second: on 2026-09-24 seven landed
    // in m7i-flex/us-east-1b, and AWS reclaimed nine hosts from that one pool.
    const perPool = Number(env.MAX_PER_POOL ?? 2);
    const inPool = new Map();
    const add = (type, subnet, n) => inPool.set(`${type}@${subnet}`, (inPool.get(`${type}@${subnet}`) ?? 0) + n);
    await Promise.all(order.map(async (r) => {
      for (const i of await instancesIn(r, ["pending", "running"]).catch(() => [])) add(i.InstanceType, i.SubnetId, 1);
    }));
    // A ClientToken is unique per region, so the same token is reused across
    // regions: a region that refused it launched nothing under it.
    const request = (r, clientToken, market, allowed) => throttled(() => client(r).send(new CreateFleetCommand(fleetRequest({
      clientToken, market, overrides: allowed, template: env.LAUNCH_TEMPLATE, strategy: spotStrategy, priority: typePriority, types,
    }))));
    // Regions this evaluation has seen refuse: full (spot, then on-demand) or
    // broken (anything else, which on-demand would hit too).
    const spotFull = new Set();
    const onDemandFull = new Set();
    const broken = new Set();
    const TAKEN = Symbol("taken");
    const attempt = async (r, clientToken, market, allowed) => {
      try {
        const out = await request(r, clientToken, market, allowed);
        for (const i of out.Instances ?? []) {
          const o = i.LaunchTemplateAndOverrides?.Overrides ?? {};
          add(o.InstanceType, o.SubnetId, i.InstanceIds?.length ?? 0);
        }
        const ids = (out.Instances ?? []).flatMap((i) => i.InstanceIds ?? []);
        if (ids.length) return ids;
        const why = [...new Set((out.Errors ?? []).map((e) => e.ErrorCode))];
        if (why.length && why.every((c) => NO_ROOM.has(c))) (market === "spot" ? spotFull : onDemandFull).add(r);
        else broken.add(r);
        console.log(`fleet: ${clientToken}: ${r} ${market}: nothing launched (${why.join(", ") || "no error"}): ${out.Errors?.[0]?.ErrorMessage ?? ""}`);
        return [];
      } catch (e) {
        // Another evaluation is launching this very position right now, or
        // already launched it with a different pool list.
        if (e.name === "IdempotentCallInProgress" || e.name === "IdempotentParameterMismatch") return TAKEN;
        console.log(`fleet: ${clientToken}: ${r} ${market}: ${e.name} ${e.message}`);
        broken.add(r);
        return [];
      }
    };
    const one = async (clientToken) => {
      const usable = (set) => order.filter((r) => !set.has(r) && !broken.has(r));
      for (const { region, overrides } of spotAttempts(usable(spotFull), byRegion, inPool, perPool, hot.types)) {
        const ids = await attempt(region, clientToken, "spot", overrides);
        if (ids === TAKEN) return [];
        if (ids.length) {
          if (region !== order[0]) console.log(`fleet: ${clientToken}: spot in ${region}`);
          return ids;
        }
      }
      // When no spot pool anywhere has capacity, a job waiting costs more
      // than an on-demand host: measured, every one of 25 spot pools in
      // us-east-1 refused at once on 2026-09-24 while seven future-pay jobs
      // queued. The on-demand host terminates when idle like any other. Only
      // regions whose spot was merely full are tried.
      // Over the daily budget the fleet waits for spot instead.
      if (overBudget()) return [];
      for (const r of usable(onDemandFull).filter((x) => spotFull.has(x))) {
        const ids = await attempt(r, `${clientToken}-od`, "on-demand", byRegion.get(r));
        if (ids === TAKEN) return [];
        if (ids.length) {
          console.log(`fleet: ${clientToken}: no spot capacity; on-demand in ${r}: ${ids.join(" ")}`);
          return ids;
        }
      }
      return [];
    };
    // One at a time, so each launch sees where the previous ones landed.
    const ids = [];
    for (const t of tokens) ids.push(...(await one(t)));
    console.log(`launched ${ids.length}/${tokens.length} (${order.join(" > ")}): ${ids.join(" ")}`);
    return ids;
  },
};

// Called by deploy.sh with `aws lambda invoke` (IAM-authorised; never reachable
// through the public URL, whose events always carry requestContext.http):
// create or update the repository webhook that points at this function.
// It uses the personal token: an App needs Webhooks: write for it, which the
// scaler's reads do not, and the call is one a deploy.
async function ensureWebhook(url) {
  const token = await patToken();
  const call = async (method, path, body) => {
    const res = await fetch(`https://api.github.com/repos/${env.REPOSITORY}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} on ${method} ${path}: ${await res.text()}`);
    return res.json();
  };
  const hook = {
    name: "web", active: true, events: ["workflow_job", "workflow_run"],
    config: { url, content_type: "json", insecure_ssl: "0", secret: await secret() },
  };
  const existing = (await call("GET", "/hooks?per_page=100")).find((h) => h.config?.url === url);
  const saved = existing ? await call("PATCH", `/hooks/${existing.id}`, hook) : await call("POST", "/hooks", hook);
  return { webhook: existing ? "updated" : "created", id: saved.id };
}

const serve = (env.MODE ?? "scale") === "wake"
  ? makeHandler({
      secret: env.WEBHOOK_SECRET, instanceId: env.INSTANCE_ID, label: env.RUNNER_LABEL, repo: env.REPOSITORY,
      ec2: {
        async state(id) {
          const out = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [id] }));
          return out.Reservations?.[0]?.Instances?.[0]?.State?.Name ?? "missing";
        },
        async start(id) { await ec2.send(new StartInstancesCommand({ InstanceIds: [id] })); },
      },
    })
  : makeScaler({
      secret: env.WEBHOOK_SECRET_PARAMETER ? secret : env.WEBHOOK_SECRET, label: env.RUNNER_LABEL, repo: env.REPOSITORY, github, ec2: fleet,
      slotsPerHost: Number(env.SLOTS_PER_HOST ?? 2), maxHosts: currentCap,
      settleSeconds: Number(env.SETTLE_SECONDS ?? 0),
      allowance: () => github.allowance(),
      queue,
      publishIdle: env.IDLE_PARAMETER
        ? makeIdlePublisher({
            put: async (value) => { await ssm.send(new PutParameterCommand({ Name: env.IDLE_PARAMETER, Value: value, Type: "String", Overwrite: true })); },
          })
        : undefined,
    });

// IAM-only calls (`aws lambda invoke`; never reachable through the public URL,
// whose events always carry requestContext.http).
async function internal(event) {
  if (event.setup === "webhook") return ensureWebhook(event.url);
  if (event.budget === "status") {
    const state = await sweepSpend({ force: true });
    return { ...state, budget: budgetCfg.budget, cap: hostCap(state, budgetCfg) };
  }
  if (event.sweep) return serve.sweep ? serve.sweep() : { error: "this mode has no sweep" };
  if (event.budget === "test-alert") return { delivered: await alert(`Test alert from the CI fleet (${env.RUNNER_LABEL}): the budget hook works.`) };
  return { error: "unknown internal call" };
}

// One line per delivery that read GitHub: what it spent of the hourly
// allowance, what came back free (304), and what is left.
async function served(event) {
  try {
    return await serve(event);
  } finally {
    const { billed, free, remaining } = github.take();
    if (billed + free > 0) console.log(`github: ${billed} billed, ${free} free, ${remaining ?? "?"} left`);
  }
}

export const handler = async (event) =>
  (event?.setup || event?.budget || event?.sweep) && !event.requestContext ? internal(event) : served(event);
