// Size the runner fleet to the queue: no job waits for a slot.
//
// EC2 bills by the second, so ten hosts for ten minutes cost what one host
// costs for a hundred. The fleet therefore grows to whatever the queue needs
// at once, and every host terminates itself when idle (idle-stop.sh), so
// nothing is billed while nothing runs.
//
// Called for every `workflow_job` delivery. `queued` and `completed` both
// re-evaluate: the first adds demand, the second is the moment a burst that
// arrived faster than hosts boot is noticed again. Evaluations can overlap (a
// new account cannot reserve Lambda concurrency), so every host launched
// carries an EC2 ClientToken made of the 30-second window and its position in
// the fleet: two evaluations that want the same position get one host. Hosts
// still booting count as capacity, so a burst of a hundred deliveries
// launches what the queue needs, not a hundred hosts.
//
//   deficit = queued jobs − idle runners − slots on hosts still booting
//   launch  = ceil(deficit / slotsPerHost), capped at maxHosts
//
// A host launched from the AMI reads its disk from the snapshot block by
// block, so the first boot takes ~90 s and the runner another minute to take
// a job. A small warm pool of STOPPED hosts (tagged `pool`) keeps disks that
// have booted before: those are started first and take a job in well under a
// minute. Only the remainder is launched, and a pool host that cannot start
// (spot capacity) is launched instead.
//
// A spot host can be reclaimed mid-job, and the job fails with it. When a
// `workflow_run` completes as a failure, the jobs that lost their runner are
// counted (`lostJobs`: failed with a step left unfinished), and if there are
// any the run's failed jobs are re-run once more, up to MAX_ATTEMPTS attempts
// in all. A job that failed on its own merits is never the reason for a re-run.
//
// The daily run (a `schedule` or `workflow_dispatch` run on the default
// branch) has no person to press "re-run" and stays red for a day when it
// loses a host twice: so it gets DAILY_MAX_ATTEMPTS attempts, and each re-run
// after the first waits longer (DAILY_BACKOFF_MINUTES), because reclaims come
// in waves. A wait, and a check GitHub answered with an error, are kept in the
// queue table and made by the sweep; GitHub never delivers a failed
// `workflow_run` again, and on 2026-12-11 one 502 cost the daily run its
// third attempt (FUT-6806).
//
// Pure logic: index.mjs wires `github` and `ec2`, the tests fake them.
import { signatureValid } from "./wake.mjs";

const reply = (statusCode, message, extra = {}) => ({ statusCode, body: JSON.stringify({ message, ...extra }) });

/**
 * @param {object} cfg
 * @param {string | (() => string | Promise<string>)} cfg.secret the webhook secret, or a function that reads it
 * @param {{ queuedJobs(label: string): Promise<number>, idleRunners(label: string): Promise<number>, idleSets?(label: string): Promise<{ count: number, by: Record<string, number> }>, lostJobs(runId: number, attempt: number): Promise<number>, rerunFailed(runId: number): Promise<void> }} cfg.github
 * @param {number | (() => number | Promise<number>)} [cfg.maxHosts] the fleet's ceiling, or a function of the moment
 * @param {(seen: { count: number, by?: Record<string, number> }) => Promise<boolean>} [cfg.publishIdle] idle.mjs; needs github.idleSets
 * @param {{ hosts(): Promise<{ id: string, state: string, launchedAt: number, pool?: boolean }[]>, launch(tokens: string[]): Promise<string[]>, start(ids: string[]): Promise<string[]> }} cfg.ec2
 */
export const MAX_ATTEMPTS = 3;
export const DAILY_MAX_ATTEMPTS = 6;
/** A deferred re-run is leased for one sweep interval, and tried at most this often. */
export const RECOVERY_LEASE_SECONDS = 270;
export const RECOVERY_TRIES = 12;
/** Minutes a daily run waits before re-run n (index n - 1), from the failed attempt's end. */
export const DAILY_BACKOFF_MINUTES = [0, 5, 10, 20, 40];

