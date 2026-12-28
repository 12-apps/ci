# The runner fleet: as many hosts as the queue needs, none when it is empty

EC2 bills by the second, so ten hosts for ten minutes cost what one host
costs for a hundred. Nothing needs to wait for a slot. The fleet grows to the
queue at once, and every host terminates itself when it goes idle.

```
GitHub ──workflow_job──▶ Lambda (scale.mjs) ──StartInstances──▶ stopped pool hosts (warm disks)
                              │                  └─RunInstances(template)──▶ the rest, fresh spot hosts
                              │  queued jobs − idle runners − booting slots
                              └─ launches carry an idempotent ClientToken
fresh host: boots from the AMI → token from SSM → 2 slots → idle 5 min → terminates
pool host:  starts → token from SSM → 2 slots → idle 5 min → stops (only its volume is billed)
```

- **Sizing.** Every `queued` or `completed` job for the fleet's label
  re-evaluates the fleet:
  - `launch = ceil((queued − idle runners − slots on hosts still booting) / slots per host)`
  - The result is capped at `MAX_HOSTS`.
  - Hosts still booting count as capacity, so a hundred deliveries in a burst launch what the queue needs, not a hundred hosts.
- **Settling (`SETTLE_SECONDS`, 30 in deploy.sh).** An evaluation that would launch first waits `SETTLE_SECONDS`, reads the queue again and launches only what is still missing. Most fleet jobs last under a minute, so a job queued with no free slot usually gets one within seconds: on 2026-10-02 the median queue wait was 3 s and the p90 39 s. Launching at once for it bought a host that booted for two minutes, ran a few short jobs and powered off: 798 hosts that day, a median 8 minutes of life, and 23% of the 181 billed hours outside any job. One evaluation settles at a time (a claim on the queue table); a delivery that arrives meanwhile returns, because the settling evaluation counts its job when it reads the queue again. Without the table the evaluation settles on its own. A job that does need a new host waits `SETTLE_SECONDS` longer for it. 0 launches at once.
- **GitHub allowance.** Counting the queue takes the queued and in-progress runs, each run's jobs and the runners: about fourteen requests a delivery. On 2026-09-28 that emptied the token's hourly allowance 12 to 30 minutes after each reset, and the scaler, answering 403 until the hour turned, was blind for 307 minutes of the day. The reads now carry the ETag of their last answer (`github.mjs`), and GitHub does not count a 304 against the allowance. Each delivery logs `github: <billed> billed, <free> free, <left> left`; a refusal names the allowance left and when it resets. ETags alone left the token spending ~230 requests a minute at the peak of 2026-09-29 (38% of reads were free), so a `completed` delivery, which brings no job and only re-reads the queue, is skipped when the same container read it under 15 s ago or when less than a fifth of the allowance is left; `queued` deliveries always read it. Then the queue stopped being read from the API at all: every delivery says which job it is and whether it was queued, started or finished, so `queue.mjs` keeps the waiting jobs in a DynamoDB table (`ci-runner-queue-<label>`, created by deploy.sh, TTL on `expires`) and counts it with no GitHub request. Once every 10 minutes one evaluation reads the API and makes the table agree, which repairs a delivery GitHub never retried. A `completed` delivery with an empty queue does nothing, and without the table (or when it fails) the scaler reads the API as before.
- **Slot size.** Two slots per 8-vCPU, 32 GB host. Each slot owns 4 cores (pinned, so that is also what `nproc` reports) and about 14 GB, the shape of the 4-vCPU, 16 GB GitHub runner that future-pay's lanes are tuned for. With three slots per host, each seeing all eight cores, vitest's transforms ran 3× slower, and a test and a Playwright web server timed out (future-pay #1978).
- **Warm pool (off by default).** A host launched from the AMI reads its disk from the snapshot on first touch: about 90 s to boot and another minute before its runner takes a job (2 min 45 s from queue to start, measured). `POOL_SIZE` hosts can be kept **stopped** instead, with disks that have booted before, and the scaler starts those before it launches anything; a pool host that cannot start is replaced by a fresh launch in the same evaluation. They are persistent spot requests whose poweroff stops rather than terminates, so while stopped they cost only their volumes (about US$10 a month each).

  It defaults to 0 because a pool host is one fixed type in one zone, which throws away what the fleet's spread buys. On its first day both pool hosts (m7a in us-east-1d) were stopped by AWS for lack of capacity, twice, each time mid-job (`Server.SpotInstanceShutdown`). Turn it on only with a type and zone whose spot capacity is steady.
- **Spot capacity.** Hosts are launched by one instant EC2 Fleet request that spans every type in `INSTANCE_TYPES` (five current-generation 8-vCPU, 32 GB x86 types) and every default subnet (one per zone). The `price-capacity-optimized` strategy puts them in the spot pools least likely to be reclaimed. On the first real burst, every host was a c7a in us-east-1d. That pool was out of capacity, and AWS reclaimed a host from it mid-job. When no spot pool at all has capacity (measured: all 25 refused at once on 2026-09-24 while seven jobs queued), the same position is launched on-demand; it terminates when idle like any other host.
- **One pool at a time.** At most `MAX_PER_POOL` (2) live hosts share a spot pool (type + zone); a pool at the cap is left out of a region's first request, and the region is then tried whole before the next (dearer) region: a crowded cheap pool beats an empty dear one (FUT-6459). Each host is its own request, so without the cap a burst lands wholly in whichever pool looks best that second: on 2026-09-24 seven went to m7i-flex in us-east-1b, and AWS reclaimed nine hosts from that pool. m7i-flex is no longer a default type.
- **Its own GitHub allowance (a GitHub App).** A personal token's 5,000 requests an hour are shared with everything else that person runs. Deployed with `APP_ID=<the App's id>`, the scaler reads GitHub as that App instead: `app-token.mjs` signs a JWT with the App's private key (an SSM SecureString, `APP_KEY_PARAMETER`, default `/ci-runner/github-app-private-key`, read once per container), looks up the repository's installation and mints an installation token narrowed to the repository. GitHub gives it an hour; the scaler mints the next one once ten minutes are left, so about one an hour, and logs `github: minted an installation token for App <id>, expires <time>`. A renewal that fails keeps the current token while it works; a 401 makes the next call mint afresh. The App needs **Actions: Read and write** (the queue, re-running jobs lost to a reclaimed host) and **Administration: Read** (the runners), installed on the repository. `TOKEN_PARAMETER`, the personal token, stays: the webhook step uses it (an App would need Webhooks: write for that one call a deploy). The hosts' credential is the image's: see the next point. A refresh carries `APP_ID` and `APP_KEY_PARAMETER` over from the live scaler (`live-settings.mjs`); a deploy without `APP_ID` takes the scaler back to the personal token, which is also the rollback. The light and medium pools are separate deploys: each moves to the App only when deployed with `APP_ID`, and then shares the installation's allowance.
- **The hosts' credential.** Hosts register their runners as the same App: `refresh-image.sh` builds the image with the main scaler's `GITHUB_APP_ID`, and every host reads the App's private key from `GITHUB_APP_KEY_PARAMETER` at boot (`ci-runner-credential.service`), into a 0600 file in memory (`/run`); the disk, and so the image, never holds the key. They read no personal token: on 2026-12-22 that token's hourly allowance ran out and no host could register, with every scaler already on the App (FUT-8091). It needs two things a build cannot give itself. The App needs **Administration: Read and write** (the scaler alone needs Read). The hosts' instance role (for the first fleet, `ci-runner-host`) needs `ssm:GetParameter` on that one parameter, in the home region: `{"Effect": "Allow", "Action": "ssm:GetParameter", "Resource": "arn:aws:ssm:<home region>:<account>:parameter/ci-runner/github-app-private-key"}`. With either missing, the golden host's install fails its credential check and the run stops before any image is made. A main scaler without `GITHUB_APP_ID` gets an image on the personal token, as before.
- **One pool first (`BUILD_ONLY=1`).** `refresh-image.sh` with `BUILD_ONLY=1` makes the image, checks a fresh host from it and stops: no template, scaler or setting changes. Copy the image to each region (`aws ec2 copy-image`), then give one pool's launch template a new default version with the new `ImageId`. New hosts take it and running hosts finish their jobs on the old one. Rolling back is setting the previous version as the default again. `PRUNE_IMAGES` runs only in a deploy, so the old image stays.
- **Several regions.** Hosts run in `REGIONS` (us-east-2, eu-north-1, us-east-1 by default), ordered by live price, not by their position in the list. deploy.sh copies the AMI into each region under the same name and gives it a launch template of the same name. Spot prices and reclaims follow the local working day: at 17h UTC on 2026-09-24, an m7a.2xlarge cost about half as much in Ohio or Stockholm as in Virginia. Before a launch, the scaler reads AWS's spot placement score for each region, cached for five minutes. It tries the regions cheapest first by the live median spot price of their offered pools (cached ten minutes), demoting only a region scored 1–3, and moves to the next region when one has no capacity or no quota left. Only when spot is full everywhere does it fall back to on-demand, and then only in regions whose spot was merely full. A host in any region reads its token from the home region's SSM, so the image and the kit are the same everywhere.
- **Old images are deleted.** Every deploy leaves an image and its regional copies behind, each a 72 GB snapshot billed by the month, and us-east-1 held seven by 2026-09-25. After a successful deploy, `deploy.sh` deletes each region's older `ci-runner-<label>-*` images with their snapshots. It keeps the last two distinct images the launch template launched (the one in use and the rollback, by template history rather than date), any image a live host runs on, the newest, and any copy still in flight (`prune-images.mjs`). `PRUNE_IMAGES=0` skips it. It needs `ec2:DeregisterImage` and `ec2:DeleteSnapshot`; without them it warns and the deploy still succeeds.
- **Re-running what a reclaim took (`MAX_ATTEMPTS` 3; the daily run 6).** When a run ends as a failure with a job that lost its host (a failed job with a step left unfinished), the scaler re-runs its failed jobs. A pull request run gets 3 attempts, re-run at once. The daily run, a `schedule` or `workflow_dispatch` run on the default branch, has nobody to press "re-run" and stays red for a day, so it gets 6 attempts: 5 re-runs, waiting 0, 5, 10, 20 and 40 minutes (`DAILY_BACKOFF_MINUTES`), because reclaims come in waves. A wait is an `r#<run>#<attempt>` item in the queue table, and the 5-minute sweep makes the re-run once its time has come, after the sweep's own launches. It leases the item first (a conditional update, `RECOVERY_LEASE_SECONDS`), so two sweeps never re-run it twice and an invocation that dies leaves it to the next sweep, and it re-runs only if the run is still on that attempt. The item is deleted once done; an error keeps it for the next sweep, up to `RECOVERY_TRIES` (12) tries or its 6 h expiry, and a 4xx other than 403/429 gives it up at once. GitHub calls time out after 20 s. A GitHub error while reading the lost jobs or re-running goes to the table too, for the next sweep, on any run: GitHub never redelivers a `workflow_run` the function failed, and on 2026-12-11 one 502 cost the daily run its third attempt (FUT-6806). Without the table, every re-run is made at once, as before.
- **Which spot pool.** Launches ask for `SPOT_STRATEGY` (`capacity-optimized`): the pool with the most spare capacity, not the cheapest. With `price-capacity-optimized`, 41 jobs were lost to reclaims on 2026-09-24, and the hosts were reclaimed a median 7 minutes after launch: a burst of twenty lands in pools at the edge of their capacity. Every sweep logs the hosts AWS took back as `reclaimed: <id> <type>@<zone> (<region>) after N min`, so the reclaim rate per pool can be read back from the logs.
- **Which types first (`TYPE_PRIORITY`, unset).** With `SPOT_STRATEGY=capacity-optimized-prioritized`, every spot override of a launch carries a `Priority` (0 highest) from `TYPE_PRIORITY`, a comma list of `INSTANCE_TYPES` most preferred first; the types it does not list follow in `INSTANCE_TYPES` order, so no pool leaves the request (`prioritized`, scale.mjs). AWS still optimizes for capacity first and honours the order on a best-effort basis. Over 2026-10-12..11-11 the Intel pools (m7i, r7i, m6i) were reclaimed 25-41 times per 100 host-hours and the AMD pools (r7a, m7a) 3-8, but dropping the Intel types would leave eu-north-1 with 9 spot pools instead of 15 and push jobs to us-east at about twice the price: so AMD first, Intel as the fallback (FUT-4427). With any other strategy, or `TYPE_PRIORITY` unset, the request is byte for byte what it was and the scaler's environment holds no `TYPE_PRIORITY`. deploy.sh refuses a type that is not in `INSTANCE_TYPES`, and a refresh carries the live value over and names it in its deploy line, so a trial is ended by deploying it unset, never by waiting.
- **Daily budget.** The scaler bills its own hosts as it goes (budget.mjs), because AWS's billing data arrives hours late. Every evaluation, at most every 30 s, sweeps the hosts of all regions and charges each by the second: the spot price of its pool, or on-demand, plus $0.025/h for its disk (3000 IOPS, 250 MB/s) and public IPv4. The day's total is kept in the SSM parameter `/ci-runner/spend-<label>`. Once it reaches `DAILY_BUDGET` ($10), the fleet shrinks to `DEGRADED_MAX_HOSTS` (2) spot hosts with no on-demand fallback: jobs still run, but queue longer, until local midnight (`BUDGET_UTC_OFFSET`, -3). Hosts already up finish their jobs and are not stopped early. The crossing POSTs `{"text": …}` once to the hook stored in `/ci-runner/budget-alert`, a JSON SecureString `{"url", "headers"}` such as an agent routine's API trigger. `aws lambda invoke --payload '{"budget":"status"}'` returns the day's spend, and `{"budget":"test-alert"}` fires the hook.

- **A second, light fleet.** The same scaler, deployed again under its own label, function, template, queue table, budget and webhook, launches the same image on 2-vCPU hosts for the short jobs (`HOST_LABELS`, `WEBHOOK_SECRET_PARAMETER`; [../README.md](../README.md), "A light pool for short jobs"). Each scaler acts on its own label only.

## Refreshing the image

Hosts live minutes and never update themselves, so every host runs the GitHub runner, Node and OS packages its image was built with, and GitHub stops accepting a runner that falls too far behind its latest release. `.github/workflows/runner-image-refresh.yml` is a **reusable** workflow that rebuilds the image by running `refresh-image.sh`:

1. A golden host from the image the fleet launches now, updated to the `ci_ref` commit and prepared by `prepare-golden.sh`, then imaged.
2. A **fresh** host from the new image, checked before anything ships: the runner image, its runner binary, Node in the tool cache and the slot units. A failure stops here and deploys nothing.
3. `deploy.sh` with the new `AMI_ID` and the fleet's **live** settings (`live-settings.mjs`): budget, regions, types, caps, the spot strategy and its `TYPE_PRIORITY`, idle minutes, the settle, the pnpm store switch and the webhook secret are read from the scaler and the launch template, plus the warm pool's size (counted from its hosts) and the root volume's IOPS and throughput (from the template), so a refresh changes the image and nothing else. The settings are read first, and a fleet that does not say its budget or regions stops the run before anything is launched. The deploy copies the image to every region and prunes the old ones.

- **No runner is registered.** The smoke host's user data blanks the token parameter. The golden host must keep the live one (the image carries it), so a runtime drop-in under `/run`, which the image does not capture, holds its slots and idle timer while `install.sh` runs.
- **Every host is terminated,** by the script's exit trap. A terminate that fails is logged and fails the run. A cancelled or timed-out job is SIGKILLed before any trap runs, so the workflow's last step (`if: always()`) terminates every instance tagged `ci-runner-refresh=<run id>`.
- **The settle can be changed here, and only here.** `settle_seconds` (refresh-image.sh `SETTLE_OVERRIDE`) replaces the live `SETTLE_SECONDS` for this deploy and every later refresh, which carries it over; empty keeps it. A whole number from 0 to 90: the scaler sleeps it inside a 120 s invocation. Going back means dispatching the old value.
- **Regions are the live ones.** `REGIONS` is the list the last deploy left live, so a region that dropped out on a failed copy stays out until a deploy puts it back.
- **A clean base, to shrink the image.** By default the golden host starts from the image the fleet runs now, so every refresh inherits every block the previous images ever wrote: EBS takes no discard, `fstrim` gives nothing back, and the snapshot only grows (on 2026-09-29 hosts used ~27 GB of a 116 GB root; the snapshot was 76 GB). With `golden_base: ubuntu` and `root_gb: <GiB>` the golden starts from Canonical's newest Ubuntu 24.04 on a root of that size, clones the kit, installs the aws CLI and takes the fleet's scope and label from the scaler, then continues as usual; `deploy.sh` launches the fleet at the new image's size. Size `root_gb` from the busiest hosts' `df /`, with room to spare: a full disk fails a job. `root_gb` is refused without `ubuntu`, since a volume cannot be smaller than its snapshot.
- **Nothing defaults to a fleet.** `refresh-image.sh` and `deploy.sh` stop at once without `AWS_REGION`, `RUNNER_LABEL` and `FUNCTION_NAME` (and `deploy.sh` without `REPOSITORY`). Each names one fleet, and a default would let a caller that forgot one rebuild somebody else's. A scaler whose `RUNNER_LABEL` is not the one asked for stops the run before anything launches.

### Why the consumer runs it

The fleet, its AWS account and its role belong to the consumer, and so do the run's logs: they name the account, the fleet's subnets and regions, and the scaler's public URL. In this repository, which is public, every run would publish them. So this repository ships the workflow and the consumer schedules it from its own, private, repository:

```yaml
name: Runner image refresh
on:
  schedule:
    - cron: '17 6 * * 1'   # Mondays 06:17 UTC
  workflow_dispatch:
permissions:
  contents: read
jobs:
  refresh:
    if: vars.CI_RUNNER_AWS_ROLE != ''
    permissions:
      contents: read
      id-token: write
    uses: 12-apps/ci/.github/workflows/runner-image-refresh.yml@v2
    with:
      ci_ref: v2                       # the same ref as the `uses:` line
      aws_region: us-east-1
      expected_account: '123456789012'
      role_arn: ${{ vars.CI_RUNNER_AWS_ROLE }}
      runner_label: my-repo-ci
      function_name: ci-runner-scale
      subnet_id: ${{ vars.CI_RUNNER_SUBNET_ID }}
      security_group_id: ${{ vars.CI_RUNNER_SECURITY_GROUP_ID }}
      instance_profile_arn: ${{ vars.CI_RUNNER_INSTANCE_PROFILE }}
```

### One-time setup (an account admin)

1. **IAM → Identity providers → Add provider**: OpenID Connect, URL `https://token.actions.githubusercontent.com`, audience `sts.amazonaws.com` (skip if it exists).
2. **IAM → Roles → Create role → Custom trust policy**, set **Maximum session duration to 3 hours** (the workflow asks for 3; a run is ~1 h, and a slow copy to three regions can double it), then attach the same permissions the fleet's provisioning user has (for the first fleet, the managed `ci-runner-fleet-deploy` policy and the `ci-runner-provisioner` user's inline policies, `delete-images` included). `<owner>/<repo>` is the CONSUMER, the repository whose workflow calls this one:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Principal": { "Federated": "arn:aws:iam::<account>:oidc-provider/token.actions.githubusercontent.com" },
       "Action": "sts:AssumeRoleWithWebIdentity",
       "Condition": {
         "StringEquals": {
           "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
           "token.actions.githubusercontent.com:sub": "repo:<owner>/<repo>:environment:runner-image"
         },
         "StringLike": {
           "token.actions.githubusercontent.com:job_workflow_ref": "12-apps/ci/.github/workflows/runner-image-refresh.yml@refs/tags/v*"
         }
       }
     }]
   }
   ```

   The role can change IAM, Lambda and EC2, so the `sub` names a deployment environment rather than a branch: a `ref:refs/heads/main` subject would let ANY workflow on the consumer's `main` with `id-token: write` assume it. `job_workflow_ref` narrows it further, to this workflow at a released tag, so a job in the consumer that declares the environment but runs its own steps is refused too.
3. **Consumer → Settings → Environments → New environment → `runner-image`**, BEFORE step 4: **Deployment branches → Selected branches → `main`**, so a job on another branch that declares the environment is refused before it gets a token. Do not let the first run create it: GitHub creates a missing environment with no branch rule at all.
4. **Consumer → Settings → Variables → Actions**: `CI_RUNNER_AWS_ROLE` (the role ARN), `CI_RUNNER_SUBNET_ID`, `CI_RUNNER_SECURITY_GROUP_ID`, `CI_RUNNER_INSTANCE_PROFILE` (the values deploy.sh was last run with). Until `CI_RUNNER_AWS_ROLE` exists, the caller's `if:` skips the job.
