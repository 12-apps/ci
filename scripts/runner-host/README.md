# Runner host: single-use self-hosted runners on one machine

Turns one Ubuntu 24.04 machine into a pool of GitHub Actions runners that behave
like GitHub's `ubuntu-latest`. Each job gets a fresh container that is thrown
away afterwards. The machine costs a fixed monthly price, and GitHub does not
bill per minute for self-hosted runners.

## Why this exists

A private repo pays for every minute on GitHub-hosted runners. In September
2026 future-pay's CI used about **5,000 Linux minutes a day** (~$30/day at
$0.006/min), about 95% of it in jobs these reusable workflows define. The
selection logic is already aggressive (symbol-level plans, `--affected`, drafts
skip the heavy lanes), so the remaining lever is **where** the minutes run,
not how many there are.

## How it works

```
systemd ci-runner@N ──► supervisor.sh N ──(loop)──► POST generate-jitconfig
                                                   docker run --rm --privileged ci-runner
                                                     ├─ its own dockerd (services:, container:, docker build)
                                                     └─ run.sh --jitconfig …  → exactly ONE job, then exit
```

- **One job per container.** A JIT runner takes one job and is deregistered by
  GitHub. The container is `--rm` and keeps its Docker storage in an anonymous
  volume, so nothing a job writes reaches the next job. That is the guarantee
  a hosted runner gives, and a long-lived self-hosted runner does not.
- **One network per job.** Jobs start servers on fixed ports (3000, 5173…).
  Each container has its own network namespace and its own `localhost`, so
  eight concurrent E2E jobs cannot collide.
- **The token stays on the host.** The PAT that mints JIT configs lives in
  `/etc/ci-runner/env` (root, 0600). A job only ever sees its own single-use
  JIT config, which is passed by environment variable name, never on argv.
- **Memory is capped per slot** (90% of RAM split evenly), so a runaway job is
  OOM-killed alone instead of taking every other slot down with it.
- **The image rebuilds weekly** (`ci-runner-image.timer`) against the latest
  `actions/runner` release, because GitHub stops sending jobs to runner versions
  that fall too far behind.

## Sizing

Measured on future-pay (2026-09-21/22): CI is busy about 10 hours a day, with
about 8 jobs running at once on average and bursts to 45. Each slot runs one
job at a time and wants about **2 vCPU and 6–8 GB RAM** (the type check and the
Vite builds set the RAM floor).

| machine | slots | at the peaks |
|---|---|---|
| 16 threads / 64 GB | 8 | covers the average; bursts queue for a few minutes |
| 8 threads / 32 GB | 4 | works; PR feedback is noticeably slower in bursts |

A job's total time on your machine is not the same as its billed hosted time.
Setup (install, cache restore) runs at the machine's speed, and a modern
desktop-class CPU is faster per core than a hosted 2-vCPU runner.

### What each job actually uses

Those numbers are a guess per slot. Every job now reports what it used: the
image's runner hooks (`job-usage.sh`) print one line at the end of the job's log,

```
ci-runner-usage {"wallMs":412000,"avgCores":1.4,"peakCores":3.9,"cpuWaitPct":12.3,"peakWorkingSetMiB":5120,"ioWaitPct":1.1,"peakIops":2100,"netTxMiB":340,…}
```

read from the job container's own cgroup, so it covers the service containers
the job starts too. Memory is the peak WORKING SET, page cache the kernel would
drop left out. `*WaitPct` is the share of the job's time something waited for
CPU, memory or disk. `netTxMiB` is what the job sent out, which a cloud bills
as egress. `peakIops` counts bios before the kernel merges them, so it runs far
above what the volume serves; compare `peakDiskMiBps` and `ioWaitPct` with a
volume's limits instead.

`usage-report.mjs` gathers those lines from every job's log (GitHub keeps them
90 days) into one row per kind of job, with the memory tier it fits (largest
working set + 25%), and splits every host's paid time into running a job,
startup, between jobs, the tail before it stops, and slots that ran nothing:

```bash
GITHUB_TOKEN=… node scripts/runner-host/usage-report.mjs --repo owner/name --since 2026-09-29 \
  [--until …] [--label future-pay-ci] [--slots 2] [--idle-minutes 2]
```

### The week on one page