/** A run nobody watches: scheduled or dispatched, on the default branch. */
export function isDailyRun(run, defaultBranch = "main") {
  return run.head_branch === defaultBranch && (run.event === "schedule" || run.event === "workflow_dispatch");
}

/**
 * How many attempts a run gets and how long attempt `attempt`'s re-run waits.
 * @returns {{ max: number, waitMs: number }}
 */
export function retryPolicy(run, defaultBranch) {
  const attempt = run.run_attempt ?? 1;
  if (!isDailyRun(run, defaultBranch)) return { max: MAX_ATTEMPTS, waitMs: 0 };
  return { max: DAILY_MAX_ATTEMPTS, waitMs: (DAILY_BACKOFF_MINUTES[attempt - 1] ?? DAILY_BACKOFF_MINUTES.at(-1)) * 60_000 };
}

/**
 * Where a spot launch is tried, in order: region by region (cheapest first,
 * regionOrder), that region's pools (type@subnet) holding fewer than
 * `perPool` live hosts, then the region whole. A crowded pool in a cheap
 * region beats an empty one in a dear region (FUT-6459): on 2026-12-23 the
 * cap sent 172 of 439 hosts to us-east-1 at about twice eu-north-1's price
 * while eu-north-1 refused capacity 24 times.
 *
 * A hot type (hotSpots) leaves its region's attempts and is tried only after
 * every region's other pools, the same two ways: the type moves, the region's
 * other types stay where they are cheapest. Over 2026-12-15..30 AWS took back
 * 26% of the m6i.2xlarge hosts in eu-north-1 and 2% of its m7a.2xlarge.
 * @param {string[]} regions in preference order (regionOrder)
 * @param {Map<string, { InstanceType: string, SubnetId: string }[]>} offered pools per region
 * @param {Map<string, number>} inPool live hosts per `type@subnet` (subnet ids are unique across regions)
 * @param {number} perPool MAX_PER_POOL
 * @param {Map<string, Set<string>>} [hotTypes] per region, the types moved out of it (hotSpots)
 * @returns {{ region: string, overrides: { InstanceType: string, SubnetId: string }[] }[]}
 */
export function spotAttempts(regions, offered, inPool, perPool, hotTypes = new Map()) {
  const hot = (region, o) => hotTypes.get(region)?.has(o.InstanceType) ?? false;
  const pass = (keep) => regions.flatMap((region) => {
    const all = (offered.get(region) ?? []).filter((o) => keep(region, o));
    const room = all.filter((o) => (inPool.get(`${o.InstanceType}@${o.SubnetId}`) ?? 0) < perPool);
    return [room, all].filter((o, i) => o.length && (i === 0 || room.length < all.length)).map((overrides) => ({ region, overrides }));
  });
  return [...pass((r, o) => !hot(r, o)), ...pass(hot)];
}

export const PRIORITIZED = "capacity-optimized-prioritized";

/**
 * The spot overrides of one request, with a `Priority` per pool when the
 * strategy honours one (FUT-4427). Per host-hour the Intel pools (m7i, r7i,
 * m6i) were reclaimed 25-41 times per 100 host-hours over 2026-10-12..11-11,
 * the AMD pools (r7a, m7a) 3-8 times; dropping the Intel types would leave
 * eu-north-1 with 9 spot pools instead of 15 and push jobs to us-east at about
 * twice the price. So the preferred types come FIRST and every other pool
 * stays in the request as a fallback.
 *
 * `priority` lists types most preferred first; a type it does not list comes
 * after them, in `types` (INSTANCE_TYPES) order. Priority 0 is the highest
 * (EC2 Fleet: a lower number is a higher priority). Every subnet of a type
 * shares its priority. With any other strategy, or no priority list, the
 * overrides are returned as they came (the same array), so the request is
 * byte for byte what it was before this setting existed: plain
 * capacity-optimized rejects nothing, but a Priority it ignores would still
 * be a request nobody measured.
 * @param {{ InstanceType: string, SubnetId: string }[]} overrides
 * @param {string} strategy SPOT_STRATEGY
 * @param {string[]} priority TYPE_PRIORITY
 * @param {string[]} types INSTANCE_TYPES
 */
export function prioritized(overrides, strategy, priority, types) {
  if (strategy !== PRIORITIZED || !priority.length) return overrides;
  const rest = types.filter((t) => !priority.includes(t));
  const order = [...priority, ...rest];
  const rank = (t) => (order.includes(t) ? order.indexOf(t) : order.length);
  return overrides.map((o) => ({ ...o, Priority: rank(o.InstanceType) }));
}

/**
 * One host's instant EC2 Fleet request (CreateFleet input) in one region. Only
 * a spot request's overrides go through `prioritized`; an on-demand request
 * (lowest-price) is untouched.
 * @param {object} p
 * @param {string} p.clientToken
 * @param {"spot" | "on-demand"} p.market
 * @param {{ InstanceType: string, SubnetId: string }[]} p.overrides
 * @param {string} p.template the launch template's name
 * @param {string} p.strategy SPOT_STRATEGY
 * @param {string[]} [p.priority] TYPE_PRIORITY
 * @param {string[]} [p.types] INSTANCE_TYPES
 */
export function fleetRequest({ clientToken, market, overrides, template, strategy, priority = [], types = [] }) {
  return {
    Type: "instant",
    ClientToken: clientToken.slice(0, 64),
    TargetCapacitySpecification: { TotalTargetCapacity: 1, DefaultTargetCapacityType: market },
    ...(market === "spot"
      ? { SpotOptions: { AllocationStrategy: strategy, InstanceInterruptionBehavior: "terminate" } }
      : { OnDemandOptions: { AllocationStrategy: "lowest-price" } }),
    LaunchTemplateConfigs: [{
      LaunchTemplateSpecification: { LaunchTemplateName: template, Version: "$Default" },
      Overrides: market === "spot" ? prioritized(overrides, strategy, priority, types) : overrides,
    }],
  };
}

/**
 * A spot pool is hot when AWS took back at least HOT_RECLAIMS of the fleet's
 * hosts there in the last HOT_MINUTES (FUT-9414). On 2026-12-29 the scaler
 * went back to the cheapest region 2 minutes after each reclaim and lost the
 * new hosts too: 71 jobs in five hours.
 *
 * What moves depends on what was taken. Reclaims of one type only: that type
 * moves (spotAttempts) and the region keeps its other types, which AWS was
 * not taking. Reclaims across two or more types: a wave, and the whole region
 * goes last, because a wave takes several types and zones in the same second
 * (on 2026-12-29 a cool-down per pool would have reached 25 to 29 of the 71
 * lost jobs, per region 51).
 */
export const HOT_RECLAIMS = 2;
export const HOT_MINUTES = 60;

/**
 * Which regions and which types in a region are hot (HOT_RECLAIMS).
 * @param {Map<string, Map<string, number>>} reclaims per region, hosts AWS took back in the last HOT_MINUTES per type
 * @returns {{ regions: Set<string>, types: Map<string, Set<string>> }}
 */
export function hotSpots(reclaims) {
  const regions = new Set();
  const types = new Map();
  for (const [region, byType] of reclaims) {
    const total = [...byType.values()].reduce((a, b) => a + b, 0);
    if (total < HOT_RECLAIMS) continue;
    if (byType.size > 1) regions.add(region);
    else types.set(region, new Set(byType.keys()));
  }
  return { regions, types };
}