`daily-report.mjs` is what the daily CI-monitor routine runs: the last N UTC
days of merges, PR pushes, CI cost (account − Tax − Route 53 − a baseline,
with the AWS category breakdown and the tagged fleet cost beside it), cost per
merge and per push, per-job p50 / IO wait / disk MiB/s and the paid slot-time
split over a sampled window of hours (one log read per job, so a whole week of
whole days would spend a token's hourly allowance), every full suite
dispatched, the disk each region's launch template hands a host with the
default-version changes CloudTrail saw, and the readings that look wrong:

```bash
GITHUB_TOKEN=… node scripts/runner-host/daily-report.mjs --repo owner/name \
  [--days 7] [--until YYYY-MM-DD] [--window 14-17] [--regions …] [--template …] \
  [--budget 100] [--baseline 0.69] [--out dir] [--pdf]
```

It writes `report.json`, `report.html` and, with `--pdf`, `report.pdf` through
a headless Chromium, and prints one finding per line. Needs
`ce:GetCostAndUsage`, `ec2:DescribeLaunchTemplateVersions` and
`cloudtrail:LookupEvents`. Its cost per merge, suite and deploy reads the
fleet's usage ledger (FUT-5837) from CloudWatch Logs when it can, which
needs `logs:DescribeLogGroups`, `logs:StartQuery` and `logs:GetQueryResults`
on `/ci-runner/hosts` in each region, and a retention of at least 10 days
(the window's first day is 8 days back). Without them every day is sampled
from GitHub, and the report says why.

### What each workflow and lane costs, in USD

`fleet-cost.mjs` turns the same jobs into dollars. It rebuilds every host's
lifetime from the runner names, cuts each slot into running a job, startup,
between jobs, tail and never used, and spreads each UTC day and region's
**tagged** AWS cost over those paid slot-minutes. A job gets its own minutes at
that rate; the overhead kinds get theirs. AWS data comes in as the JSON the
`aws` CLI prints, so the script needs no SDK and runs with the operator's own
read-only credentials (`ce:GetCostAndUsage`, `ec2:DescribeSpotPriceHistory`):

```bash
GITHUB_TOKEN=… node scripts/runner-host/fleet-cost.mjs --repo owner/name \
  --since 2026-09-24 --until 2026-09-30 --costs ce-region.json \
  [--spot spot.json] [--untagged ce-untagged.json] [--lanes lanes.json] \
  [--label future-pay-ci] [--idle-minutes 2] [--margin-minutes 3] [--slots 2] \
  [--types m7a.2xlarge,…] [--cache .fleet-cost] [--csv out.csv] [--jobs jobs.json]
```

`--spot` takes one `describe-spot-price-history` answer, or a list of them
(one per region, merged with `jq -s '{SpotPriceHistory: map(.SpotPriceHistory[])}'`).
`--types` limits the bottom-up price to the fleet's own types. `--jobs` reads
a job list already fetched instead of the Actions API. The API is read slowly
(eight at a time). Once less than 40% of the token's allowance is left, the
script pauses until the allowance resets, so whatever else uses the token
(the scaler did) keeps its share.

- **The spread adds up to the tagged total by construction.** On its own it
  proves nothing. The check is the **bottom-up** cost: every host-hour at the
  mean spot price of the fleet's types in its zone, plus disk and address. The
  **gap** (tagged − bottom-up) holds what the jobs cannot show: hosts that never
  got a job, the on-demand fallback, images and snapshots, and the type mix.
- **A runner name is not a host.** Private addresses are recycled. Jobs on one
  name are split where their usage lines report different boots, or where the
  name sat idle past `--idle-minutes` + `--margin-minutes`.
- **Cost Explorer days are UTC** and the last day or two are incomplete; report
  complete days only.
- **The last section prints the all-in rate per job-minute** (tagged ÷ minutes
  running a job), which is what `cost-report.yml`'s `self_hosted` rate means,
  ready to paste as the caller's `runner-rates`. The same `--lanes` rules can
  be passed to `cost-report.yml` as `lane-rules`, so a lane means the same in
  the PR comment and in the daily report.

**Where:** anything that runs Ubuntu 24.04 with a public IPv4 and no
inbound ports. A dedicated server (Hetzner AX line or its server auction, OVH)
is far cheaper per core than a cloud VM. On DigitalOcean the equivalent droplet
costs more than the CI it replaces. Prices changed several times in 2026, so
check the current ones. **Budget: at most ~$60/month for the machine**, which
leaves room under $100 for the jobs that stay hosted (below).

## Install

**Prerequisites:** a dedicated Ubuntu 24.04 x86-64 machine, root, outbound
HTTPS to `github.com`, `api.github.com`, `*.actions.githubusercontent.com` and
the npm registry. No inbound port. The installer adds Docker, jq, openssl and
e2fsprogs.

1. **A credential that can register runners.** Prefer a **GitHub App**:
   *Org settings → Developer settings → GitHub Apps → New*, webhook off,
   **Repository permissions → Administration: Read and write**, nothing else.
   Install it on the one repository only and generate a private key. The
   supervisor mints a 9-minute JWT from that key and exchanges it for an
   installation token narrowed to `administration: write` on that repository.
   Neither ever reaches a job. A fine-grained PAT with the same permission
   also works (`CI_RUNNER_TOKEN`). For org-wide runners use *Organization
   permissions → Self-hosted runners: Read and write* and
   `CI_RUNNER_SCOPE=orgs/<org>`.
2. **On the machine**, as root:

   ```bash
   git clone https://github.com/12-apps/ci /opt/src/ci
   cd /opt/src/ci/scripts/runner-host
   CI_RUNNER_APP_ID=123456 CI_RUNNER_APP_KEY_FILE=/root/app.pem \
   CI_RUNNER_SCOPE=repos/12-apps/future-pay CI_RUNNER_LABELS=future-pay-ci \
   CI_RUNNER_DISK=60G ./install.sh 8
   shred -u /root/app.pem          # the installer keeps its own 0600 copy
   ```

   The install first proves the credential can manage runners on the scope,
   then builds the image and enables `ci-runner@1..8`. The runners show up
   under *Settings → Actions → Runners* as Idle.
3. **Flip the switch** in the repo: *Settings → Secrets and variables → Actions
   → Variables → New repository variable* `CI_RUNNER` = `future-pay-ci`.

Re-run `install.sh` at any time to change the slot count or limits, or to
rotate the credential. Values you leave out keep what is installed.

### Limits (per job)

| setting | default | what it does |
|---|---|---|
| `CI_RUNNER_MEMORY` | `auto`: 90% of RAM ÷ slots, read when each job starts | hard cap, swap included; the job is OOM-killed alone |
| `CI_RUNNER_PIN_CPUS` | `1` | slot N owns its own cores ÷ slots cores, and that is all it sees; `0` shares every core |
| `CI_RUNNER_CPUS` | unset | a CPU quota on top, for a host that shares cores |

Size a slot like the runner it replaces. future-pay's test lanes are tuned for GitHub's 4-vCPU, 16 GB runner (four vitest forks, FUT-801), so the fleet runs **two slots on an 8-vCPU, 32 GB host**. Three slots on 8 cores, each seeing all eight under a quota, ran three times the forks the cores could serve. Vitest's transform took 37 s instead of 11 s, a 20-second `findBy` timed out, and a Playwright web server missed its 180-second boot (future-pay #1978).
| `CI_RUNNER_DISK` | unbounded | the workspace and the job's Docker data on a fresh ext4 file of this size |
| `CI_RUNNER_JOB_TIMEOUT_MINUTES` | 360 | wall-clock cap from the moment a job starts; waiting for a job is not capped |

### Private npm packages

The token stays a GitHub **secret** and only lives in the job's environment.
future-pay maps `secrets.NPM_TOKEN` to `NODE_AUTH_TOKEN` and points
`NPM_CONFIG_USERCONFIG` at an `.npmrc` whose line is
`//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}`. The file holds the
variable reference, never the value; pnpm expands it in memory. Whatever a job
writes (npm config, caches, credentials) dies with its container.

### What a job no longer downloads

Every job used to fetch the same two things before doing any work: a Node
from GitHub (~4 s) and setup-node's pnpm cache (508 MB for future-pay, ~13 s,
and ~50 MB/s from Stockholm). Together that was about a tenth of the fleet's
job time. Both now come with the host:

- **Node in the tool cache.** The image carries the newest 26.x, 24.x, 22.x
  and 20.x under `/opt/hostedtoolcache` (`TOOLCACHE_NODE_MAJORS`), in
  `@actions/tool-cache`'s own layout, so `setup-node` finds `24` locally.
- **A warm pnpm store.** `prepare-golden.sh` with `PNPM_STORE_PACKAGES` runs
  `warm-pnpm-store.sh`, which fills `/var/lib/ci-runner/pnpm-store` from the
  job image, for pnpm 10 (`v10`) and pnpm 12 (`v11`, below). `supervisor.sh`
  mounts it into every job at `/opt/pnpm-store` with `npm_config_store_dir` and
  `pnpm_config_store_dir` pointing there; the slots share it, since pnpm's store
  is content-addressed and safe for concurrent installs. The package list comes
  from `pnpm-store-packages.mjs` over the consumer's lockfile, minus
  `@12-apps/*`, whose restricted packages need a token the image must not hold,
  so the job fetches those few itself.

A host's disk is read lazily from the image's snapshot: ~116 MiB/s the first
time a block is touched, measured on a fresh host (2026-09-25). So the store
is kept to what a linux-x64 runner installs — the list leaves out every other
platform's native binary, 2.9 GB of future-pay's 4.4 GB — and
`ci-runner-prewarm.service` reads it once, as soon as the first job container
has started, instead of in that job's `pnpm install`.

**The store is off by default (`deploy.sh` `PNPM_STORE=off`).** Measured on
future-pay's jobs on 2026-09-25, the mounted store made installs slower, not
faster: it is a different mount from the job's workspace, so pnpm copies every
file instead of hardlinking it, and the install took 30–61 s. A host with no
store and no cache downloaded all 1877 packages from npm into the job's own
store and installed them in 13.6 s. So with `CI_PNPM_STORE=warm` a job skips
setup-node's 508 MB cache and lets pnpm fetch from npm; the image keeps the
store for a layout that can hardlink it, and `PNPM_STORE=on` mounts it again.

setup-node's cache stands down only where the caller's repository variable
`CI_PNPM_STORE` is `warm`, which is set once the fleet's image has the store.
Deleting the variable restores the download everywhere. A package added after
the image was made is fetched from npm by the job, so the store only needs
refreshing to stay fast, not to stay correct.

**A slot keeps its own store (FUT-6459).** With the image's store off, every
job downloaded all ~1900 packages from npm, about 500 MB: 61% of the fleet's
inbound bytes on 2026-12-09, measured per host with nftables counters, and AWS
bills the ACKs of that download as egress. So a slot listed in
`CI_RUNNER_PNPM_KEEP_SLOTS` (default `1`; `all`, or empty for none) mounts one
host directory, `/var/lib/ci-runner/slot-<n>-work`, as the whole work folder,
with the store at `/home/runner/work/.pnpm-store` inside it. Store and
node_modules share that mount, so pnpm hardlinks instead of copying, which is
what made the image's store slow. The store outlives the job, and nothing else
does: the rest of the directory is removed before and after every job. A
store over `CI_RUNNER_PNPM_KEEP_MAX_MB` (16000) is emptied. The first job of a
slot downloads as before, and every later job on that host reuses what it
fetched. A per-job disk (`CI_RUNNER_DISK`) turns it off. Every slot keeps one
since 2026-12-11: slot 1 alone was the experiment's arm, and seeded from the
image it downloaded 34 packages a job against 2,117 for slot 2, installing in
19 s against 34 s (210 and 143 jobs).

**The image's store seeds it.** A host runs few jobs per slot before it stops
(2026-12-10: 48 slot-1 jobs on 34 hosts), so a store filled by the slot alone
cut only a third of the downloads; the jobs that reused it installed in 17 s
against 44 s. So `runner-image-refresh.yml` with `pnpm_store_lockfile` lists
the caller's lockfile (`pnpm-store-packages.mjs`, minus `@12-apps/state-api`, the one restricted package), and
`prepare-golden.sh` bakes those packages into `/var/lib/ci-runner/pnpm-store`.
A slot's empty store is `cp -al` of it (`CI_RUNNER_PNPM_SEED`): the same
filesystem, so nothing but pnpm 12's index (below) is copied, and the first job
on a host reuses it too.

**The image carries each slot's copy (FUT-8910).** Made at a host's first
start, the copy read every inode of the store from a disk that is slow on first
touch, while the prewarm read the same disk. On the main pool a fresh host's
first job waited a median of 62 s from registration to its first step
(2026-12-23), against 22 s before the store (2026-12-08). Those reads are the
likely cause, not one proven on a host. So:

- `prepare-golden.sh` makes the copy for each slot, at
  `/var/lib/ci-runner/slot-<n>-work/.pnpm-store`, through `supervisor.sh`'s
  `CI_RUNNER_SEED_ONLY=1`. It replaces the copy of the image before, and drops
  the copies of slots this image does not have. A copy that cannot be made
  fails the image build. The copies add folders and pnpm 12's index to the
  image, not package bytes.
- A slot with no copy makes its own before its first container, as before: an
  older image, more slots than the image was built with, a store emptied for its
  size, or a slot that was live (or about to restart) while its host was
  prepared by hand, whose folder is left alone.
- `slot-<n>.unused`, beside the work folder, marks a copy no container has had.
  The size limit skips it, because `du` reads every inode too. The marker goes
  once the slot's first container has started, so the limit holds from the end
  of that job on. A container that fails to start, or a reboot before the first
  one, leaves the marker and costs no walk.
- `ci-runner-prewarm.service` waits for `/run/ci-runner/container-started`,
  which the supervisor writes when the host's first job container has started.
  Nothing waits for the prewarm, so a late first job delays no boot, and a host
  that never starts a container never reads the store.

**Two pnpm majors, one set of files (FUT-9348).** pnpm 10 reads only
`<store>/v10` and pnpm 12 only `<store>/v11`, so the image carries both until
nothing in the fleet installs with pnpm 10:

- `warm-pnpm-store.sh` fills `v10`, hardlinks its files into `v11`, then runs
  pnpm 12's `store add` over the same list. A file has the same name and bytes in
  both, so pnpm 12 keeps the links and writes only its index and what `v10`
  lacks: about 110 MB more for 2,187 packages, where a second store is 2.7 GB
  (2026-12-28, on a dev container). It downloads the packages again, which
  lengthens the image build. Its last line says what `v11` added.
- A `v11` fill that fails, or leaves no index, stops `prepare-golden.sh` and says
  so, before an image is made.
- `PNPM_VERSION` (10) is the pnpm that fills first, as before.
  `PNPM_12_VERSION` is exact: the `packageManager` pin future-pay moves to pnpm 12
  with (FUT-9328). Nothing moves it here, and a newer pin needs no change while
  that pnpm still keeps its store in `v11`. One that does not finds no store in
  the image and downloads everything: change the script then.
- pnpm 12 keeps one SQLite index, `v11/index.db` with its `-wal` and `-shm`, and
  writes it in place. A hardlinked index would be one file under every slot, so
  `supervisor.sh` gives each slot's copy its own. If it cannot, no copy is made:
  the image build fails, and on a host the job downloads.
- pnpm 10 reads the folder from `npm_config_store_dir` and pnpm 12 from
  `pnpm_config_store_dir`; a job gets both.
- The prewarm and the size limit (`du`) see a file in `v10` and `v11` as one:
  its bytes are read from the disk, and counted, once. The prewarm reads the
  image's store, so not a slot's own index.

The copies are hardlinks: the slots of a host and the image's store share each
file, so a job that writes into a store file in place changes it for all of them
until the host ends. This was already so when the host made the copies.

**A slot keeps its checkouts' git objects too (FUT-6459).** With npm off the
wire, the checkout was most of what a host downloads: 146 MB a job on 7 hosts
(89 jobs, 2026-12-16), against 108 MB for a depth-1 fetch of future-pay and
194 MB for its history. So the work folder also keeps each checkout's `.git`
(`<repo>/<repo>/.git`, none of its tree) and the runner's `_actions` and
`_tool`. The `.git` is rebuilt, not kept whole (FUT-7169): only `objects/` (without
alternates), `shallow` and the remote refs move into a fresh one, with HEAD detached at
the commit it held and a config that names only `remote.origin.url`. The last job's
config, index, `info/` (sparse patterns), hooks, branches and worktrees go: a kept
non-cone sparse config made the next full checkout write a few paths of the old ref.
No git runs as root on a job's config; a HEAD or URL that does not parse, or a
symlink anywhere in what is used, drops the checkout, and the next job fetches whole. actions/checkout
finds the repository, cleans and resets it, and fetches only what the slot
lacks (a week-old `.git`: 19 MB instead of 108). A slot ran 2.84 jobs that
evening, so about two checkouts in three fetch next to nothing.
Kept checkouts over `CI_RUNNER_GIT_KEEP_MAX_MB` (6000) are dropped. It needs a
slot that keeps a store.

**FUT-7169.** The first version kept the `.git` whole, config and sparse patterns
included. A full checkout after a non-cone sparse one then wrote only the last
job's few paths, and other PRs failed for about 80 minutes. Its unit tests only
looked at which files survived. Now:
- each kept `.git` is rebuilt from its objects, `shallow` and remote refs, with
  a detached HEAD and a config that holds only the origin URL; one with a
  symlink, a bad HEAD or a bad URL is dropped;
- `kept-checkout-replay.test.mjs` runs actions/checkout's own command order,
  job after job on one slot with `work_reset` in between, and checks every
  job's tree against the commit (it fails on the first version);
- it came back as an experiment: `CI_RUNNER_GIT_KEEP_SLOTS` lists the slots
  that keep checkouts (`1`, `all`, or empty for none), and
  `CI_RUNNER_GIT_KEEP=0` turns it off everywhere. Slot 1 ran as the arm against
  slot 2 on the same hosts for ten hours (2,922 jobs): 1.1% failed jobs against
  2.9%, none on a checkout; checkout 33% and jobs 11% faster (same job names);
  73 MB of git per checkout against 175 MB. The default is now `all`.
- a partial clone (a sparse job's `--filter=blob:none` fetch) is never kept: its
  tip would be a "have" whose blobs never come, and every later fetch of that
  line would fail. The job after a sparse one starts fresh.

The cost measured on the arm: a rebuilt `.git` has no index, so checkout's
`reset --hard` writes the previous commit's whole tree before the new one
(future-pay: about 34,000 files, 327 MB). That can eat the time the smaller
fetch saves, so the verdict compared job time, not only bytes: jobs on the
arm were faster.

## The switch, and how to undo it

Every job in these reusable workflows says

```yaml
runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}
```

A called workflow reads `vars` from the **caller's** repository, so the
consumer's single variable moves every job. **Delete the variable and the next
run is back on GitHub's runners**, with no commit needed. If the machine goes
down, jobs queue (they do not fail) until it comes back or the variable is
removed.

## A light pool for short jobs

A plan, a verdict, Detect Changes or an upkeep probe runs for seconds and
installs nothing, yet on the fleet each one holds a 4-core, 14 GB slot of an
8-vCPU spot host, and a burst of them launches hosts that boot for ~3 minutes
to run a 20-second job (FUT-4536). A **light pool** is a second fleet for
exactly those jobs: the same image and the same scaler, deployed again under
its own label, on 2-vCPU, 8 GB hosts.

**What the jobs use**, from their `ci-runner-usage` lines on future-pay
(2026-11-05): the Unit, Integration and SPA E2E plans average 0.84–1.1 cores
with a working set of 0.67–1.5 GiB; Detect Changes 0.5–0.8 cores and 0.3 GiB;
the conflict probes and the commit-message enforcement under 1.1 cores and
0.63 GiB. A light host keeps the image's **two slots**, so each slot owns one
vCPU and ~3.6 GB (90% of 8 GB ÷ 2), and no slot unit changes.

**How it is made.** Nothing on the main fleet changes; every setting below is
optional and its absence is today's behaviour:

- `deploy.sh` with `HOST_LABELS=<light label>` writes the label over the
  image's `CI_RUNNER_LABELS` at boot, so a host from the main fleet's image
  registers for the light pool. Its own `FUNCTION_NAME`, launch template
  (`ci-runner-fleet-<light label>`), queue table, daily budget and spend
  parameter all follow from `RUNNER_LABEL`.
- `WEBHOOK_SECRET_PARAMETER=<SSM name>`: the scaler reads its webhook secret
  from an SSM SecureString at run time instead of carrying it in its
  configuration. The webhook is created by hand (below), so the secret is made
  once by its owner and is never stored in a deploy's checkout or the
  function's environment. A deploy still reads it once to sign its test ping,
  and that passes it to `openssl dgst -hmac` on a command line, as the main
  fleet's deploy already does with its secret file.
- Pruning keeps the image every OTHER fleet template launches, so the main
  fleet's deploy never deletes the image the light pool still runs.
- `refresh-image.sh` with `LIGHT_FUNCTION_NAME` (the workflow's
  `light_function_name`) deploys the new image to the light pool too, after
  the main fleet, with the light scaler's own live settings, and never touches
  its webhook (`CREATE_WEBHOOK=0`).
- The reusable workflows take `light-runner` and send only their short jobs
  to it (`.github/workflows/__tests__/light-runner.test.mjs` lists them);
  empty, every job runs where it runs today.

A second scaler means a second webhook, because each scaler has its own
function URL and acts only on its own label (`scale-light.test.mjs`).

### Turning it on (the owner, once)

Do these in order. Until step 7 no job moves, so every step can be checked
before the next. `future-pay-ci-light` and `ci-runner-scale-light` are the
names the consumer's variables expect; the region is the fleet's home region.

1. **Merge the engine change and let its release move `v2`**, then merge the
   consumer's. With the repository variables of steps 5 and 7 unset, the
   consumer's CI runs exactly where it ran before.
2. **Make the webhook secret** on your own machine, never in a chat or a log:

   ```bash
   umask 077; openssl rand -hex 32 | tr -d '\n' > ~/ci-runner-light-webhook-secret
   ```

3. **Store it in SSM**, in the fleet's home region, under this exact name:
   `/ci-runner/webhook-secret-future-pay-ci-light`. *AWS console → Systems
   Manager → Parameter Store → Create parameter*: Tier **Standard**, Type
   **SecureString**, KMS key `alias/aws/ssm`, Value: the file's contents. Or:

   ```bash
   aws ssm put-parameter --region us-east-1 --type SecureString \
     --name /ci-runner/webhook-secret-future-pay-ci-light \
     --value "file://$HOME/ci-runner-light-webhook-secret"
   ```

4. **Deploy the light scaler** from a checkout of `main`, with the account's
   admin profile. `AMI_ID` is what the main fleet launches now, and `REGIONS`
   its live regions:

   ```bash
   ami=$(aws ec2 describe-launch-template-versions --region us-east-1 --launch-template-name ci-runner-fleet-future-pay-ci \
     --versions '$Default' --query 'LaunchTemplateVersions[0].LaunchTemplateData.ImageId' --output text)
   regions=$(aws lambda get-function-configuration --region us-east-1 --function-name ci-runner-scale \
     --query Environment.Variables.REGIONS --output text)
   cd scripts/runner-host/wake
   AWS_REGION=us-east-1 REPOSITORY=12-apps/future-pay \
   RUNNER_LABEL=future-pay-ci-light FUNCTION_NAME=ci-runner-scale-light HOST_LABELS=future-pay-ci-light \
   WEBHOOK_SECRET_PARAMETER=/ci-runner/webhook-secret-future-pay-ci-light CREATE_WEBHOOK=0 \
   AMI_ID="$ami" REGIONS="$regions" \
   SUBNET_ID=<as the main fleet> SECURITY_GROUP_ID=<as the main fleet> INSTANCE_PROFILE_ARN=<as the main fleet> \
   INSTANCE_TYPES=m7a.large,m6a.large,m7i.large,m6i.large,r7a.large,r6a.large,r7i.large,r6i.large \
   SLOTS_PER_HOST=2 MAX_HOSTS=10 DAILY_BUDGET=4 DEGRADED_MAX_HOSTS=1 IDLE_MINUTES=5 ROOT_THROUGHPUT=125 \
     ./deploy.sh
   ```

   It ends with `Scaler: https://….lambda-url.us-east-1.on.aws/`; the signed
   ping it sends proves the function reads the secret. `IDLE_MINUTES=5` keeps a
   cheap host for the next burst (modelled: half the launches of 2 minutes for
   6% more host-hours); `ROOT_THROUGHPUT=125` is gp3's free baseline, which a
   job that installs nothing does not exceed. `MAX_HOSTS=10` is 20 vCPU on top
   of the main fleet's 240 against the account's spot vCPU quota (L-34B43A08):
   check the quota has room in every region in `REGIONS`.
5. **Create webhook #2.** *github.com/12-apps/future-pay → Settings → Webhooks
   → Add webhook*: Payload URL = the `Scaler:` URL from step 4, exactly
   (trailing slash included); Content type `application/json`; Secret = the
   same value as step 3; SSL verification on; *Let me select individual
   events* → **Workflow jobs** and **Workflow runs** only; Active. Its *Recent
   Deliveries* must show the ping answered `200` with `pong`. Then delete
   `~/ci-runner-light-webhook-secret`.
6. **Let the weekly refresh carry it.** Give the refresh role (README in
   `wake/`, "One-time setup") the same rights over `ci-runner-scale-light`
   (function and role), `ci-runner-fleet-future-pay-ci-light` (template),
   `ci-runner-queue-future-pay-ci-light` (table),
   `/ci-runner/spend-future-pay-ci-light` and the secret parameter of step 3
   (`ssm:GetParameter` with decryption) as it has over the main fleet's, then
   set the consumer's repository variable `CI_LIGHT_RUNNER_FUNCTION` =
   `ci-runner-scale-light`. Unset, a refresh redeploys the main fleet only and
   the light pool stays on its image until someone redeploys it.
7. **Flip the switch**: repository variable `CI_LIGHT_RUNNER` =
   `future-pay-ci-light`. The next run's short jobs queue for the light pool.
   **Delete the variable and they are back on the main fleet** with the next
   run, no commit needed; if the light pool is down, its jobs queue (they do
   not fail) until it is back or the variable is gone.

**Its own GitHub credential (optional).** The light scaler reads the token at
`TOKEN_PARAMETER` (default the main fleet's `/ci-runner/github-app-key`), and
its reads come out of that token's hourly allowance: about one runner listing
per delivery that evaluates, and one reconcile every 10 minutes. To keep the
main scaler's allowance whole, store a second token (same permissions:
*Administration* and *Actions* read and write) as another SecureString and
deploy the light scaler with `TOKEN_PARAMETER=<its name>`. The hosts still
mint their runners with the image's credential (`wake/README.md`, "The hosts'
credential").

**Reading it back.** `fleet-cost.mjs`, `usage-report.mjs` and
`daily-report.mjs` take `--label future-pay-ci-light` (and `--slots 2`) for
the light pool's own numbers. `cost-report.yml` prices every self-hosted job
at one rate, so its PR comment overstates a light job's cost.

## A medium pool

Between the light jobs and the heavy ones is a middle class (FUT-4944, the
"M" class, measured on future-pay on 2026-11-10/11): Gherkin, the RSC smoke,
Static Gates, Lint, Retry Gate, E2E Reliability, Page Load, the storefront
bundle budget, Request Waves, the image build. They average about two cores,
yet each holds a 4-core, 14 GB slot of the main fleet. A **medium pool** is a
third fleet for them, made the same way as the light pool: the same image and
the same scaler, deployed again under its own label, with **2 vCPU per slot**.

**The memory per slot is not set yet.** It is to be set from a memory-capped
measurement of the class (FUT-4944). The peaks read so far (Gherkin shards at
9.3 GiB of working set, Lint's p95 at 4.0 cores and 4.4 GiB) were taken in
slots capped at ~28,000 MiB, so they show what a job takes when memory is
effectively unlimited, not what it needs. The host type and the slots per host
follow from that number, so both stay parameters of the deploy
(`INSTANCE_TYPES`, `SLOTS_PER_HOST` and `HOST_SLOTS`): one slot on a 2-vCPU host
gives the slot 90% of the host's RAM, two slots on a 4-vCPU host give each 45%.

**How it is made.** Everything the light pool uses, plus one setting:

- `deploy.sh` with `HOST_LABELS=<medium label>`, its own `FUNCTION_NAME`
  (`ci-runner-scale-medium`), `WEBHOOK_SECRET_PARAMETER` and
  `CREATE_WEBHOOK=0`, exactly as in the light pool's steps.
- **`HOST_SLOTS=<n>`**, with `SLOTS_PER_HOST=<n>`, when the pool's slots per
  host differ from the image's. The image is built with the main fleet's two
  slot units; `HOST_SLOTS` writes the host's `CI_RUNNER_SLOTS` at
  boot, so the memory cap (`auto`, 90% of RAM / slots) and the pinned cores
  follow it, and `supervisor.sh` leaves a slot above the count down (it exits
  66, which the slot unit does not restart). `deploy.sh` refuses a
  `HOST_SLOTS` that differs from `SLOTS_PER_HOST`, the scaler's count. Unset,
  the user data is byte for byte what it was (`deploy-medium.test.mjs`).
  The unit's `RestartPreventExitStatus=66` arrives with the next image built
  from this checkout; on an older image the slot above the count retries
  every 30 seconds and still runs nothing.
- `refresh-image.sh` with `MEDIUM_FUNCTION_NAME` (the workflow's
  `medium_function_name`) deploys the new image to the medium pool too, after
  the main fleet and the light pool, with its own live settings, `HOST_SLOTS`
  included (`refresh-medium.test.mjs`).
- The reusable workflows take `medium-runner` and send only their M jobs to it
  (`.github/workflows/__tests__/medium-runner.test.mjs` lists them: Lint and
  Retry Gate, Static Gates and E2E Reliability, the Next.js prod smoke, Build
  image). The other M jobs are the consumer's own and are routed in its
  workflow. Empty, every job runs where it runs today.

**Turning it on** follows the light pool's steps 1 to 7 with `medium` for
`light` in every name (`future-pay-ci-medium`, `ci-runner-scale-medium`,
`/ci-runner/webhook-secret-future-pay-ci-medium`,
`ci-runner-fleet-future-pay-ci-medium`, `CI_MEDIUM_RUNNER_FUNCTION`,
`CI_MEDIUM_RUNNER`), and step 4's deploy with these settings:

```bash
RUNNER_LABEL=future-pay-ci-medium FUNCTION_NAME=ci-runner-scale-medium HOST_LABELS=future-pay-ci-medium \
WEBHOOK_SECRET_PARAMETER=/ci-runner/webhook-secret-future-pay-ci-medium CREATE_WEBHOOK=0 \
INSTANCE_TYPES=<from the capped measurement> SLOTS_PER_HOST=<n> HOST_SLOTS=<n> \
  ./deploy.sh   # with AWS_REGION, REPOSITORY, AMI_ID, REGIONS, the network and the caps as in the light pool's step 4
```

Pick `INSTANCE_TYPES` and `<n>` so that each slot gets 2 vCPU and at least the
memory the capped measurement sets: vCPU = 2 × n.

Measure it apart from the light pool: FUT-4944 waits for the light pool's
verdict (E-153) before the medium pool's first day, so the two are never
measured on the same day.

## An idle main slot takes light and medium jobs (FUT-6459)

A main-pool host works with one of its two slots empty for a good part of the
day: 22% of the main slot-hours on 2026-12-21/22, about 80 slot-hours. Light
jobs (median 11 s, p90 79 s) and medium jobs (median 26 s, p90 82 s) meanwhile
boot hosts of their own. So a main slot can offer their labels too, but only
while no main job is waiting: a light job must never hold the slot a main job
is queued for, or the main scaler boots a 2xlarge for it.

- `CI_RUNNER_SHARE_LABELS` (default empty: off) is the comma list of extra
  labels, e.g. `future-pay-ci-light,future-pay-ci-medium`.
- `CI_RUNNER_SHARE_SLOTS` (default `1`; `all`, or a comma list) is the slots
  that offer them. Slot 1 is the arm and slot 2 the control, as for kept
  checkouts.
- Before each registration an arm slot reads the queue the way the scaler does
  (`wake/github.mjs`, `queuedJobIds`): the queued and in-progress runs, then
  each run's latest jobs, stopping at the first queued job for its own label
  (the first of `CI_RUNNER_LABELS`). With a GitHub App it mints a second token
  narrowed to Actions: read; the registration token stays administration-only.
- It fails closed. An error, an answer that does not parse, more than
  `CI_RUNNER_SHARE_MAX_RUNS` (10) runs to read, or more than
  `CI_RUNNER_SHARE_CHECK_SECONDS` (5) for the whole read registers the normal
  labels. Each registration logs its decision in one `share:` line.
- The runner keeps its own label, so a main job queued after it registered
  still lands on it.
- `CI_RUNNER_SHARE_CHECK=0` skips the read and always offers the shared labels
  (the log line says `unchecked`). The run cap makes the checked variant a
  no-op in an ordinary hour: future-pay listed 15 queued and 13 in-progress
  runs on 2026-12-23 at 16:44 UTC. Unchecked, a main job may wait for a short
  light job on the slot, or the main scaler launches as usual, since a busy
  shared runner is not idle capacity. The default stays `1`.
- `CI_RUNNER_SHARE_CHECK=idle` makes the main slot the light and medium jobs'
  last resort (below).

**Only when no light or medium runner is idle (`idle`).** Unchecked, a light
job may land on a main host's slot 1 while a light host sits idle. A main job
arriving then finds that slot busy and the main scaler boots a 2xlarge for it,
while the cheap light host idles out: the job cost the dearest host instead of
the free one. With `idle`, a slot shares only while the share labels' pools
have no idle runner, and it asks GitHub nothing for it:

- Each light and medium scaler deployed with `PUBLISH_IDLE=1` writes the idle
  runners it saw to the SSM String `/ci-runner/<its label>/idle`
  (`wake/idle.mjs`): `{"idle": N, "by": {"<custom labels>": n}, "at": <epoch s>}`.
  It comes from the runners read every evaluation already makes
  (`github.mjs`, `idleSets`); the parameter is written when the value changes,
  or once it is 120 s old, at most once per evaluation. The 5-minute sweep,
  which on an empty queue evaluates nothing, then reads the runners for it
  alone: that read carries its ETag, and a 304 does not count against the
  App's rate limit, so it costs at most 12 billed requests an hour per pool,
  and none while the runners list does not change.
- Before each registration the arm slot reads every share label's parameter
  with one `aws ssm get-parameters` (one attempt, within
  `CI_RUNNER_SHARE_CHECK_SECONDS`, in `CI_RUNNER_REGION`). It shares only when
  each parameter exists, is at most `CI_RUNNER_SHARE_IDLE_MAX_AGE` (420 s: a
  sweep and its margin) old, and counts no idle runner without this host's own
  label. `by` is what tells a light host's runner from another main host's
  sharing one, which carries the light label too and is not a reason to hold
  back. A value written without `by` (too long for SSM) counts every idle
  runner: the slot shares less, never more.
- Missing, stale, unreadable, an error or the deadline: the normal labels. One
  `share:` line says which (`share: 1 idle future-pay-ci-light,future-pay-ci-medium
  runner(s) (seen 40s ago); ... takes future-pay-ci jobs only`).
- What a slot sees is up to a sweep old, and the decision lasts until the
  runner it registers takes a job. So a light host that came up after the
  last evaluation can still be missed; the value only errs that way for the
  minutes until the next one.
- Permissions: the scaler's role gets `ssm:PutParameter` on its one parameter
  (deploy.sh, with `PUBLISH_IDLE=1`); the hosts' role gets `ssm:GetParameters`
  on the share labels' parameters as the inline policy `share-idle` (deploy.sh,
  with `HOST_SHARE_CHECK=idle`; a role the deploy cannot change only warns,
  and the hosts then register their normal labels).
- `live-settings.mjs` carries `HOST_SHARE_CHECK=idle` (from the user data) and
  `PUBLISH_IDLE` (from the scaler's `IDLE_PARAMETER`), so a refresh keeps both.

The light and medium scalers count an online, not-busy runner with their label
as idle capacity (`idleRunners`), so a sharing main runner is idle light and
medium capacity there: their deficit falls and they launch less. The main
scaler still counts it as idle main capacity, as before. One idle shared runner
counts as idle in every scaler whose label it carries: when a main and a light
job queue together, one of them waits for that runner's next job, or for the
next evaluation (a `completed` delivery or the sweep) to launch.

**Setting it on the main pool only.** The hosts read `/etc/ci-runner/env`, and
the image is shared with the light and medium pools, so the switch is a deploy
setting of the main pool, not of the image: `wake/deploy.sh` with
`HOST_SHARE_LABELS` (and optionally `HOST_SHARE_SLOTS`, `HOST_SHARE_CHECK`:
`0`, `1` or `idle`)
writes one bootcmd line per setting into the launch template's user data,
which drops and appends the matching `CI_RUNNER_SHARE_*` line at boot. Unset,
the user data is byte for byte what it was. `live-settings.mjs` reads them
back, so an image refresh keeps them on the main pool and never passes them to
another pool. Off again: redeploy without them; a host that boots without the
lines registers as before.

**The arm.** One day on the main pool, slot 1 against slot 2 on the same hosts:
`HOST_SHARE_LABELS=future-pay-ci-light,future-pay-ci-medium HOST_SHARE_CHECK=0`
(`HOST_SHARE_SLOTS` unset: slot 1).
It is reverted if the main pool's queue p90 (against the days before) or main
job time on slot 1 (against slot 2, same job names) is worse by more than two
standard errors.

## A cpu pool

A main-fleet slot is 4 pinned cores with 90% of RAM over two slots: ~14 GB on
an m host, ~28 GB on an r host, whichever spot gives the scaler. Some jobs use
all four cores and very little memory: on future-pay PR #6500 (2026-12-04)
Unit Tests peaked at 2.8 GB, Integration Tests at 5.0 and Build at 5.6. On an
r host each of them holds a 28 GB slot. A **cpu
pool** keeps their four cores and gives them compute-sized memory instead:

- the same image and scaler, deployed again under its own label
  (`future-pay-ci-cpu`, `ci-runner-scale-cpu`), as in the medium pool's steps
  with `cpu` for `medium` in every name;
- `INSTANCE_TYPES` of 8-vCPU, 16 GB c types with **two** slots
  (`SLOTS_PER_HOST=2 HOST_SLOTS=2`): each slot owns 4 pinned cores and about
  7 GB. Two slots, not four on a 4xlarge: future-pay's E-020 ran four slots on
  a 16-vCPU host for a day and reverted it, short CPU-bound jobs 15-44% slower
  (four jobs sharing one disk and NIC) for 6% less per job-hour;
- `monorepo-tests.yml` takes `cpu-runner` and sends only Unit Tests,
  Integration Tests and Build to it (`.github/workflows/__tests__/cpu-runner.test.mjs`). Empty, every
  job runs where it runs today, so the input can land before the pool.
  `integration-runner` and `build-runner` route Integration Tests and Build
  apart from the others, for a caller that wants them on different slots.

```bash
RUNNER_LABEL=future-pay-ci-cpu FUNCTION_NAME=ci-runner-scale-cpu HOST_LABELS=future-pay-ci-cpu \
WEBHOOK_SECRET_PARAMETER=/ci-runner/webhook-secret-future-pay-ci-cpu CREATE_WEBHOOK=0 \
INSTANCE_TYPES=c7i.2xlarge,c6i.2xlarge,c7a.2xlarge,c6a.2xlarge SLOTS_PER_HOST=2 HOST_SLOTS=2 \
  ./deploy.sh   # with AWS_REGION, REPOSITORY, AMI_ID, REGIONS, the network and the caps as in the light pool's step 4
```

Then the consumer's variable (`CI_CPU_RUNNER=future-pay-ci-cpu`) turns it on,
and deleting the variable turns it off at once. A refresh redeploys the pool
with the new image when `runner-image-refresh.yml` gets `cpu_function_name`
(`CPU_FUNCTION_NAME` for `refresh-image.sh`), as for the medium pool.

## A memory pool

> **Deprecated (2026-12-02). Do not deploy it.** future-pay's owner ruled that
> a lane that needs a bigger machine is wrong: "if any damn lane needs 28 GB,
> that lane is wrong" (translated). A job over its slot is fixed in its
> program, its concurrency or what it loads, never by a bigger slot. The pool
> was never deployed, and future-pay removed its `CI_MEMORY_RUNNER` wiring.
> The full type check that motivated it now fits a 14.1 GB slot as two jobs
> (`type-check-legs`, #241). `monorepo-static.yml`'s `memory-runner` input stays
> for now: it is opt-in, empty by default, and has no effect unless a caller
> passes a label. No caller does. It will be removed in a later major. The
> section below is kept as the record of what was proposed.

One job outgrows the 4-core, ~14 GB slot: a large monorepo's full type check
(future-pay FUT-6047). On an m host (32 GB, two slots) every cold run of
future-pay's `Static / Type Check` off a pull request peaks at 100% of
`limitMiB` and about 1 in 15 is OOM-killed by the kernel (exit 137, no V8
heap error): web's `tsc` alone is 10.7 GB and turbo starts up to ten at once.
On an r host (64 GB, two slots of ~28 GB) the same job peaks at 15-19 GB and
nothing dies. The main fleet mixes m and r types and spot picks, so which one
a job gets is luck. A **memory pool** is a fleet made the same way as the
medium pool, whose only types are memory-sized:

- the same image and scaler, deployed again under its own label
  (`future-pay-ci-memory`, `ci-runner-scale-memory`), as in the medium pool's
  steps with `memory` for `medium` in every name;
- `INSTANCE_TYPES` of 4-vCPU, 32 GB r types (`r7a.xlarge,r6a.xlarge,r7i.xlarge,r6i.xlarge`)
  with `SLOTS_PER_HOST=1 HOST_SLOTS=1`: one slot of 4 pinned cores and 90% of
  32 GB, the shape of a main-fleet slot on an r host at half that host's price;
  AMD first with `SPOT_STRATEGY=capacity-optimized-prioritized TYPE_PRIORITY=r7a.xlarge,r6a.xlarge`
  as on the main fleet (FUT-4427);
- the reusable workflow `monorepo-static.yml` takes `memory-runner` and sends
  only Type Check to it (`.github/workflows/__tests__/memory-runner.test.mjs`).
  The caller chooses when, for example only off a pull request:
  `memory-runner: ${{ github.event_name != 'pull_request' && vars.CI_MEMORY_RUNNER || '' }}`.
  Empty, the job runs where it runs today, so the input can land before the pool.

```bash
RUNNER_LABEL=future-pay-ci-memory FUNCTION_NAME=ci-runner-scale-memory HOST_LABELS=future-pay-ci-memory \
WEBHOOK_SECRET_PARAMETER=/ci-runner/webhook-secret-future-pay-ci-memory CREATE_WEBHOOK=0 \
INSTANCE_TYPES=r7a.xlarge,r6a.xlarge,r7i.xlarge,r6i.xlarge SLOTS_PER_HOST=1 HOST_SLOTS=1 \
SPOT_STRATEGY=capacity-optimized-prioritized TYPE_PRIORITY=r7a.xlarge,r6a.xlarge \
  ./deploy.sh   # with AWS_REGION, REPOSITORY, AMI_ID, REGIONS, the network and the caps as in the light pool's step 4
```

Then the consumer's variable (`CI_MEMORY_RUNNER=future-pay-ci-memory`) turns
it on, and deleting the variable turns it off at once.

## What stays on GitHub's runners

(`expo-apk.yml`'s `apk` job moved to the fleet: the image carries the Android
SDK, NDK, CMake and ccache that a React Native release compiles with, pinned in
the Dockerfile's `ANDROID_PACKAGES`. Bump them when the app's react-native
does; a version missing here is still downloaded by Gradle, only slower.)

- Jobs that need Windows or macOS (a `matrix.os`), which this machine cannot
  provide.
- GitHub **Code Quality** / **CodeQL default setup** runs are dynamic workflows
  that ignore `CI_RUNNER`. Point them at the same label under *Settings → Code
  security → (Code Quality | CodeQL) → Runner type: Labeled runner*, or turn
  them off.

## Packages never change on a running host

A fleet host lives minutes, so it never patches itself. The weekly image
refresh is the patch cadence: `prepare-golden.sh` runs `apt full-upgrade`
while it builds the image, then removes `unattended-upgrades` and
`needrestart`, masks the apt timers, refreshes and then holds the snaps, and
disables the kit's own weekly image-rebuild timer (a fleet host never rebuilds
the runner image; the golden host did). Every launch template's user data
also masks the apt units and disables that timer at boot, in two separate
commands (`deploy.sh`), which covers a host booted from an image built before
this rule. Nothing on a running host installs, refreshes, rebuilds or restarts
a daemon; `install.sh` turns live-restore on with a docker reload, never a
restart.

Why (FUT-5281): from 2026-11-17, with a security release newer than the
image, every host upgraded libc about a minute after boot. needrestart then
restarted containerd and dockerd, and `Requires=docker.service` stopped both
runner slots, which removed their containers with the jobs inside. The host,
left idle, powered itself off. AWS records nothing for that, so the losses
looked like spot reclaims: 69 to 160 hosts a day.

Two more guards keep a daemon restart from costing a job, whatever triggers
it:
- **docker runs with `live-restore`** (`install.sh`), so a dockerd or
  containerd restart leaves the containers running;
- **the slot unit wants docker instead of requiring it**, and the supervisor
  waits up to `CI_RUNNER_DOCKER_GRACE_SECONDS` (180) for a daemon that does
  not answer, instead of reading that as a finished job; with docker down it
  does not register a runner at all, it waits.

## A github.com address that does not answer

On 2026-12-17 from 17:20 UTC (PROT-526), three github.com addresses stopped
answering every host in eu-north-1 while the others kept serving the same
hosts. DNS hands a job one address, so a job given a silent one hung 135 s in
git and failed, and a re-run passed or failed by luck. Before each job the slot
now connects to the address github.com resolves to; if it does not answer in
`CI_RUNNER_GITHUB_PROBE_S` (3) seconds, the job container gets
`--add-host github.com:<ip>` with the first of `CI_RUNNER_GITHUB_FALLBACK_IPS`
that answers, and the slot logs it. An address that answers is pinned the same
way: a job that checked out fine looked github.com up again 26 s later, got a
silent address and failed.
`CI_RUNNER_GITHUB_PIN=0` turns it off.

## Operating it

```bash
ci-runner-status                          # every slot: service, phase, job, PID, heartbeat, CPU/RAM/disk, last failure
ci-runner-status --json                   # same, for a probe (exit 1 when a slot is unhealthy)
journalctl -u 'ci-runner@*' -f            # registrations, job start/finish, failures
journalctl -t ci-runner-3 -f              # slot 3's runner output
touch /run/ci-runner/drain                # restart every slot once its job is done
systemctl restart 'ci-runner@*'           # KILLS running jobs; slots re-register
systemctl stop 'ci-runner@*'              # stop taking jobs (jobs queue on GitHub)
systemctl start ci-runner-image           # rebuild the image now (also weekly)
```

Logs go to journald, capped at 2 GB and 30 days
(`/etc/systemd/journald.conf.d/ci-runner.conf`), and a filtered part of them
to CloudWatch Logs ([Host logs after the host is
gone](#host-logs-after-the-host-is-gone)). Neither the logs nor the state
files ever hold a token: the JIT config reaches the container by environment
variable name, and the credential never leaves the host.

A failed, hung or killed job cannot leave a slot busy. The container is removed
on every path (done, failed, timeout, `systemctl stop`, a crash of the
supervisor on its next start), the per-job disk is unmounted and deleted, and
an offline runner the slot left behind is deregistered before it registers
again. A slot that is stopped while its runner waits for a job deregisters that
runner on the way out, so `systemctl stop` or a reboot leaves nothing offline
under Settings → Runners. Registration failures back off exponentially. After 8 in a row the
slot's process exits, systemd restarts it 30 s later, and `ci-runner-status`
shows the failure until it clears.

### Stopping when idle, starting on demand

With `CI_RUNNER_IDLE_MINUTES=20`, the host powers itself off after 20 minutes
without a job (`idle-stop.sh`, every minute from `ci-runner-idle.timer`), and
a GitHub webhook and a Lambda start it again when a job for it is queued
([wake/README.md](wake/README.md)). The stop never costs a job:
- Each slot's waiting runner is released through the API before its slot
  stops.
- GitHub refuses that for a runner it has just handed a job, and one refusal
  cancels the stop.

The default is `0` (never stop). Leave it there until the wake is in place,
or queued jobs wait for a person.

### Upgrading

```bash
cd /opt/src/ci && git pull && cd scripts/runner-host && ./install.sh   # scripts + image
systemctl start ci-runner-image                                         # image only
```

Neither interrupts a job. `install.sh` does not restart a running slot: it
touches `/run/ci-runner/drain`, and each slot finishes its job (or releases a
runner still waiting, at once), exits, and comes back on the new scripts. A new
image needs no drain: a waiting runner on the old image is released and
re-registered on the new one, and a running job keeps its image until it ends.
A waiting runner is released by deleting it through the API before its
container goes, and GitHub refuses that for a runner it has just handed a job,
so a release never races an assignment.

### Rotating or revoking the credential

- **Rotate an App key:** generate a new private key in the App's settings, run
  `CI_RUNNER_APP_KEY_FILE=/root/new.pem ./install.sh`, then delete the old
  key in the App's settings.
- **Rotate a fleet's App key:** put the new key in the SSM parameter the hosts
  read (`CI_RUNNER_APP_KEY_PARAMETER`); every host booted after that uses it.
  Delete the old key in the App's settings once the older hosts are gone and
  the scalers are redeployed (a running scaler keeps the key it read).
- **Rotate a PAT:** `CI_RUNNER_TOKEN=<new> ./install.sh`, then revoke the old one.
- **Revoke:** uninstall first (it deregisters the runners with the credential
  it still has), then delete the App installation or the PAT.

### Uninstall

```bash
sudo /opt/ci-runner/uninstall.sh
```

This stops every slot, deregisters this host's runners, removes the units,
images, per-job disks and state, and shreds the stored credential. Then delete
the `CI_RUNNER` repository variable, and CI is back on GitHub's runners.

## Host logs after the host is gone

A fleet host that dies takes its journal with it, and AWS records nothing for
a host that powers itself off, so a lost runner used to leave only "lost
communication with the server" (FUT-5281). While a host runs,
`ci-runner-logs.service` (`host-logs.py`) ships a filtered part of its journal
to CloudWatch Logs:

- **Where:** log group `/ci-runner/hosts` (`CI_RUNNER_LOG_GROUP`; `off` ships
  nothing) in the host's own region (eu-north-1, us-east-2, us-east-1), one
  stream per instance, named by its instance id (`i-0123456789abcdef0`).
  Kept **7 days**.
- **What:** kernel lines that kill or stall a job (the OOM killer, hung tasks,
  a full disk, I/O errors, lockups; not the veth and bridge chatter); every
  `ci-runner@N` slot's supervisor lines; each slot's runner output (journald
  tag `ci-runner-N`); the image, credential, prewarm and idle-stop units
  (without the idle timer's start and finish every minute); docker's and
  containerd's lifecycle as systemd tells it; the shutdown path (the power key,
  logind's "powering down", the shutdown targets); an EC2 spot interruption
  notice or rebalance recommendation, read from the instance metadata every
  poll; and, when a job ends with **no** result, the last 20 lines of the
  runner's newest `Runner_*` and `Worker_*` `_diag` file, which the supervisor
  copies out of the container before removing it.
- **How it gets there:** every 5 seconds the script reads the journal after
  its cursor (`/run/ci-runner-logs`, so a cursor never reaches an image) and
  sends what it kept with `PutLogEvents`, signed with the instance profile's
  credentials from IMDSv2. Python's standard library only: the Ubuntu image
  already has python3 for cloud-init, so the image gains no package, no apt
  repository and no agent, and [packages still never change on a running
  host](#packages-never-change-on-a-running-host). fluent-bit would have
  needed its own apt repository at every weekly build and a resident daemon
  of tens of MB for what is a few lines a minute.
- **The last lines are flushed.** systemd stops the shipper after every slot
  (`ci-runner@.service` is `After=ci-runner-logs.service`) and before the
  network (`After=network-online.target`). On SIGTERM it reads the journal
  once more, adds which shutdown job systemd has queued
  (`host-logs: stopping; shutdown job queued: poweroff.target`), and ships. A
  sudden death (a kernel panic, a reclaim that does not wait) loses at most
  the last 5 seconds.
- **No secret leaves the host.** The JIT config never reaches a log
  ([Operating it](#operating-it)), and every line is scrubbed of token shapes
  anyway (GitHub tokens, JWTs, AWS key ids, `token=`/`password=` values, any
  run of 64 or more base64 characters).
- **It never costs a job.** The slots only `Want` the shipper. It runs at
  `Nice=10` under `CPUQuota=10%` and `MemoryMax=96M`; an unreachable
  CloudWatch keeps up to 512 KiB of lines for the next poll. Off EC2 it exits
  0 and stays down.

**Reading it.** future-pay's `scripts/ci-runner-losses.mjs` reads the stream
of every lost runner's instance for itself and names a reason (OOM kill,
the host's own power-off, a spot notice). By hand:

```bash
aws logs get-log-events --region eu-north-1 --log-group-name /ci-runner/hosts \
  --log-stream-name i-0123456789abcdef0 --no-start-from-head --limit 100 \
  --query 'events[].[timestamp,message]' --output text
aws logs filter-log-events --region eu-north-1 --log-group-name /ci-runner/hosts \
  --filter-pattern '"Killed process"' --start-time $(date -d '-1 day' +%s000)
```

No stream for an instance means a host from an image older than this change,
or one that died before its first poll.

**What it costs.** CloudWatch bills ~US$0.50 per GB ingested, each event's
bytes plus 26. A busy host-hour (two slots, 18 jobs, every minute's timer and
veth noise) ships **15,080 bytes in 164 events**, measured by
`__tests__/host-logs.test.mjs` on a realistic journal; boot and shutdown add
about 2 KB a host. At about 150 host-hours and 500 boots a day that is ~3 MB,
**about US$0.002 a day** for the fleet (an estimate from the measured hour,
not a bill). The cost is also capped in the script, whatever a host logs:
repeats within 5 minutes are counted, not shipped; ordinary lines draw on
64 KiB per hour of journal time (`CI_RUNNER_LOGS_HOURLY_BYTES`) and the
critical ones (kernel, shutdown, spot, `_diag`) on 32 KiB a boot
(`CI_RUNNER_LOGS_CRITICAL_BYTES`). Forty hosts at that cap all day, with a
thousand boots, would ship ~91 MiB: under US$0.05 a day.

**Turning it on** needs nothing but the image: the log groups and the
instance profile's `ci-runner-host-logs` policy (CreateLogStream,
PutLogEvents, DescribeLogStreams on the three groups) exist, and the weekly
image refresh carries the unit to every host it launches.

## Security

- **The containers are `--privileged`.** A job's own dockerd needs that (the
  workflows use `services:`, `container:` and `docker build`). The host's
  Docker socket is **not** mounted. A privileged job can still do anything the
  machine can, which is why:
- **Only trusted code runs here.** The runners are registered to **one
  private repository**, whose pull requests come from people with write
  access. Keep *Settings → Actions → Fork pull request workflows* disabled
  (the default for private repositories). Never point a public repository, or
  one that runs fork PRs, at this machine.
- **The machine is dedicated.** Nothing else runs on it, and it holds no
  secret except the runner credential (root-only, 0600). A privileged job that
  sets out to can still read it, from the host or through the instance role:
  a GitHub App's key gives only the App's permissions where it is installed,
  but it does not expire, so replace it if a job is ever suspected.
- **Least privilege:** the App's installation token is scoped to runner
  administration on one repository and lives one hour.
- **Limitation:** jobs share the host kernel. This is container isolation, not
  VM isolation.