/**
 * Regions in the order a launch tries them: cheapest first, by the median
 * spot price of the region's offered pools (FUT-6459; on 2026-12-26
 * eu-west-3 was at 0.059 US$/h, eu-north-1 0.094 and us-east-1 0.179 for the
 * same m 2xlarge types). AWS's spot placement score (1-10) only demotes a
 * region that is unlikely to fill (1-3): a refusal is still tried in the
 * next region. Without a price, the configured order places a region after
 * every priced one. A hot region goes last, after a crowded one too, and is
 * never dropped: with no room anywhere else it still gets the launch, and with
 * every region hot the order is the one without reclaims. A region that only
 * lost hosts of one type keeps its place (hotSpots).
 * @param {string[]} regions configured order
 * @param {Map<string, number>} scores
 * @param {Map<string, number>} [prices] median spot US$/h per region
 * @param {Set<string>} [hotRegions] regions in a reclaim wave (hotSpots)
 */
export function regionOrder(regions, scores, prices = new Map(), hotRegions = new Set()) {
  const hot = (r) => hotRegions.has(r);
  const crowded = (r) => (scores.get(r) ?? 10) < 4;
  const price = (r) => prices.get(r) ?? Infinity;
  return regions.map((r, i) => ({ r, i }))
    .sort((a, b) => hot(a.r) - hot(b.r) || crowded(a.r) - crowded(b.r) || price(a.r) - price(b.r) || a.i - b.i)
    .map((x) => x.r);
}

// A `completed` delivery adds no demand: it re-reads the queue in case a burst
// outran the hosts. With every delivery re-reading it, the token's 5,000
// requests an hour ran out 12-30 minutes into each busy hour (2026-09-28/29),
// and a scaler that cannot read the queue launches nothing, `queued` or not.
// So a `completed` delivery skips the re-read when this container read the
// queue less than `refreshSeconds` ago, or when less than `reserve` of the
// allowance is left: what remains goes to the deliveries that bring jobs.
export function makeScaler({
  secret, label, repo, github, ec2, slotsPerHost = 3, maxHosts = 30, bootSeconds = 180, now = () => Date.now(),
  refreshSeconds = 15, reserve = 0.2, allowance = () => undefined, queue,
  settleSeconds = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), publishIdle,
}) {
  let evaluatedAt = -Infinity;
  // The queue kept from the webhooks (queue.mjs). A failed call returns
  // undefined and the evaluation reads the API instead, as before the table.
  async function kept(what, call) {
    if (!queue) return undefined;
    try {
      return await call();
    } catch (e) {
      console.log(`queue: ${what} failed (${e.name}: ${e.message}); reading the API`);
      return undefined;
    }
  }
  // Jobs waiting: from the table, except for the one evaluation per interval
  // that reads the API and makes the table agree with it.
  async function waiting() {
    if (await kept("claim", () => queue.claimReconcile())) {
      const ids = await github.queuedJobIds(label);
      const fixed = await kept("reconcile", () => queue.replace(ids));
      if (fixed && (fixed.added || fixed.removed)) console.log(`queue: reconciled with the API, ${fixed.added} added, ${fixed.removed} removed`);
      return ids.length;
    }
    return (await kept("count", () => queue.count())) ?? github.queuedJobs(label);
  }
  // The idle runners, and with `publishIdle` (idle.mjs, IDLE_PARAMETER) what
  // they carry, from the same one read: the main pool's hosts share their
  // slot 1 only while this pool has none idle (FUT-6459).
  async function idleSeen() {
    return publishIdle ? github.idleSets(label) : { count: await github.idleRunners(label) };
  }
  // The sweep on an empty queue evaluates nothing, so with `publishIdle` it
  // reads the runners alone, or the value would go stale in a quiet hour,
  // when main slots sit idle. The read carries its ETag, and a 304 is free
  // (github.mjs): at most one billed request a sweep, 12 an hour.
  async function sweepIdle() {
    if (!publishIdle) return {};
    const left = allowance();
    if (left && left.limit > 0 && left.remaining < left.limit * reserve) return {};
    try {
      const seen = await github.idleSets(label);
      await publishIdle(seen);
      return { idle: seen.count };
    } catch (e) {
      console.log(`idle: cannot read the runners (${e.message}); the hosts stop sharing once the value is stale`);
      return {};
    }
  }
  function refreshSkipped() {
    if (now() - evaluatedAt < refreshSeconds * 1000) return `queue read ${Math.round((now() - evaluatedAt) / 1000)}s ago`;
    const left = allowance();
    if (left && left.limit > 0 && left.remaining < left.limit * reserve) return `${left.remaining} of ${left.limit} GitHub requests left`;
    return undefined;
  }

  async function rerunIfLost(id, attempt) {
    const lost = await github.lostJobs(id, attempt);
    if (lost === 0) return reply(202, "no job lost to a reclaimed host");
    await github.rerunFailed(id);
    console.log(`run ${id}: ${lost} job(s) lost to a reclaimed spot host; re-running its failed jobs`);
    return reply(200, "re-run", { run: id, lost });
  }

  // Keep the run for the sweep. Without the table there is nowhere to keep
  // it: the re-run happens now, as before the backoff.
  async function defer(id, attempt, dueAt, why) {
    if (!queue) return false;
    const saved = await kept("defer", () => queue.deferRecovery(id, attempt, dueAt).then(() => true));
    if (saved) console.log(`run ${id}: attempt ${attempt} ${why}; re-checking at ${new Date(dueAt).toISOString()}`);
    return Boolean(saved);
  }

  async function recover(run, defaultBranch) {
    if (run.conclusion !== "failure") return reply(202, `run ${run.conclusion}`);
    const attempt = run.run_attempt ?? 1;
    const { max, waitMs } = retryPolicy(run, defaultBranch);
    if (attempt >= max) return reply(202, `attempt ${attempt}; not re-running`);
    if (waitMs > 0) {
      let lost;
      try {
        lost = await github.lostJobs(run.id, attempt);
      } catch (e) {
        if (await defer(run.id, attempt, now() + waitMs, `could not be read (${e.message})`)) return reply(202, "deferred", { run: run.id });
        throw e;
      }
      if (lost === 0) return reply(202, "no job lost to a reclaimed host");
      if (await defer(run.id, attempt, now() + waitMs, `lost ${lost} job(s); backing off ${waitMs / 60_000} min`)) {
        return reply(202, "deferred", { run: run.id, lost });
      }
      return rerunIfLost(run.id, attempt);
    }
    try {
      return await rerunIfLost(run.id, attempt);
    } catch (e) {
      if (await defer(run.id, attempt, now(), `could not be re-run (${e.message})`)) return reply(202, "deferred", { run: run.id });
      throw e;
    }
  }

  // The sweep's half of `recover`: every deferred re-run whose time has come
  // is leased (one sweep only), checked on the attempt it was deferred for,
  // re-run if it lost a job, and only then taken off the table. An error puts
  // it back for the next sweep, until RECOVERY_TRIES tries, an error GitHub
  // will repeat (a 4xx other than a rate limit), or its expiry. An invocation
  // that dies mid-way leaves the lease to run out.
  async function recoverDue() {
    const left = allowance();
    if (left && left.limit > 0 && left.remaining < left.limit * reserve) return [{ skipped: `${left.remaining} of ${left.limit} GitHub requests left` }];
    const due = (await kept("due", () => queue.dueRecoveries())) ?? [];
    const done = [];
    for (const { run: id, attempt, tries } of due) {
      if (!(await kept("lease", () => queue.claimRecovery(id, attempt, RECOVERY_LEASE_SECONDS)))) continue;
      const finish = () => kept("finish", () => queue.finishRecovery(id, attempt));
      try {
        const run = await github.run(id);
        if ((run.run_attempt ?? 1) !== attempt) done.push({ run: id, skipped: `now on attempt ${run.run_attempt}` });
        else if (run.status !== "completed" || run.conclusion !== "failure") done.push({ run: id, skipped: `${run.status} ${run.conclusion}` });
        else done.push({ run: id, ...JSON.parse((await rerunIfLost(id, attempt)).body) });
        await finish();
      } catch (e) {
        const permanent = e.status >= 400 && e.status < 500 && e.status !== 403 && e.status !== 429;
        if (permanent || tries + 1 >= RECOVERY_TRIES) {
          console.log(`run ${id}: giving up its deferred re-run after ${tries + 1} tries (${e.message})`);
          await finish();
          done.push({ run: id, gaveUp: e.message });
        } else {
          // The lease ends at the next sweep: it is retried then.
          console.log(`run ${id}: deferred re-run failed (${e.message}); next sweep`);
          done.push({ run: id, failed: e.message });
        }
      }
    }
    return done;
  }

  async function startPool(ids) {
    try {
      return await ec2.start(ids);
    } catch (e) {
      console.log(`starting pool hosts ${ids.join(" ")} failed (${e.name}: ${e.message}); launching instead`);
      return [];
    }
  }

  // `delivered` is the job this delivery announces: GitHub can deliver it a
  // few seconds before its jobs API lists it as queued, so a `queued`
  // delivery counts as at least one job waiting.
  //
  // Settling. Most fleet jobs last under a minute, so a job queued with no
  // free slot usually finds one within seconds: on 2026-10-02 the median wait
  // was 3 s and the p90 39 s. Launching at once for it bought a host that
  // booted for two minutes, ran a few short jobs and powered off: 798 hosts
  // that day, 8 minutes median, 23% of the billed hours outside any job. With
  // `settleSeconds`, an evaluation that would launch waits that long, reads
  // the queue again and launches only what is still missing. One evaluation
  // settles at a time (the queue table's claim); the others return, since the
  // settling one counts their jobs when it reads the queue again.
  async function evaluate(delivered, settled = false) {
    // A function when the cap moves (the daily budget, budget.mjs).
    const cap = typeof maxHosts === "function" ? await maxHosts() : maxHosts;
    const [listed, seen, hosts] = await Promise.all([waiting(), idleSeen(), ec2.hosts()]);
    evaluatedAt = now();
    const idle = seen.count;
    if (publishIdle) await publishIdle(seen);
    const queued = Math.max(listed, delivered);
    const live = hosts.filter((h) => h.state === "pending" || h.state === "running");
    // A host that has not registered its runners yet is capacity on the way.
    const booting = live.filter((h) => h.state === "pending" || now() - h.launchedAt < bootSeconds * 1000);
    const deficit = queued - idle - booting.length * slotsPerHost;
    const room = Math.max(0, cap - live.length);
    const launch = Math.min(room, Math.max(0, Math.ceil(deficit / slotsPerHost)));
    if (launch > 0 && settleSeconds > 0 && !settled) {
      // A queue that cannot be claimed (no table, a failed call) settles here.
      const mine = queue ? await kept("settle", () => queue.claimSettle(settleSeconds)) : true;
      if (mine === false) {
        const waiting = { queued, idle, hosts: live.length, booting: booting.length, launched: 0, settling: "elsewhere", cap };
        console.log(JSON.stringify(waiting));
        return waiting;
      }
      console.log(JSON.stringify({ queued, idle, hosts: live.length, booting: booting.length, wouldLaunch: launch, settling: settleSeconds }));
      await sleep(settleSeconds * 1000);
      return evaluate(0, true);
    }
    const parked = hosts.filter((h) => h.pool && h.state === "stopped").slice(0, launch).map((h) => h.id);
    const started = parked.length ? await startPool(parked) : [];
    const rest = launch - started.length;
    // One host per token, named by the fleet size it brings the fleet to. Two
    // evaluations that overlap in time see different queues (a pull request
    // fans out over seconds) and aim at different sizes: with one token per
    // ANSWER, 16 and 17 queued jobs launched 8 + 9 hosts. With one token per
    // POSITION they launch positions 6..13 and 6..14, and EC2 returns the
    // same host for each position both asked for: 9 hosts.
    const window = Math.floor(now() / 30_000);
    const tokens = Array.from({ length: rest }, (_, i) => `fleet-${label}-${window}-${live.length + started.length + i + 1}`);
    const launched = rest > 0 ? await ec2.launch(tokens) : [];
    const decision = { queued, idle, hosts: live.length, booting: booting.length, started: started.length, launched: launched.length, cap };
    console.log(JSON.stringify(decision));
    if (deficit > 0 && room === 0) console.log(`at the ${cap}-host cap; ${deficit} job(s) wait`);
    return decision;
  }

  const handler = async (event) => {
    const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64") : Buffer.from(event.body ?? "");
    // A function when the secret lives in SSM (index.mjs, WEBHOOK_SECRET_PARAMETER):
    // read on the first delivery a container serves, then kept.
    const key = typeof secret === "function" ? await secret() : secret;
    if (!signatureValid(key, raw, headers["x-hub-signature-256"])) return reply(401, "bad signature");
    const kind = headers["x-github-event"];
    if (kind === "ping") return reply(200, "pong");
    if (kind !== "workflow_job" && kind !== "workflow_run") return reply(202, `ignored event ${kind}`);
    let payload;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      return reply(400, "body is not JSON");
    }
    if (payload.repository?.full_name !== repo) return reply(403, "not this repository");
    if (kind === "workflow_run") {
      return payload.action === "completed" && payload.workflow_run
        ? recover(payload.workflow_run, payload.repository?.default_branch)
        : reply(202, `ignored action ${payload.action}`);
    }
    if (!["queued", "in_progress", "completed"].includes(payload.action)) return reply(202, `ignored action ${payload.action}`);
    if (!(payload.workflow_job?.labels ?? []).includes(label)) return reply(202, "job is not for this fleet");
    const job = payload.workflow_job.id;
    if (payload.action === "queued") await kept("add", () => queue.add(job));
    else await kept("remove", () => queue.remove(job));
    if (payload.action === "in_progress") return reply(202, "job started");
    if (payload.action === "completed") {
      if ((await kept("count", () => queue.count())) === 0) return reply(202, "refresh skipped: queue empty");
      const why = refreshSkipped();
      if (why) return reply(202, `refresh skipped: ${why}`);
    }
    return reply(200, "evaluated", await evaluate(payload.action === "queued" ? 1 : 0));
  };

  // The sweep (index.mjs, `{ sweep: true }` every few minutes from EventBridge).
  // Evaluations run only on a delivery, and GitHub never sends a failed one
  // again: on 2026-12-09 the token's hourly limit ran out at 12:58 UTC, the
  // deliveries of that minute failed, and the jobs they queued waited 86
  // minutes, until the next push queued a job and its delivery evaluated
  // (FUT-6459). The sweep evaluates whatever the table still holds, so a
  // missed evaluation costs minutes, not the rest of the hour. An empty table
  // reads nothing from GitHub.
  // Launches first: a re-run can wait for the next sweep, a queued job not.
  // A failed evaluation never holds back the re-runs: they run, then the
  // error is thrown. A re-run a settle pushes past the invocation keeps its
  // lease and is made by the next sweep.
  handler.sweep = async () => {
    let swept;
    let failure;
    try {
      swept = (await kept("count", () => queue.count())) === 0
        ? { swept: false, reason: "queue empty", ...(await sweepIdle()) }
        : { swept: true, ...(await evaluate(0)) };
    } catch (e) {
      failure = e;
    }
    const recovered = queue ? await recoverDue() : [];
    if (failure) {
      if (recovered.length) console.log(`sweep: evaluation failed; recovered ${JSON.stringify(recovered)}`);
      throw failure;
    }
    return recovered.length ? { ...swept, recovered } : swept;
  };
  return handler;
}
