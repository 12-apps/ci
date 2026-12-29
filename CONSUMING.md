# Consuming the CD framework

For the opt-in AWS single-controller adapter, see the [AWS deployment contract](scripts/deploy/AWS.md).
It consumes a prebuilt ECR digest and app-owned CloudFormation, is called directly
(`deploy-aws.yml`, not through `cd.yml`), and is disabled unless `ENABLE_DEPLOY_AWS=true`. Before release,
pin the tested feature commit; the existing major tag does not contain new files.

A repo opts in by adding one caller workflow plus the per-repo config the engine
discovers. Everything vendor-specific (descriptors, compose files, secrets,
feature flags) stays in the consumer; the pipeline logic lives in `12-apps/ci`.

> **Pin `@v2`.** It is the supported major and the only one this repo still
> advances. `v1` is **frozen** — it still exists and still resolves, so nothing
> pinned to it breaks, but it receives nothing new. Every example below used to
> say `@v1`; if you copied one, migrating is a one-line change per call site and
> the two tags resolve to the same commit as of the freeze, so a green CI run is
> the whole proof. Background: **Versioning** in the [README](./README.md).

## 1. One-time org access (done once per `12-apps/ci`)

The `12-apps/ci` repo must allow other org repos to use its reusable workflows
and actions: **Settings → Actions → General → Access → "Accessible from
repositories in the 12-apps organization"** (or via API,
`PUT /repos/12-apps/ci/actions/permissions/access` `{ "access_level": "organization" }`).

## 2. Caller workflow — `.github/workflows/cd.yml`

```yaml
name: CD
on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      target:
        type: choice
        default: all
        options: [all, digitalocean, cloudflare]
      action:
        type: choice
        default: deploy
        options: [deploy, provision, destroy]

# The reusable workflow can never exceed these — grant the union it needs.
permissions:
  contents: read
  actions: write     # Cloudflare adapter dispatches post-cd
  packages: write    # build-images pushes to GHCR; reuse-images retags in it

jobs:
  cd:
    uses: 12-apps/ci/.github/workflows/cd.yml@v2
    with:
      target: ${{ inputs.target || 'all' }}
      action: ${{ inputs.action || 'deploy' }}
    secrets: inherit
```

### Image reuse on merge (nothing to configure)

`cd.yml` rebuilds only the container images a commit actually affects and
**retags** the rest from the previous commit's manifest, so the deploy still finds
every `<ref>:<sha>` tag it pulls. Affectedness comes from `turbo ls --affected`
between `github.event.before` and `github.sha`, mapped to images by the
descriptor's *directory* — see `.github/deploy/README.md` for the details and the
`turbo --affected`-on-push trap this deliberately avoids.

On by default; it needs nothing from the consumer beyond what a turborepo already
has. A repo with no `turbo.json`, no descriptors, or a range the planner cannot
resolve just rebuilds everything — the planner fails open on every ambiguity and
logs which path it took and why.

To force a full rebuild of every image (re-seeding the registry, or ruling out a
selection bug):

```yaml
    with:
      reuse_unaffected_images: false
```

#### The layer cache on a self-hosted runner (`build_cache`)

Image builds read and write the GitHub Actions layer cache (`mode=max`, every
stage) by default. On GitHub's runners that is free. On a self-hosted runner
in a cloud, every layer the cache lacks is **uploaded**, and the host pays for
what it sends. future-pay's fleet (2026-09-28) sent 0.5-2.2 GB per image on
every deploy that changed the lockfile and spent 80-340 s per image writing
it, to save a `pnpm install` that took 9-24 s on the same hosts.

```yaml
    with:
      build_cache: none   # gha (default) | read | none
```

`read` keeps using an existing cache and never writes one; `none` builds from
scratch. Any other value fails the build job before it builds.

#### At most one deploy every X minutes (`cd-gate`, `base_sha`)

A push-triggered CD builds and rolls out on every merge. To keep deploys at
least X minutes apart while still shipping every merge, put the gate in front
of the engine and give it a cancelling concurrency group:

```yaml
on:
  push: { branches: [main] }
  workflow_dispatch: {}
env:
  DEPLOY_EVERY_MINUTES: 30          # X
jobs:
  gate:
    runs-on: ubuntu-latest
    timeout-minutes: 60             # must exceed X
    permissions: { actions: read }
    concurrency: { group: cd-gate, cancel-in-progress: true }
    outputs:
      base_sha: ${{ steps.g.outputs.base_sha }}
    steps:
      - id: g
        uses: 12-apps/ci/.github/actions/cd-gate@v2
        with:
          min_interval_minutes: ${{ env.DEPLOY_EVERY_MINUTES }}
  cd:
    needs: gate
    concurrency: { group: cd-deploy, cancel-in-progress: false }
    uses: 12-apps/ci/.github/workflows/cd.yml@v2
    with:
      base_sha: ${{ needs.gate.outputs.base_sha }}
```

- **How the gate paces deploys:** it waits until X minutes have passed since the last deploy attempt started, meaning its `Discover targets` started, whether or not it is still running. Then it deploys.
- **Bursts of merges:** a newer merge cancels a gate that is still waiting. A burst becomes one deploy of the newest commit, and the last merge of a burst always ships. A deploy that is building is never cancelled.
- **Manual runs:** a manual dispatch never waits.
- **Hours apart (`when_recent: skip`):** for an interval of hours, pass `when_recent: skip`. A push inside the interval then answers `deploy=false` at once instead of holding a runner for the rest of the window (on a self-hosted fleet, that can keep a whole host up overnight, and a job timeout can cut the wait short). The first merge after the interval deploys everything before it. Merges after the day's last deploy ship with the next merge past the window, or with a manual dispatch.

  ```yaml
  env:
    DEPLOY_EVERY_MINUTES: 360       # about four deploys a day
  jobs:
    gate:
      # …as above, minus the long timeout: a skipping gate never waits
      steps:
        - id: g
          uses: 12-apps/ci/.github/actions/cd-gate@v2
          with:
            min_interval_minutes: ${{ env.DEPLOY_EVERY_MINUTES }}
            when_recent: skip
    cd:
      needs: gate
      if: needs.gate.outputs.deploy == 'true'
  ```

**Why not a `schedule`?** GitHub started future-pay's daily crons 3-7.5 hours late on every day of 2026-09-15..28, so a cron is no clock for "every X minutes". Push events arrive on time. Without `min_interval_minutes` the gate still supports a scheduled caller: it deploys only when the branch moved since the last attempt.

**`base_sha`** is the last successfully deployed commit. The image-reuse planner diffs against it and copies its tags. Empty means a full rebuild, which is also what the gate answers when it cannot read the run history.

#### Root-level build inputs (`global_build_inputs`)

One case needs naming because turbo cannot see it. turbo attributes a change to
the package that **contains** it, so a **root-level** file belongs to no package
and a root-only commit reports *zero* affected packages. For `.github/**` and
`scripts/**` that is correct, and it is the saving. For a root file that is in the
Docker build context it is not: if your Dockerfiles `COPY . .` into a
`turbo prune` stage — the shape this framework expects — then `.npmrc`,
`patches/**` and friends *are* in every image's context. An `.npmrc`-only commit
would otherwise retag every image and the new `.npmrc` would never reach a build:
green CD, green deploy, green post-CD smoke tests, all running the previous
commit's binaries under the new sha.

The planner therefore fails open on a change to any **global build input**, with a
`::notice::` naming the file. The default list needs nothing from you:

```
.npmrc pnpm-lock.yaml pnpm-workspace.yaml turbo.json turbo.jsonc package.json patches/
```

Extend it if your repo has other root-level files in the build context (a root
`Makefile`, a `docker/` directory, a shared `tsconfig.base.json`, …):

```yaml
    with:
      global_build_inputs: >-
        .npmrc pnpm-lock.yaml pnpm-workspace.yaml turbo.json turbo.jsonc
        package.json patches/ tsconfig.base.json docker/
```

A trailing `/` is a root-anchored directory prefix; anything else is an exact
root-relative path — so a nested `packages/foo/package.json` does **not** trigger
it (turbo already attributes that to its own package). A value **replaces** the
default rather than adding to it, which is why the example repeats the default
entries. Entries are whitespace-separated, and a literal block scalar (`|`, one
line per group) is honoured in full exactly like the folded `>-` above — newlines
count as separators, not terminators. An empty or whitespace-only value falls back
to the default with a `::warning::` — the gate cannot be switched off by emptying
the list. The effective entry list is echoed as a `::notice::` on **every** run,
fired or not, so a narrowed or mistyped list is visible in the log.

**A path only ONE image depends on belongs to that image, not to this list.**
Every entry here rebuilds every image. When one app's build reads another
app's source (a docs site that generates a catalogue from the API's route
tree, say), declare those paths as that image's own `inputs` in its
`deploy/config.json` build block, with the same syntax: a trailing `/` is a
root-anchored directory prefix, anything else an exact path.

```json
{ "provider": "digitalocean",
  "build": { "type": "container", "image": "docs", "dockerfile": "apps/docs/Dockerfile",
             "inputs": ["apps/web/app/", "apps/web/lib/mcp/"] } }
```

A change under them rebuilds that image and whatever turbo reports affected,
and every other image is reused. Declared in the global list instead, the same
two paths rebuilt all seven of future-pay's images on nearly every deploy,
because nearly every change touches an API route.

**Also worth doing on your side:** declare `globalDependencies` in your own
`turbo.json` for the same files. That is the more complete fix — it corrects
affectedness for *every* turbo consumer (`turbo run`, remote cache, your own CI
filters), not just this planner. It is deliberately *not* what the gate above
relies on: that would put this engine's safety in a file the engine neither owns
nor can verify, and a consumer that never sets it would get silent staleness with
no warning. Doing both is fine — correct `globalDependencies` just makes the gate
fire redundantly at worst.

## 3. Per-app descriptor — `apps/<app>/deploy/config.json`

```jsonc
{
  "name": "web",
  "targets": [
    { "provider": "digitalocean",
      "build": { "type": "container", "image": "web", "dockerfile": "apps/web/Dockerfile",
                 "target": "runner", "cache": "web", "role": "runner" } }
  ]
}
```

`build.type` is `container` (→ GHCR image, DigitalOcean), `static` (→ Cloudflare
Pages, or Workers static assets with `deploy.worker`), or `worker` (→ Cloudflare
Workers; a bare `wrangler.toml` is auto-discovered too). See
`.github/deploy/README.md` for the full schema.

### A static app on Cloudflare Workers static assets

A `static` target whose `deploy` names a `worker` ships as an assets-only Worker
(`wrangler deploy` with an `assets` directory; wrangler pinned to an exact
version in `deploy-cloudflare.yml`) instead of a Pages project. Without
`deploy.worker` it stays on Pages, exactly as before.

```jsonc
{ "name": "admin", "targets": [
  { "provider": "cloudflare",
    "build": { "type": "static", "command": "pnpm --filter admin build",
               "outputPath": "apps/admin/dist",
               "headers": "apps/admin/deploy/_headers" },      // optional
    "deploy": { "worker": {
      "name": "admin",                                         // default: the app name
      "pathPrefix": "admin",                                   // served below /admin/; default: the root
      "notFoundHandling": "single-page-application",           // none (default) | 404-page | single-page-application
      "htmlHandling": "auto-trailing-slash",                   // the default
      "compatibilityDate": "2026-12-01",                       // default: the engine's pinned date
      "carryDir": "assets",                                    // the default
      "carryDays": 7 } } }                                     // the default; 0..30
] }
```

What one deploy uploads:

- **The build, under `pathPrefix`**, minus every `*.map`. Source maps are the
  build's to upload: `build-static` hands it `SENTRY_AUTH_TOKEN` (the same
  secret the image builds get as a BuildKit secret), so a bundler plugin that
  uploads under `SENTRY_RELEASE` (passed through `static_build_env`) keeps
  working, and the adapter drops whatever maps it left behind.
- **The caller's `_headers` and `_redirects`**, from the root of the build or
  from `build.headers` (copied there by `build-static`; both at once fails the
  build). Workers reads them only at the root of the assets directory, so under
  a `pathPrefix` they move up there unchanged: write their rules with the full
  served path (`/admin/assets/*`).
- **A prefixed single-page app's shell at `/index.html` as well**: the
  `single-page-application` fallback serves the root `index.html`, never
  `/<pathPrefix>/index.html`, so with both set the build's `index.html` is also
  copied there. Route only the app's paths to its Worker.
- **The previous releases' files under `carryDir`**, so a tab opened before the
  deploy still loads its old hashed chunks. The Workers API never hands old
  files back, so each deploy saves an archive to the GitHub Actions cache (key
  `cf-assets/<environment>/<worker name><suffix>/<run>-<attempt>`; each part
  is slash-free, so one Worker's archive is never restored for another) and the
  next one restores the newest. Actions caches are scoped to the ref: a deploy
  from a tag or another branch neither reads nor feeds `main`'s archive. **The bound:** a file stays for less than
  `carryDays` after the first deploy that no longer shipped it; `.br`/`.gz`
  twins and maps are never archived; and the upload never exceeds the 20,000
  files of one Worker version: carried files retired longest ago are dropped
  first, and a build that alone exceeds it fails. Sizing: a storefront build
  renames ~173 of its ~199 files, so 7 days of daily deploys carry ~1,200
  files per app. The archive is saved only after wrangler succeeded; a cache
  entry unread for 7 days is evicted by GitHub, which costs one deploy its
  carry-over and nothing else.

Per environment, `cd.yml` takes (all optional, empty by default):

| Input / secret | What it does |
|---|---|
| `environment` | the GitHub Environment the adapter binds to, so QA and prod read their own `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`; also keys the archive and the queue (`deploy-cloudflare-<env>`, and one per Worker inside; nothing is cancelled mid-upload, a run still queued is replaced by a newer one). Must not contain `/` |
| `cloudflare_worker_suffix` | appended to every Worker name (`-qa`), when two environments share one account |
| `static_build_env` | `KEY=value` lines exported to every static build (`SENTRY_ORG`, `SENTRY_RELEASE=${{ github.sha }}`, a build number, the site's origins). Non-secret only; a runner or credential name is refused |
| secret `NPM_TOKEN` | handed to the static build's `pnpm install` as `NODE_AUTH_TOKEN` when set (a restricted package in the workspace otherwise 404s it) |
| secret `SENTRY_AUTH_TOKEN` | handed to the static build command's environment |

```yaml
jobs:
  cd:
    uses: 12-apps/ci/.github/workflows/cd.yml@v2
    with:
      target: cloudflare
      environment: qa
      cloudflare_worker_suffix: -qa
      static_build_env: |
        SENTRY_ORG=my-org
        SENTRY_RELEASE=${{ github.sha }}
    secrets: inherit
```

The lane is still off until `ENABLE_DEPLOY_CLOUDFLARE` is `true`.

## 4. Supporting files (per build type)

- **container / DigitalOcean:** `docker-compose.yml` referencing
  `${IMAGE_NAMESPACE}-<svc>:${IMAGE_TAG}`, plus the Dockerfiles.
- **static / worker:** the build command + `outputPath`, or a `wrangler.toml`.
  A Workers static-assets static needs no wrangler file: the adapter writes it.

### What a DigitalOcean redeploy keeps on disk

Before it touches git or pulls anything, the redeploy reclaims disk on the
droplet: a full disk fails the pull's layer extraction and even git. It removes
stopped containers, unused networks, all build cache and dangling layers, and
then every image that `docker compose --profile tools config --images`, read in
`/app` before this deploy syncs it, does **not** name. Named volumes are never
touched.

So the images of the release now live are kept, the `tools` profile's included
(`migrate`, `demo-seed`: services that only ever run as `compose run --rm` and
so never have a running container), and the new release pulls only the layers
that differ from them. An older tag or another namespace is removed; a kept
release goes at the deploy after next, once the compose file stops naming it.
This used to be `docker system prune -af`, which deleted every image no running
container used, so each deploy pulled the tools images again in full (FUT-3975).

Disk still wins over the cache. With no `/app` yet, or a compose file that
cannot be read, nothing is kept. If less than `DEPLOY_MIN_FREE_MB` (default
3072) is free on the docker root afterwards, every unused image is removed, as
before, and that deploy pulls in full; the run shows a `::warning::`.

### Optional: fixture reset on every deploy (`demo-seed`)

A repo that keeps disposable demo/e2e fixture data on the deployed environment
can have it rebuilt on every deploy. Define a one-shot `demo-seed` service in
the compose file — same shape as `migrate`, under `profiles: [tools]` so a plain
`up` never fires it:

```yaml
  demo-seed:
    image: ${IMAGE_NAMESPACE}-migrate:${IMAGE_TAG}
    profiles: [tools]
    environment:
      - DATABASE_URL=...
    command: ["pnpm", "demo:reset"]
```

The DigitalOcean adapter runs it **after** `docker compose up`, so a failing
seed can never strand the deploy with the old containers still serving. It is
**non-fatal but loud**: a failure emits a `::error::` annotation rather than
failing a deployment that is already live and healthy.

Purely opt-in — the adapter asks the compose file whether the service exists, so
a repo without one skips it silently. Anything destructive the reset does is the
consumer's concern; the engine only invokes it.

### Optional: zero-downtime rollout (`scripts/deploy/rollout.sh`)

By default the DigitalOcean adapter brings a deploy live with:

```bash
docker compose up -d --no-build --force-recreate --remove-orphans
```

That recreates **every** service in the compose file, not only the ones whose
image moved — the database, the background worker and the reverse proxy
included. While the proxy container is gone nothing is listening on :80/:443,
so clients get connection refused rather than an error they could retry
through, and every app container additionally waits for the data tier to come
back healthy. The gap is the sum of all of that.

A repo that wants a gapless deploy ships an **executable**
`scripts/deploy/rollout.sh`; the adapter runs it in place of the line above,
still under `doppler run` so the compose environment is identical:

```bash
if [ -x scripts/deploy/rollout.sh ]; then
  doppler run -- bash scripts/deploy/rollout.sh
else
  doppler run -- docker compose up -d --no-build --force-recreate --remove-orphans
fi
```

The engine hands over completely at that point — it does not tell the script
what to roll or how. What it expects back is only an exit code: **non-zero
fails the deploy**, so a script that cannot get the new images live must say so
rather than exit 0 with the old ones still serving.

A working implementation to copy is `scripts/deploy/rollout.sh` in
`12-apps/future-pay`. The shape that matters:

- leave `postgres`/`redis` alone unless their compose definition changed
  (`up -d` **without** `--force-recreate` already has exactly that semantics);
- for each service that serves traffic, `up -d --no-recreate --scale <svc>=2`
  so the successor starts alongside its predecessor, wait for the new container
  to report **healthy**, then stop and remove the old one — which requires the
  service to have a `healthcheck:` and to have **no `container_name:`** (a
  fixed name caps the service at one container);
- hot-reload the edge proxy instead of recreating it;
- on a container that never goes healthy, remove the new one and leave the old
  one serving — the deploy fails with the previous version still up.

Purely opt-in, and unchanged for every repo without the file. Note this needs
enough free memory on the box to run two copies of the largest rolled service
at once; the future-pay implementation measures that at deploy time and falls
back to in-place replacement per service rather than risking the OOM killer.

## 5. Variables & secrets (consumer repo)

| Kind | Name | When |
|------|------|------|
| Variable | `ENABLE_DEPLOY_DIGITALOCEAN` = `true` | enable the DO target |
| Variable | `ENABLE_DEPLOY_CLOUDFLARE` = `true` | enable the CF target |
| Variable | `DEPLOY_HOST` | DO droplet IPv4, set after first provision |
| Secret | `DO_API_TOKEN`, `DO_SSH_PRIVATE_KEY_B64` | DigitalOcean |
| Secret | `DOPPLER_TOKEN` | **required** for DigitalOcean — read-scoped service token. Both provision and redeploy inject every app secret at container start; no secret-bearing `.env` is written to the droplet. App OAuth credentials (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`) belong in this config, not in repo secrets — the provision path used to interpolate them into cloud-init user-data, which the metadata endpoint serves to any process on the box |
| Secret | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Cloudflare; with `environment` set, read from that GitHub Environment first |
| Secret | `SENTRY_AUTH_TOKEN` | optional — image builds get it as the `sentry_auth_token` BuildKit secret, static builds in their environment |
| Secret | `NPM_TOKEN` | optional — only when installs resolve RESTRICTED npm packages (e.g. a private `@12-apps` package). Every install-running workflow here accepts it (pass `secrets: inherit`); it reaches installs as `NODE_AUTH_TOKEN`, which the consumer's committed `.npmrc` must read (`//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}`), and image builds as the `npm_token` BuildKit secret |

Flags default OFF — until a vendor is enabled, the pipeline builds artifacts but
deploys nothing.

---

# Consuming the Monorepo CI pipeline

The fail-fast CI core for pnpm + turborepo monorepos, split in two reusable
workflows so consumers keep the fail-fast topology around their own jobs:

- **`monorepo-static.yml`** — changes paths-filter (yours included, via
  `extra-filters`), `turbo lint/check-types --affected` with cross-run `.turbo`
  caches, actionlint. Exposes `code` / `workflows` / `matched` / `scripts`
  outputs.
- **`monorepo-tests.yml`** — unit tests (turbo cache + vitest results-cache
  persistence for failed-first/slowest-first ordering + fail-fast bail), build,
  opt-in integration lane.

On `push` events both run the FULL suite (all filters forced true, no
`--affected`, no bail) — the post-merge safety net that makes PR-time
incremental selection safe to trust. Trigger the caller on **both**
`pull_request` and `push: [main]`.

## A. Caller workflow (consumer `ci.yml`)

```yaml
on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

# Reusable workflows cannot define workflow-level concurrency — the CALLER must:
concurrency:
  group: ci-${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name != 'push' }}

permissions:
  contents: read
  pull-requests: read

jobs:
  static:
    permissions:
      contents: read
      pull-requests: read   # dorny/paths-filter reads the PR's file list
    uses: 12-apps/ci/.github/workflows/monorepo-static.yml@v2
    with:
      # e.g. Prisma: the generated client lives in node_modules, outside any
      # turbo output — regenerate before type-checking.
      pre-typecheck-command: pnpm --filter @repo/shared-helpers prisma:generate
      # Repo-specific filters go HERE, not in a consumer-side `changes` job of
      # your own: a second Detect Changes job does ~6s of work and bills a
      # whole minute on every PR push and every merge (FUT-468). Raw YAML,
      # UNINDENTED — each filter name at column 0. Results come back in
      # `matched`; on push it lists every declared name, so the full-suite
      # safety net still skips nothing.
      extra-filters: |
        integration:
          - 'apps/web/**'
          - 'packages/**'
          - 'pnpm-lock.yaml'
      # Optional: "does the repo define this script?" — a question a job-level
      # `if:` cannot answer (it is evaluated before any checkout exists).
      # Answered here for free and read back via the `scripts` output.
      probe-scripts: |
        test:smoke

  tests:
    needs: static
    if: needs.static.outputs.code == 'true'
    permissions:
      contents: read
    uses: 12-apps/ci/.github/workflows/monorepo-tests.yml@v2
    with:
      pre-test-command: pnpm --filter @repo/shared-helpers prisma:generate
      pre-build-command: pnpm --filter @repo/shared-helpers prisma:generate
      pre-integration-command: pnpm --filter @repo/shared-helpers prisma:generate
      # File-level affected selection (optional — default is turbo-affected):
      unit-test-command: CI_AFFECTED_BASE=FETCH_HEAD node scripts/ci-affected-tests.mjs
      unit-full-command: CI_FULL_SUITE=1 node scripts/ci-affected-tests.mjs
      # Optional: skip the lane when this exact tree has already passed it
      # (see "Skipping a unit run whose answer is already known" below):
      unit-fingerprint-command: node scripts/ci-test-fingerprint.mjs
      vitest-cache-paths: |
        apps/web/node_modules/.vite/vitest
        packages/ui/node_modules/.vite/vitest
      run-integration: ${{ contains(fromJSON(needs.static.outputs.matched), 'integration') }}
      integration-cache-path: node_modules/.vite/vitest
      # Optional: cache the PGlite schema template the integration setup
      # builds (a content-addressed migrated data directory, so a stale
      # restore is harmless — the setup just rebuilds). The value is the
      # hashFiles() glob over the committed migrations:
      pglite-template-migrations: packages/prisma/prisma/migrations/**/migration.sql
      # Optional: fan the test lanes out over N runners each (default 1 — the
      # single-job shape). See "Sharding the test lanes" below.
      integration-shards: 4
      unit-shards: 4

  # Repo-specific jobs gate on the static tier the same way `tests` does, and
  # read their own filters out of `matched`:
  my-repo-gate:
    needs: static
    if: needs.static.outputs.code == 'true' && contains(fromJSON(needs.static.outputs.matched), 'integration')
    ...

  # Required-checks aggregation: require ONLY this job in the branch ruleset.
  ci-success:
    if: always()
    # `static` MUST be listed even though every other job depends on it: if it
    # FAILS (e.g. the paths-filter action errors), its dependents go `skipped`
    # — not `failure` — and an aggregation that only watches the dependents
    # would pass with zero tests run. Listing it surfaces the failure here.
    needs: [static, tests, my-repo-gate]
    runs-on: ubuntu-latest
    steps:
      - env:
          RESULTS: ${{ join(needs.*.result, ' ') }}
        run: |
          set -euo pipefail
          echo "job results: $RESULTS"
          if printf '%s' "$RESULTS" | grep -qwE 'failure|cancelled'; then exit 1; fi
```

### Every migration declares its domains — first, before anything runs (opt-in)

```yaml
static:
  uses: 12-apps/ci/.github/workflows/monorepo-static.yml@v2
  with:
    migration-domains-registry: packages/prisma/prisma/domains.json
    migration-domains-schema: packages/prisma/prisma/schema   # optional
    # migration-domains-pattern: '**/prisma/migrations/*/migration.sql'
```

The opening step of `Detect Changes` runs the
[`migration-domains`](./.github/actions/migration-domains/README.md) check over
every committed migration: each must carry `-- @domains: a, b`, and the line
must match what its SQL changes. A failure fails that job, so none of its
outputs resolve and every lane gated on the tier — unit, integration, e2e,
smoke — is skipped: red in seconds, with nothing scheduled. Pair it with the
`database` block in `.affected-plan.json`
([affected-plan README](./.github/actions/affected-plan/README.md)), which uses
the same parse to select only the tests a migration can affect.

### One job generates, the later jobs restore (opt-in)

When many jobs of a run generate the same folder (a database client, an API
client, a compiled schema), `Type Check` can publish the one it generated and
the later jobs can restore it. Describe the folder once, in your repository:

```json
{
  "name": "db-client",
  "anchor": "packages/db/node_modules/some-client",
  "path": "../.generated",
  "inputs": ["packages/db/schema", "packages/db/generator.config.ts", "pnpm-lock.yaml"],
  "env": ["GENERATOR_MODE"],
  "command": "generator generate"
}
```

- `anchor` is a directory whose symlinks are resolved first; `path` is the
  generated folder relative to where the anchor really is. The folder must be
  inside the repository.
- `inputs` is everything the generator reads: files, folders, or one `*` in the
  last segment. With `env`, `command`, the Node version and the platform they
  make the key. An input that is missing means no hand-over.
- `env` holds names of settings, never of secrets: the artifact carries an
  unsalted hash of each value, which anyone who can download it can test
  guesses against.

Then name that file in every tier that takes part. `pre-typecheck-command` must
run the generator: `Type Check` publishes whatever is in the folder after it, so
without a generate it can publish the stub a package install left there.

```yaml
static:
  uses: 12-apps/ci/.github/workflows/monorepo-static.yml@v2
  with:
    pre-typecheck-command: pnpm --filter db generate
    generated-artifact: .github/db-client-artifact.json
    generated-artifact-experiment: hand-over   # optional: only in that experiment's runs
tests:
  uses: 12-apps/ci/.github/workflows/monorepo-tests.yml@v2
  with:
    generated-artifact: ${{ needs.static.outputs.generated-artifact }}   # '' when this run hands nothing over
```

`package-gates.yml`, `nextjs-prod-smoke.yml` and `quality.yml` take the same input, and a job
of your own can call the action after its install:

```yaml
- uses: 12-apps/ci/.github/actions/generated-artifact@v2
  continue-on-error: true
  timeout-minutes: 2
  if: needs.static.outputs.generated-artifact != ''
  with: { mode: restore, descriptor: '${{ needs.static.outputs.generated-artifact }}' }
```

A restore leaves a receipt, and **your generate step decides**: it must ask
before it skips, because the tree may have changed since.

```sh
receipt=node_modules/.generated-artifact/db-client.json
cli=$(node -p "JSON.parse(fs.readFileSync('$receipt')).cli || ''" 2>/dev/null || true)
if [ -n "$cli" ] && node "$cli" check "$PWD" db-client; then
  echo "db-client: already restored"
else
  generator generate
fi
```

The `|| true` matters: these commands run under `bash -e`, where a missing
receipt would otherwise end the script before it generates.

No job waits for the artifact: one that starts before `Type Check` published
generates for itself, and so does one that finds a damaged artifact, another
key or a download error. Each restoring job logs one line, `generated-artifact
<name>: restored in 2.9 s (…)` or `generated-artifact <name>: generated here:
<why>`. Unset (the default), the steps are skipped.

**Turning it off.** Remove the input from the callers, or switch the experiment
off. That is enough. **Removing it from this repository** takes three steps, in
order: the callers stop passing the input; the steps leave the workflows and `v2`
moves; the action's folder is deleted only after every run already in progress
has ended, because the runner fetches an action when a job starts.

**Releasing a change to it.** The workflows name the action at `@v2`. From the
merge that adds it until `v2` moves, a caller pinned to `main` or to the merge
commit fails at set-up even with the input empty. So move `v2` right after the
merge.

### CI experiments in random buckets of the same days (opt-in)

```yaml
static:
  uses: 12-apps/ci/.github/workflows/monorepo-static.yml@v2
  with:
    experiments-file: .github/ci-experiments.json
    experiments-off: ${{ vars.CI_EXPERIMENTS_OFF }}   # stop one at once, no commit
```

`Detect Changes` puts every `pull_request` run in a bucket, the last digit of
its run id (a re-run keeps it), and reads the registry from the **default
branch** through the API, never from the pull request's tree. The registry
says which experiment holds which digits from which moment; the run's creation
time picks the allocation in force. Off a pull request every run is control.
The answer is the tier's `experiment` output, `''` for control:

```yaml
some-job:
  needs: static
  runs-on: ${{ needs.static.outputs.experiment == 'plans-on-medium' && vars.CI_MEDIUM_RUNNER || vars.CI_LIGHT_RUNNER }}
```

The registry (`control` digits are never assigned):

```json
{
  "version": 1,
  "control": [0, 1],
  "experiments": [
    { "name": "plans-on-medium", "start": "2026-11-27T15:00:00-03:00", "end": null,
      "allocation": [ { "from": "2026-11-27T15:00:00-03:00", "digits": [2, 3] } ] }
  ]
}
```

Comparing an arm with control is the consumer's job: each run logs
`ci-experiment run=<id> digit=<d> experiment=<name|control>`, and the digit is
also recomputable from the run id alone. Jobs inside this workflow are NOT
switched by the output, because their runner and inputs are fixed when the
caller calls it. It fails open: an unreadable registry or API puts the run in
control with a warning, never a red job. See
[`experiment-bucket`](./.github/actions/experiment-bucket/README.md).

Type Check runs inside the tier, before a caller can read that output. Its
commands (`pre-typecheck-command` and the check itself) read the name from the
`CI_EXPERIMENT` environment variable, `''` for control.

A registry may also declare `groups`: each group draws the same runs again into
its own slots, with its own control slots, so experiments that do not touch each
other share runs. An experiment names its `group` and holds `slots` instead of
`digits`:

```json
{
  "groups": [ { "name": "type-check", "slots": 5, "control": [0] } ],
  "experiments": [
    { "name": "ts7", "group": "type-check", "start": "2026-12-28T15:00:00-03:00", "end": null,
      "allocation": [ { "from": "2026-12-28T15:00:00-03:00", "slots": [1] } ] }
  ]
}
```

A run can then be in several experiments. The tier's `experiments` output names
them all as `,a,b,` (`''` for none), and Type Check reads the same value from
`CI_EXPERIMENTS`; `experiment` and `CI_EXPERIMENT` stay the digit experiment
alone:

```yaml
runs-on: ${{ contains(needs.static.outputs.experiments, ',ts7,') && vars.CI_MEDIUM_RUNNER || vars.CI_LIGHT_RUNNER }}
```

The log line gains ` groups="<group>:<answer>"` when a group drew the run. The
answers `control` and `idle` (a slot nobody holds) mean the group changed nothing.

A group does not draw the registry's `control` digits, unless it says
`"crossed": true`. On those digits `experiment` stays `''`, while `experiments`
may name a crossed group's arm.

When a decision is applied, the experiment may record it in the same commit, as
`"outcome": { "action": "kept", "at": "<ISO date>" }` (`kept` or `reverted`). The
log line of every run whose own tree has that commit then has
` outcomes="<name>:<action>"` before the groups, so a report knows which runs
carried the change.
It is only printed: the draw reads the default branch alone.

### Replaying last run's failures first — the retry gate (opt-in)

Every selector in this pipeline answers *what could this diff have broken?*
Nothing answers the cheaper question a **fix push** actually asks: *is the thing
that was broken last time still broken?* — even though the previous run computed
that answer and threw it away.

The retry gate closes that. A run that fails leaves a ledger of what failed; the
next run on the same branch replays exactly that, narrowly, **in front of every
lane you gate on this tier's result**. A failed replay fails this tier, so none
of those lanes starts, with no `needs:` edits of your own.

It does **not** hold lint, type-check or actionlint: they start beside it, as
soon as `Detect Changes` ends. The gate almost never fails, and holding those
three cost every pull request one more wait for a runner. The price: you learn
of a gate failure only when lint and type-check have ended too, because the
`static` call has no result until all its jobs have one. That same run then
reports their errors as well.

Two halves. The RECORDER runs in your final aggregate job; the gate reads what
it wrote on the next push.

```yaml
  # In your `ci-success` (or equivalent) job — runs on a red run, publishes the
  # `ci-failure-ledger` artifact. Needs `actions: read`.
      - name: Record what failed
        if: ${{ !cancelled() && contains(join(needs.*.result, ' '), 'failure') }}
        continue-on-error: true          # describing a failure must never BE one
        uses: 12-apps/ci/.github/actions/failure-ledger@v2
        with:
          mode: record
          # Only the jobs YOU define. The ones these workflows emit are already
          # known — see below.
          extra-lanes: '{"Gherkin Journeys": "e2e"}'

  # The gate itself.
  static:
    uses: 12-apps/ci/.github/workflows/monorepo-static.yml@v2
    # A caller must grant a SUPERSET of what the reusable workflow declares, or
    # GitHub rejects the run at startup. That means every scope declared ANYWHERE
    # in the called workflow, job blocks included — here: `contents` (all jobs),
    # `pull-requests` (the `changes` job's paths-filter) and `actions` (the retry
    # gate's ledger probe).
    permissions:
      contents: read
      pull-requests: read
      actions: read
    with:
      retry-gate-command: node scripts/ci-retry-gate.mjs
      retry-gate-pre-command: pnpm --filter @repo/prisma prisma:generate
      retry-gate-quarantine-file: flaky-quarantine.json
```

**You supply one command, not two.** The probe is this repo's, and so is the
job-name → lane table it depends on. `Tests / Unit Tests`, `Tests / Integration
Tests` and `Quality / E2E Reliability` are strings THESE workflows produce: a
consumer holding a copy of them would be holding a hand-copied list it does not
own, and a rename here would silently empty every consumer's ledger — no red
run, just a feature that stopped working. Declare only your own jobs, via
`extra-lanes`.

What stays yours is the one thing this workflow genuinely cannot know: **how to
invoke your runners.** Your `retry-gate-command` is handed
`.ci-failure-ledger.json`, already narrowed to files this checkout still has and
with quarantined paths removed; it decides which of those its lanes can run, and
runs them — through the same code path the real lane uses, so a replay that
passes where the lane fails is not a thing that can happen.

**The probe is what keeps the lane free.** It runs from a bare checkout with no
toolchain; everything after it — pnpm, Node, `pnpm install`, the pre-command,
the replay — is gated on its `any` output. A push whose predecessor was green
(the overwhelmingly common case) pays a checkout and a few API calls. Only a
push that follows a **red** one pays for a toolchain, which is the push that has
something to learn from one. When the gate itself stopped the last run, the probe
also reads the failed runs before it (ten ledgers at most), so a failure is not
forgotten after one replay.

Three properties make this safe to put in front of your lanes, and all three are
load-bearing:

- **It can only ever fail EARLIER.** The lanes it front-runs still run in full
  behind it and stay authoritative. The gate replays a SUBSET and never reports
  a verdict on anything it did not run, so a stale or partial ledger costs
  seconds — never a false green.
- **It must fail OPEN.** The probe already does; your command must too, on the
  one judgement left to it — a lane it cannot invoke, or a ledger it cannot
  read, has to exit 0. A gate that ran nothing costs a few seconds; a gate that
  reddens a sound tree costs a cycle plus the trust that makes the next red
  believable.
- **Pull requests only.** On `push` this tier is the post-merge safety net,
  whose contract is to skip nothing and inventory everything that landed. A lane
  that front-runs it with a subset has nothing to add there, so the gate is
  skipped on push regardless of configuration.

Leave the inputs unset and the job is skipped and the rest of the tier is
unaffected.

> The one thing not to get wrong when editing this: lint, type-check and
> actionlint need `changes` alone, and their conditions use neither `always()`
> nor `!cancelled()`. Either one removes GitHub's implicit `success()`, and the
> three would then start after a **failed** `Detect Changes` on a push, where
> `code` is forced to `'true'`. `retry-gate-wiring.test.mjs` fails if either
> appears, or if one of the three waits for the gate again.

### Skipping a unit run whose answer is already known (opt-in)

PR-time selection is **cumulative**: every lane diffs against the pull request's
merge base, not against the previous push. That is not an oversight to be tuned
away. Only the LATEST run gates the merge button, so a run that covered just the
newest commit would let a pull request merge green having never tested what its
first commit broke.

The cost is that the affected set only grows. Push a README as the third commit
of a three-commit pull request and the first two commits' suites run again, to
repeat an answer they have already given twice.

`unit-fingerprint-command` addresses that without touching selection. Point it at
a command that prints a hash of the tree minus the paths that cannot change a
test outcome — the same ignore rule your file-level selector already applies to
the diff:

```yaml
    with:
      unit-fingerprint-command: node scripts/ci-test-fingerprint.mjs
```

A pull-request run whose lane PASSES records its fingerprint. A later
pull-request run whose fingerprint matches **creates no shard job at all** —
the plan sizes the matrix at zero and the run reports the recorded verdict.
Empty (the default) disables the mechanism, so callers that do not set it are
unaffected.

**No job, rather than a job that skips**, and that is worth stating because it
used not to be. The lookup was a step inside each shard, and a step inside the
matrix cannot stop the matrix: the plan expanded to `unit-shards`, GitHub
created every one of those jobs, and each paid a checkout, a fingerprint and a
cache probe — ~16s measured, billed as a whole minute — before discovering it
had nothing to do. Four jobs per lane, eight across the two, on every push whose
tree an earlier run had already passed. The machinery to avoid it already
existed one layer up (`count=0` empties the matrix and no job is created); the
fingerprint was simply computed too late to reach it.

It is also what lets the skip and the **zero-test-signal guard** be on at the
same time. A per-shard verdict cannot carry a lane-level claim — the guard
asserts the MERGED total across shards, so a run whose signal job failed would
still have recorded every green shard, and the next identical tree would skip
straight past the guard on those records. The verdict is now recorded by a
post-matrix job (`Unit Verdict` / `Integration Verdict`) that waits on the
shards AND the signal, so the claim is lane-level and the two mechanisms stop
being mutually exclusive.

**What makes the skip sound.** The failure direction here is a green lane that
ran nothing, so the claim a hit makes is deliberately narrow: *this exact
test-relevant tree has passed this exact lane before*. These conditions hold it up,
and the first is the consumer's responsibility:

- **Hash the TREE, not a diff.** On `pull_request` the checkout is the MERGE
  commit, so the base branch's tip is already inside it. If `main` advances with
  anything the hash counts — including a change that breaks a suite this pull
  request never touched — the fingerprint moves and the lane runs. A "did this
  push change anything?" check cannot see that, and would skip a suite the base
  branch had just broken. Hash file MODES alongside contents too: `chmod +x`
  changes behaviour without changing a byte of content.
- **Only a passing run records.** A failed run stores nothing — and neither does
  a cancelled one, which matters more than it sounds: the caller recommended
  above sets `cancel-in-progress: true` for pull requests, so two pushes a minute
  apart routinely cancel the first run mid-suite. Anything keyed on "nothing
  changed since the last push" would skip on that run's behalf, and the pull
  request would go green having tested neither push.
- **Execution and selection context are in the KEY.** Resolved Node patch,
  commands (including the integration pre-command), central action/workflow
  source, caller workflow blobs, repository variables and available runner/image
  identity all participate. Whole-lane reuse also binds the immutable fetched
  base/stack selection and plan configuration. A retargeted PR with the same
  tree is not necessarily the same coverage. Shard count remains excluded from
  lane-level verdicts: changing the partition does not change the tested set.
- **Only complete lane evidence is reused.** The legacy unit per-shard cache is
  removed. Lookup stays before the matrix, and recording waits for the matrix
  and signal. A skipped/disabled JUnit case does not count as executed signal.

Never active on `push` — the post-merge safety net exists to skip nothing.

Fingerprint commands remain dependency-free and run before pnpm/install, but
under the resolved Node version the shards will use. Resolving Node and the base
adds some cache-hit preparation time; its cost has not yet been measured.
Command subprocesses use `bash -e -o pipefail`; a failed producer cannot turn
into a valid constant digest through a successful hashing pipeline. Missing
execution identity, base or config disables reuse. An unfiltered plan is still
uploaded if the reuse key cannot be computed.

The new cache era invalidates old verdicts once. The same safe tree/context on a
later push still reuses. Per-test hashes remain dependency-based, so an
unrelated push does not erase an unchanged test's proof. Database domain routing
is retained: migrations invalidate the reader/query/replay inputs that observe
them, rather than disabling deduplication or selecting every database suite.
Runtime inputs outside the modeled imports/routes must still be declared by the
consumer; non-hermetic tests must use its always-run list.

`future-pay`'s implementation (`scripts/ci-test-fingerprint.mjs`, ~40 lines plus
its reasoning) is copyable; the one thing worth preserving verbatim is that it
imports its ignore rule from the same module the selector imports it from, rather
than keeping a second copy. The two uses are one claim read in both directions —
"this path cannot change a verdict" and "two trees differing only here share a
verdict" — so a drift between copies would not make the lane slow, it would make
it skip.

### Zero-test-signal guard (opt-in)

`unit-junit-reports` / `integration-junit-reports` assert that a scheduled lane
actually executed at least one test case, and fail it if not, on pull requests
and full-suite push, dispatch or scheduled runs. Empty (the
default) disables the mechanism entirely.

The hole it closes: affected selection is paired with `--passWithNoTests`, which
is right per-invocation — a changed file with no importing test legitimately
runs nothing — but at the **job** level it is indistinguishable from *the
selector resolved nothing at all*. A stale impact map, an unresolvable diff
base, or a mis-classified path all land on exit 0, every check green, and no
test signal whatsoever. Selection machinery makes that more likely, not less;
the selectors already fail safe, and this is the assertion that the fail-safe
actually held.

Both the affected and full-suite commands must emit the reports — a workflow cannot inject
`--reporter=junit` into an opaque command string:

```
--reporter=default --reporter=junit --outputFile.junit=reports/junit/integration.xml
```

Keep the default reporter alongside it; the human-readable log is what a
triager reads. A lane that runs vitest **per workspace package** must give each
one a distinct filename, then point the input at the directory — paths are
scanned recursively and summed.

It is **fail-closed**: a missing or unparseable report fails too, because "no
report" and "no tests" are the same amount of evidence. A full-suite command
can also exit zero with all cases skipped, even without `--passWithNoTests`.
Every successful execution is checked: inside the job at one shard, or over
the merged reports above one shard. Empty individual slices are allowed when
the lane total is positive. A planned `count=0`, including safe verdict reuse,
creates no test jobs and needs no fresh report. A failing or cancelled lane
already reports red; this guard catches a lane that *passed having run nothing*.

`allow-zero-tests-label` (default `ci:allow-zero-tests`) skips the guard for a
genuinely test-free PR — workflow YAML, docs, a regenerated baseline — so the
bypass is a visible act on the PR rather than a silent condition. It only skips
the guard: it does not widen selection or force a full suite, so it costs no CI
time. Labels never bypass the full-suite guard on non-PR events.

> **Do not rename this to `ci:full-tests`.** That label already means *widen
> selection to the full suite* in a sibling repo. One label with two meanings
> across repos fails in the dangerous direction: someone applies it expecting
> broader coverage and gets unchanged (narrow) coverage plus a disarmed guard.
> The default name says exactly what it permits, and the failure message quotes
> whichever label you actually configured.

**Currently not compatible with `integration-shards > 1`**, and the workflow
enforces that rather than leaving it to you. A shard only sees its own slice,
and an empty slice is normal arithmetic when a narrow selection is split across
runners — checked per-shard the guard would fail builds that are fine, and a
guard that cries wolf gets bypassed until it guards nothing.

That exclusion is an **artifact of this workflow, not of the guard**. Point the
check at a *merged* report — one job after the matrix running `vitest
--merge-reports --outputFile.junit=…` — and the two become fully compatible,
because no slice is ever inspected. Adding that merge step is the fix; until it
exists, pick one per lane.

### Sharding the test lanes (opt-in)

`integration-shards: N` fans the integration lane out over N runners, and
`unit-shards: N` does the same for the unit lane. Both default to `1`, which is
byte-for-byte the single-job shape — same check name, same command line — so no
existing caller is affected.

Reach for either when that lane is the longest job in the run AND its runtime is
dominated by the suite rather than by setup. The distinction matters because
every leg pays the full checkout, install and pre-command again: at 40s of setup
and a 12-minute suite, four shards is most of a 4x; at 40s of setup and a
90-second suite, four shards is slower than one.

The two lanes hit the same wall by different roads. An integration suite that
provisions a database per test file saturates a single runner from *inside* one
job — its worker pool is capped for RAM (`poolOptions.forks.maxForks`), so the
pool, not the core count, is the ceiling. A unit lane running per-package
already parallelises across packages (turbo), so its floor is the single
biggest package's suite — and vitest's transform/collect cost, which often
dwarfs the tests themselves, scales with the files each run loads. In both
cases more machines is the only direction that helps, and `--shard` splits the
file list so the transform bill divides too.

Each leg appends `--shard=<index>/<total>` to the lane's command. vitest
applies that to the file set that survives *your* selection, so an affected-only
selector still narrows first and the shard splits only what it chose. Your
command has to forward extra CLI args through to vitest — the default
(`pnpm run test:integration -- …`) does, and so does a custom selector that ends
with `process.argv.slice(2)`. On a unit lane with a turbo fallback path, the
flag rides turbo's `--` pass-through into each package's test script.

#### Sizing the fan-out from the diff, not from the input

`unit-shards` / `integration-shards` are a CEILING. The matrix is expanded
before anything has asked how much work the diff contains, so a change your
selector answers with "nothing to test" still boots every leg, installs,
runs the pre-command and exits 0 — and sharding multiplies that bill. Measured
on future-pay: a two-file, e2e-only pull request paid **eight** such jobs
across the two lanes, where before sharding it paid two.

`unit-plan-command` / `integration-plan-command` close that. Point either at a
command that prints, as its LAST line of stdout, how many shards THIS diff
needs:

```yaml
      unit-shards: 4                     # the ceiling
      unit-plan-command: node scripts/ci-unit-plan.mjs
```

* `0` — the lane has no work and **no shard runs at all**.
* `N` — clamped to the matching `*-shards` input.
* unset (default) — the static count, exactly as before.

Same contract as `unit-fingerprint-command`: dependency-free, run on the
runner's system Node, before any install. The plan job checks the tree out
only when a command is set (with full history, since sizing usually means
diffing a merge base) and fetches the base through the same `fetch-base`
action the lane itself uses, so the plan and the run resolve the SAME base —
`FETCH_HEAD` means the same thing in both.

**PR-only, and that is the load-bearing half.** The push run is the
post-merge safety net: it skips nothing, by definition. A selector asked to
size a push diff has no PR base to narrow against — it would answer for the
default branch against itself, return `0`, and empty the matrix of the one
run whose whole purpose is to miss nothing. So the plan command is ignored on
`push` and the static count stands. Sizing is an optimisation; the safety net
is not.

The POLICY belongs to you, because only your selector knows its own shape. The
first consumer's rule is "the narrow `vitest related` path needs one runner;
the package-level fallback needs all of them" — a handful of related test files
never needed four machines, and the fallback always does.

It **fails open**: a command that exits non-zero, or whose last line is not an
integer, leaves the static count in force and logs a warning. The asymmetry
decides it — a lane that runs too wide costs minutes, a lane that runs too
narrow reports a verdict it never earned.

Two consequences worth stating plainly:

* **A zero skips the lane and reports success — but the matrix is not what
  skips it.** An empty matrix vector does not produce an empty expansion:
  GitHub refuses to create the job (`Matrix vector 'shard' does not contain any
  values`) and the run ends in error, so a caller aggregating `needs.tests.result`
  goes red with no failing test anywhere. The skip is a `count` guard on the
  matrix job itself, which is why the plan job emits BOTH `shards` and `count`.
  Zero reached by ACCIDENT is still the one outcome a test lane must never
  produce, which is why every failure path above falls back instead of
  emptying, and why the plan job prints a `::notice::` naming the reason
  whenever it does. Deliberate and reasoned is a different thing from silent.

  A skipped matrix job gets no matrix context, so GitHub records its check run
  under the raw `name:` expression rather than evaluating it — in the zero case
  `Tests / Unit Tests` does not report. Require your own aggregate job in the
  ruleset, not an individual lane context.
* **It retires the zero-test bypass label for this case.** A lane that never
  starts has no junit report to guard, so the signal job is skipped rather
  than failed — which is what an SPA-only or docs-only pull request was
  reaching for `ci:allow-zero-tests` to survive.

**A new input needs the tag that ships it.** Workflow-call inputs are
validated against the CALLED workflow at the pinned ref, so passing
`unit-shards` (or any newer input) while `@v2` still points before the release
that added it fails every run at startup — `startup_failure`, no jobs, no
check runs, which on a required check reads as "waiting for status" forever.
Land the consumer change only after the moving major tag contains the release
(it advances automatically on every compatible push to main here), or pin the
workflow by SHA for the transition.

**The zero-test-signal guard composes with sharding.** At one shard it runs
inside the job as always; above one, each shard ships its JUnit reports as an
artifact and a post-matrix job (`Unit Signal` / `Integration Signal`) asserts
the MERGED total — no slice is ever inspected alone, so an empty shard of a
narrow selection cannot redden the build. It composes with the
verdict-fingerprint skip as well: the verdict is recorded post-matrix, by a job
that waits on the signal, so the two are no longer mutually exclusive on a
sharded lane. (They were: a per-shard record cannot carry a lane-level claim,
and the skip stood down for it.)

Two things to know before raising it:

- **Sizing is measurement, not taste.** Shard until the slowest leg approaches
  the setup floor, then stop. A single slow *file* is a hard floor no shard count
  can cross: vitest parallelises across files, never within one, so a suite whose
  longest file runs 6 minutes cannot finish faster than 6 minutes on any number
  of runners. Split that file instead.
- **`fail-fast` is off** for the matrix, deliberately. One shard's failure must
  not cancel the others, or the post-merge safety net reports a partial
  inventory of what actually broke.

### Integration tests on a real PostgreSQL (opt-in)

A test that needs several connections racing for one lock — a row lock, a
deadlock, a unique index two writers hit at once — cannot run on PGlite, which
is one in-process connection: it can only skip there, and a skip is green.
`integration-postgres-tests` gives those tests a job of their own,
**Integration Tests · PostgreSQL**, planned by the integration lane's OWN
selection:

```yaml
      affected-plan-config: .affected-plan.json      # required: the split reads the plan
      integration-postgres-tests: .postgres.integration.test.ts   # file-name suffixes
      integration-postgres-command: INTEGRATION_MAX_FORKS=1 node scripts/ci-planned-tests.mjs --lane integration
      integration-postgres-full-command: INTEGRATION_MAX_FORKS=1 pnpm vitest run --config tests/integration/vitest.integration.config.ts $(git ls-files '*.postgres.integration.test.ts')
      integration-postgres-migrations: packages/prisma/prisma/migrations/**/migration.sql
      integration-postgres-migrate-command: pnpm --filter @repo/prisma prisma:deploy
      integration-postgres-url-env: RACE_DATABASE_URL   # default DATABASE_URL
      integration-postgres-log-env: RACE_DATABASE_LOG   # optional: log every statement, `%a|%p|` prefix
```

- **Planning.** On a pull request the integration plan job moves the selected
  files whose name ends in one of the suffixes out of the integration plan — right after the
  selection, before skip-green and the timing ledger — into the
  `affected-plan-integration-postgres` artifact. The PGlite legs never see them;
  the job runs exactly them, reading that plan through `AFFECTED_PLAN_FILE`,
  as `integration-command` reads its own. None selected, no job. The
  whole-inventory refusal already judged the full selection.
- **Execution.** PostgreSQL starts from the runner's own binaries (no
  container, ~1 s; ubuntu-latest has it, the fleet image bakes it in). The
  migrated schema is a `pg_dump` cached on the PostgreSQL major and the
  migrations' hash: restored in ~1 s, and `integration-postgres-migrate-command`
  runs only on a miss. The URL is exported under `integration-postgres-url-env`.
  On a push or a full run the job runs `integration-postgres-full-command`.
- **Conclusion.** With `integration-junit-reports`, a run that executed no test
  fails (these tests skip without the URL). `Integration Verdict` waits on the
  job and records nothing over its failure, and the job's configuration joins
  the lane verdict key.
- **One job, files one at a time** is the caller's to ask for in its command:
  suites that count a connection's statements read ONE shared log.

The action and its measurements: `.github/actions/real-postgres/README.md`.

## B. Required in the consumer repo

- **Per-package turbo `outputs`** — the cross-run `.turbo` cache restores only
  what each package's `turbo.json` declares. A wrong/absent `outputs` (e.g. a
  library inheriting a Next-style `.next/**`) means a cache hit that restores
  NOTHING and breaks downstream builds. Give every buildable library its own
  `turbo.json` with `build.outputs: ["dist/**"]`.
- **Generated-into-node_modules artifacts** (Prisma clients etc.) can never be
  turbo outputs — regenerate them via the `pre-*-command` inputs.
- Optional file-level unit selection: copy `scripts/ci-affected-tests.mjs`
  from `future-pay` (supports `CI_AFFECTED_BASE`, `CI_FULL_SUITE`, `CI_BAIL`).
- Optional verdict fingerprint: copy `scripts/ci-test-fingerprint.mjs` from
  `future-pay` alongside it — it shares the selector's ignore rule, so the two
  are adopted together or not at all.
- Pass repo-specific filters (e.g. an `integration` or `mcp` paths filter)
  through `extra-filters` — **do not** add a consumer-side `changes` job. Two
  Detect Changes jobs back to back is the exact regression FUT-468 removed: the
  second one did ~6s of work and cost a full billed minute on every PR push and
  every merge. Two consequences to know before you move a filter in:
  - a lane that previously needed only your own fast `changes` job now needs
    `static`, and **a reusable workflow's outputs are not available until the
    WHOLE called workflow finishes** — so that lane starts behind Lint and Type
    Check (~85s in rather than ~6s), and is *skipped* if the static tier fails.
    Cheaper and more fail-fast, but it is a behaviour change.
  - `extra-filters` must be UNINDENTED. An indented block declares no filter
    names, and the job fails loudly instead of quietly dropping those names from
    `matched` on push.

# Consuming the affected-test plan

`.github/actions/affected-plan` selects a lane's test files at SYMBOL level and
writes the list to a JSON plan the lane then runs verbatim.

File-level selection ("does this test load the changed file?") collapses on any
repo with a shared entry module: the entry is loaded by nearly everything, so
touching it selects nearly everything — whether or not the code those tests
execute is different afterwards. Measured on one consumer pull request of 13
files, the original implementation reported 462 of 761 unit files versus 125,
and 65 of 143 integration files versus 0. Those historical counts are not a
coverage proof or a measurement of the corrected selector.

Same-file deferred exports can narrow by the bindings that observe them.
Literal bytes and module context participate: equal names/bodies in another
file do not prove relocation harmless. Import rewrites and eager initialization
propagate through all runtime importers. Resolved dependencies beyond the root
inventory are followed; unbounded imports widen their owners and dependent
tests, whose input hashes cannot be reused.

Missing configuration or unavailable selection context produces `mode=full`
with a positive shard count — except on a pull request, where that plan fails
the job and names why instead (FUT-3870): no pull request runs a lane whole. Other uncertainty widens the affected module;
unclassified paths stop the plan. Pair it with a full run on the default branch;
strict PR-time selection still needs that unconditional safety net.

```yaml
- uses: 12-apps/ci/.github/actions/fetch-base@v2

- id: plan
  uses: 12-apps/ci/.github/actions/affected-plan@v2
  with:
    lane: unit
    base: FETCH_HEAD
    artifact-name: affected-plan-unit

- if: steps.plan.outputs.mode != 'none'
  run: |
    if [ "${{ steps.plan.outputs.mode }}" = "full" ]; then
      pnpm run test
    else
      jq -r '.tests[]' affected-plan.json | xargs pnpm exec vitest run
    fi
```

Have the plan job publish the artifact and the lane run `.tests` from it. A plan
that reports only a shard count while the lane re-derives its own selection is
two implementations of one decision, and they drift.

A lane may also drop the selected tests far from the change, by import steps:
`lanes.<lane>.distance`
([README](./.github/actions/affected-plan/README.md#distance-cut-distance)).
Those tests then run only in the full run.

Config reference, the plan document's shape, and the full rationale:
[`.github/actions/affected-plan/README.md`](.github/actions/affected-plan/README.md).

Literal relative `import.meta.glob` dependencies are also tracked: supported
`*`/`?`/`**` patterns, arrays and relative exclusions include matching file
contents and add/remove/rename membership in selection and per-test hashes.
Normal source importers remain in the plan. Built-in `?raw`/`?url` glob reads
are terminal bytes; ordinary matched source modules retain transitive imports.
Computed or unsupported patterns/options (including `base` and
`caseSensitive: false`), symlink/read uncertainty and untracked members prevent
reuse. No opaque-import allowlist can suppress that safeguard. See the action
README's **Vite glob inputs** section for the bounded subset and test limits.


# Consuming the Quality gate

Separate from CD: a reusable static-quality + test-reliability gate
(`quality.yml`). It runs in the CALLER's checkout, so it uses the consumer's own
config and scripts — the workflow only orchestrates.

## A. Caller job (add to your CI workflow)

```yaml
  quality:
    needs: static             # optional: gate on the static tier's change-detector
    if: needs.static.outputs.code == 'true'
    # Least-privilege: the quality gate only reads the repo. Grant exactly this
    # so a combined CI file's broader grants (packages/actions write) don't leak
    # in. (The reusable workflow also caps itself at contents:read, so this is
    # belt-and-suspenders — but keep it explicit for reviewers.)
    permissions:
      contents: read
    uses: 12-apps/ci/.github/workflows/quality.yml@v2
    with:
      # Command run before the e2e reliability gate (build shared pkgs, etc.).
      pre-e2e-command: pnpm --filter @repo/shared-helpers build
    secrets: inherit
```

Inputs (all optional): `node-version` (default `24`), `run-knip` (default true,
blocking via the consumer's shrink-only ratchet), `run-data-views` (default
**false** — opt-in DataViews backend-only gate, needs a `quality:data-views`
script + shrink-only exceptions file in the consumer), `run-e2e-reliability` (default true), `run-affected-e2e` (default
**false** — opt-in selective e2e), `pre-e2e-command`, `install-playwright`
(default true), `e2e-repeat` (default `3`), `nextjs-app-dirs` (default empty —
opt-in loading-coverage gate), `loading-must-render` (default empty),
`e2e-coverage-app-dirs` (default empty — opt-in e2e page↔spec coverage gate),
`e2e-coverage-spec-suffix` (default `.e2e.ts`), `e2e-coverage-exempt-globs`
(default `.journey.,.global.`), `e2e-coverage-exceptions` (default
`.e2e-coverage-exceptions.json`), `e2e-coverage-page-file` (default
`^page\.(js|jsx|ts|tsx)$` — the route-page marker regex; a Vite/React-Router SPA
keyed on `src/pages/<route>/index.tsx` passes `^index\.tsx$`),
`e2e-content-app-dirs` (default empty — opt-in e2e content-quality gate),
`e2e-content-spec-suffix` (default `.e2e.ts`), `e2e-content-exempt-globs`
(default `.journey.,.global.`), `e2e-content-min-assertions` (default `2`),
`e2e-content-exceptions` (default `.e2e-content-exceptions.json`).

### Next.js loading-coverage gate (opt-in)

In the App Router, a route segment shipping a `page.*` without a `loading.*`
renders NOTHING while the segment streams (prod) or compiles on demand (dev).
Point `nextjs-app-dirs` at your App Router root(s) and every `page.*` must have
a sibling `loading.*`; optionally set `loading-must-render` to a shared spinner
component name so an empty placeholder can't satisfy the gate. Needs no scripts
or install in the consumer — the gate only walks the checkout.

```yaml
    with:
      nextjs-app-dirs: apps/web/app
      loading-must-render: RouteLoading
```

### E2E page↔spec coverage gate (opt-in)

Ties e2e specs to pages by **co-location**: every route segment shipping a
`page.*` must have a co-located e2e spec (default suffix `*.e2e.ts`) somewhere in
its subtree, and every such spec must sit under a route segment (so no spec
floats free). Cross-cutting specs that don't belong to one page — journeys and
globals — are exempt via `e2e-coverage-exempt-globs` (default `.journey.`,
`.global.`).

Pages with no spec yet are grandfathered in a **shrink-only** JSON array
(`e2e-coverage-exceptions`, default `.e2e-coverage-exceptions.json`, a list of
route-segment dirs). The ratchet enforces the same policy as `.quality-exceptions`:

- **shrink-only** — the list may only lose entries; a *new* page can never be
  grandfathered (add its spec instead);
- **touch-must-fix** — if a PR changes any file under a still-listed segment
  (a rename or delete counts), that segment must be de-listed, i.e. get a spec;
- the gate also rejects a **stale** entry — one that is no longer a page, or that
  already has a spec — so the list stays honest and keeps shrinking.

Needs no scripts or install — the gate walks the checkout and diffs the
exceptions file against the base branch (`fetch-depth: 0`).

```yaml
    with:
      e2e-coverage-app-dirs: apps/web/app
      e2e-coverage-exceptions: apps/web/.e2e-coverage-exceptions.json
      # optional overrides:
      # e2e-coverage-spec-suffix: '.e2e.ts'
      # e2e-coverage-exempt-globs: '.journey.,.global.'
```

The affected-selection side (running only the specs a diff touches) is separate:
enable `run-affected-e2e` and provide a `test:e2e:affected` selector in the
consumer — with co-located specs the selector maps by directory, no manifest.

### E2E content-quality gate (opt-in)

The companion to the coverage gate. Coverage proves a spec **file** exists per
page; this proves the spec actually **exercises** the page instead of being a
`goto` + `toBeVisible` render smoke test. Point `e2e-content-app-dirs` at the
same root(s) and every non-exempt spec (default suffix `*.e2e.ts`) must:

1. perform **≥1 interaction** — `click` / `fill` / `press` / `selectOption` /
   `check` / `type` / `setInputFiles` / … (a nav-only spec has none);
2. carry **≥1 behavioral assertion** — a matcher other than the render-only
   `toBeVisible` / `toBeAttached` / `toBeInViewport` family. A positive
   `toBeHidden()` (asserting an element is absent — empty state, filtered out,
   gated) or a negated visibility check like `.not.toBeVisible()` both prove a
   state/transition and **count as behavioral**;
3. have **≥1 assertion after an interaction, within the same test** — the
   strongest cheap signal that the spec verifies a *state change*, not just the
   initial render (the check is per-`test()` block, so an action in one test
   can't borrow an assertion from another);
4. meet the **`e2e-content-min-assertions`** floor (default `2`).

Weak specs are grandfathered in a **shrink-only** JSON array
(`e2e-content-exceptions`, default `.e2e-content-exceptions.json`, a list of spec
file paths) with the same ratchet as the coverage gate — the list may only
shrink, and touching a listed spec forces it to be de-listed (i.e. strengthened).
Needs no scripts or install — pure static analysis of the spec source.

**This is a heuristic, not proof.** It stops *lazy* specs, not *adversarial*
ones: a spec author (or agent) told "you need an interaction and an assertion
after it" can satisfy the letter without testing anything meaningful. The
non-gameable measure is runtime coverage (instrument the e2e build, threshold
per page); treat this gate as the cheap first layer that raises the floor.

```yaml
    with:
      e2e-content-app-dirs: apps/web/app
      e2e-content-exceptions: apps/web/.e2e-content-exceptions.json
      # optional overrides:
      # e2e-content-spec-suffix: '.e2e.ts'
      # e2e-content-exempt-globs: '.journey.,.global.'
      # e2e-content-min-assertions: 2
```

## B. Required in the consumer repo

`package.json` scripts:

| Script | Purpose |
|--------|---------|
| `quality:complexity` | `eslint --config eslint.complexity.config.mjs .` (size/complexity/nested-loop/cognitive on source — also good on pre-commit) |
| `quality:dup` | `jscpd …` copy-paste detection |
| `quality:quarantine` | `node scripts/flaky-quarantine-check.mjs` |
| `quality:knip` | `node scripts/knip-gate.mjs` — knip behind a shrink-only ratchet (`.knip-exceptions.json`); fails only on NEW dead code |
| `quality:data-views` | `node scripts/data-views-gate.mjs` — DataViews backend-only ratchet (shrink-only exceptions file) — only if `run-data-views: true` |
| `test:e2e:reliability` | `node scripts/e2e-reliability.mjs` (re-run changed specs Nx) |
| `test:e2e:affected` | `node scripts/e2e-affected.mjs` (run only diff-affected specs) — only if `run-affected-e2e: true` |

Plus these files (copy from any consumer, e.g. `future-pay`):
`eslint.complexity.config.mjs`,
`eslint.quality.shared.mjs` (shared thresholds/ignores/globs/rule sets),
`.quality-exceptions` (per-repo grandfather list), `knip.json`,
`flaky-quarantine.json`, `scripts/e2e-reliability.mjs`,
`scripts/flaky-quarantine-check.mjs`, `tests/e2e/reporters/flaky-test-reporter.ts`,
and the devDeps `eslint-plugin-sonarjs`, `jscpd`, `knip`.

The flakiness gate is **not** in this list on purpose — its ruleset, runner, and
eslint toolchain are centralized (see below), so a consumer carries neither
`eslint.flakiness.config.mjs` nor `eslint-plugin-test-flakiness`.
For selective e2e (`run-affected-e2e: true`) also copy `scripts/e2e-affected.mjs`
and add your own `e2e-affected.json` (the per-repo source-path → spec map).

Failed-first ordering: the `e2e-affected` job persists Playwright's
`test-results/.last-run.json` across runs (per-ref cache, saved even on
failure). A consumer's `test:e2e:affected` selector can use it to run a quick
`playwright test --last-failed` phase before the affected set and bail early
when a previous failure still fails — see `future-pay`'s `e2e-affected.mjs`.
Selectors that ignore the file are unaffected. The cached path assumes
Playwright's default `outputDir` (`test-results/`, resolved from the repo
root); a consumer that overrides `outputDir` writes `.last-run.json` elsewhere
and gets no cross-run cache — keep the default (or symlink) to opt in.

Per-repo (NOT shared): `.quality-exceptions` (grandfathered offenders), the
jscpd `--threshold` baseline, and `e2e-affected.json` (feature→spec map).
Everything else is portable.

### Flakiness gate (central — no per-repo config)

The anti-flake ESLint gate is the one part of the quality suite that is fully
centralized: the tiered ruleset (`eslint.flakiness.config.mjs`), the baseline
runner, and the eslint + `eslint-plugin-test-flakiness` toolchain all live in
`12-apps/ci/.github/actions/flakiness-lint`. The `Flakiness` job pulls them from
there and lints **your** checkout, so updating the rules in `12-apps/ci` reaches
every repo on its next CI run — you never copy or bump the config or the plugin.

The consumer owns exactly one repo-specific artifact: `eslint-suppressions.json`,
the per-violation baseline of pre-existing offenders (native ESLint bulk
suppressions). It is stripped per-file on every run — any test file your PR
touches loses its exemption and must be fully clean. Seed it once:

```bash
# from your repo root, using the central config (no local devDeps needed):
npx --package eslint@9 --package eslint-plugin-test-flakiness@1 \
  --package @typescript-eslint/eslint-plugin@8 --package @typescript-eslint/parser@8 \
  --package globals@16 -- \
  eslint --config <path-to>/eslint.flakiness.config.mjs apps packages \
  --suppress-all --suppressions-location eslint-suppressions.json
```

Then commit `eslint-suppressions.json` and burn it down over time. Do **not**
copy the config into your repo — that would re-fork the ruleset you just
centralized.

**Targets & opt-out.** By default the gate lints `.` (works for single- and
multi-package repos). Pass `flakiness-targets: 'apps packages'` to the reusable
workflow to scope it. A repo not yet migrated can keep its own
`quality:flakiness` script — while that script exists the job runs it (legacy
path) instead of the central action, so migration is: delete the script + the
config, keep `eslint-suppressions.json`.

### `.quality-exceptions` ratchet (automatic)

The **Quality Exceptions Ratchet** job enforces the burn-down with no consumer
script — it runs whenever the repo has a `.quality-exceptions` file:

- **Shrink-only:** a PR may only REMOVE lines from `.quality-exceptions`, never
  add them. You cannot grandfather a new file — fix its issues instead.
- **Touch-must-fix:** if a PR changes a file that is still listed, the line must
  be removed in the same PR. Removing it makes the complexity/flakiness gate
  turn that file's findings into hard errors, so touching a grandfathered file
  forces it to be cleaned up.

Make this check required in branch protection (`Quality (reusable) / Quality
Exceptions Ratchet`) so the burn-down cannot be bypassed.

---

# Consuming the MCP contract gate

Separate again: a reusable gate (`mcp-contract.yml`) that keeps a repo's MCP tool
surface honest against its own HTTP endpoints. It runs in the CALLER's checkout
and only orchestrates — the app owns generation/validation behind three scripts.

The pattern it enforces: every app exposes its endpoints as an MCP server by
**generating one tool per operation from an OpenAPI spec** (produced from runtime
Zod schemas), and the MCP server is an **auth-proxy** that forwards each tool call
to the real endpoint carrying the caller's bearer token — so an agent gets exactly
the user's permissions, and authz stays in the endpoints. This gate guarantees the
generated surface never drifts from the endpoint surface.

**Shape (one runner for four gates).** `drift`, `lint`, `coverage` and `parity`
run as sequential STEPS of a single `MCP Contract Gates` job — one checkout, one
`pnpm install --frozen-lockfile`, one `pre-command` — not four jobs each
repeating that setup. Every gate step is guarded by `!cancelled() &&
steps.install.outcome == 'success' && steps.pre.outcome != 'failure'` plus its
own toggle. That means:

- **A failing gate does not hide the gates after it** — one run reports the whole
  inventory, and the job ends failed if any gate failed.
- **A failed install or a failed `pre-command` skips all four gates.** The
  `pre-command` usually builds something the `mcp:*` scripts import, so without
  this the job would report the real error once and then four identical
  `Cannot find module …` failures on top of it.
- The `pre-command` term is `!= 'failure'`, **not** `== 'success'`, because a
  caller that passes no `pre-command` leaves that step *skipped* — `== 'success'`
  would silently skip every gate and report green.

`store-compliance` stays a separate job on purpose: it reads the committed
manifest and needs neither the install nor the `pre-command`. The whole
`MCP Contract Gates` job is skipped when `run-drift`, `run-lint`, `run-coverage`
and `run-parity` are all false; and when `run-coverage` is the *only* one of the
four that is on and your repo has no `mcp:coverage` script, the job still starts
but skips the pnpm/Node setup, the install and the `pre-command` — see the
`mcp:coverage` row of the script table in **B. Required in the consumer repo**
below for exactly what that does and does not save.

Consequence for branch rules: the per-gate check runs (`MCP Drift`, `MCP Lint`,
`MCP Coverage`, `MCP Parity`) no longer exist — they are steps inside `MCP
Contract Gates`. Prefer requiring your own aggregation job (the `ci-success`
pattern in the *Consuming the Monorepo CI pipeline* section above) rather than
this workflow's internal job names, which are not part of the contract and may
be renamed or merged again. Note this is a preference, not a doc-wide rule: two
other sections here — the `.quality-exceptions` ratchet and the MCP test-coverage
gate — do tell you to require a reusable workflow's check by name. If you follow
that style for this gate, the only names that exist are `MCP Contract Gates` and
`MCP Store Compliance`.

## A. Caller job (add to your CI workflow)

```yaml
  mcp-contract:
    needs: static             # optional: gate on the static tier's change-detector
    if: needs.static.outputs.code == 'true'
    # Least-privilege on two axes (see the notes below): a read-only token, and
    # NO inherited secrets.
    permissions:
      contents: read
      # packages: read   # add ONLY if pnpm install pulls private GitHub Packages
    uses: 12-apps/ci/.github/workflows/mcp-contract.yml@v2
    with:
      # Build the MCP package / render the OpenAPI before the gate runs.
      pre-command: pnpm --filter @repo/mcp build
    # NOTE: intentionally no `secrets: inherit` — this gate needs no secrets.
```

**Secrets — pass none.** Do **not** add `secrets: inherit` to this caller. Every
job runs consumer-controlled code (dependency install, `pre-command`, and the
`mcp:*` scripts), so any inherited secret could be read by a compromised
dependency or script. `permissions` scopes only the `GITHUB_TOKEN`, **not** env
secrets — withholding `secrets: inherit` is the distinct control that protects
them. Design the scripts to run **offline**: generate the OpenAPI, diff the
manifest, and lint with no live DB or real credentials. If `mcp:parity` needs
configuration, pass non-secret test values as plain `env:` on the job.

**Private packages.** If your `pnpm install` pulls **private GitHub Packages**,
you need *both* the permission *and* the registry auth wiring — and both are
covered:

1. Grant `packages: read` in the caller (commented in the snippet above).
   Otherwise the permissions intersection strips package access and installs
   401/403 before any check runs.
2. Set the `github-packages-scope` input to your scope. The gate job then writes
   `~/.npmrc` pointing that scope at `npm.pkg.github.com` and authenticates with
   the job's own `GITHUB_TOKEN` **before** install — so no `.npmrc` or token
   setup is required in your repo, and no user secret is involved.

   ```yaml
   with:
     github-packages-scope: '@my-org'
   ```

Granting `packages: read` **without** setting the scope (or committing your own
`.npmrc`) still 401/403s — the permission alone does not configure the registry.

Prefer to wire it yourself? Commit an `.npmrc` in your repo mapping the scope to
`npm.pkg.github.com` with `${NODE_AUTH_TOKEN}` interpolation; it is used as-is and
you can leave `github-packages-scope` unset. **Cross-org** private packages are
not readable by the job `GITHUB_TOKEN` — those require a PAT, which (being a user
secret) must go through your own `.npmrc` wiring, not this input. Public-only
consumers set neither and are unaffected.

Inputs (all optional): `node-version` (default `24`), `run-drift` (default true),
`run-lint` (default true), `run-coverage` (default true — self-skips until the
`mcp:coverage` script exists), `run-parity` (default **false** — opt-in
in-process served-schema parity), `run-store-compliance` (default true),
`manifest-path`, `store-exceptions-path`, `pre-command`,
`github-packages-scope` (default empty — see Private packages below).

## B. Required in the consumer repo

`package.json` scripts:

| Script | Purpose |
|--------|---------|
| `mcp:check` | Regenerate the MCP tool manifest from the app's OpenAPI and **exit non-zero on drift** (typically: regenerate to a temp path, then `git diff --exit-code` the committed manifest). The load-bearing gate. |
| `mcp:lint` | Static lint of the exposed surface — no secret-bearing fields leak into tool schemas, every tool has an input schema, write tools are classified. Fails on violation. |
| `mcp:coverage` | Route/action coverage: every HTTP route the app serves must be registered on the MCP surface (or sit on a documented infra allowlist), and every server action/RPC must map to a registered operation or carry a reviewed exclusion. This is what makes the surface **complete**, not just non-drifting — without it a new endpoint ships silently outside the agent contract. The gate is on by default but only runs when the script exists (skips with a notice otherwise), so adoption is per-repo: define the script and the gate arms itself. What that skip costs, precisely: the probe runs before the pnpm/Node setup, so if `run-coverage` is the **only** enabled gate in `MCP Contract Gates` and the script is absent, the job skips the setup, the `pnpm install` and the `pre-command`, and costs one runner + one checkout + the probe. If any of `run-drift` / `run-lint` / `run-parity` is also on — the default — the install and `pre-command` run regardless, because those gates need them; the probe then saves only the coverage script's own runtime, not the setup. For a staged rollout — or to silence even the skip notice — callers can opt out explicitly with `run-coverage: false` (mirrors `run-parity`). |
| `mcp:parity` | (only if `run-parity: true`) Boot the MCP server in-process against the rendered OpenAPI and diff served tool schemas vs the manifest. |

## The store-compliance floor (no consumer script)

One gate in this workflow needs **nothing from the consumer** and cannot be
weakened by it: `store-compliance` reads the committed MCP manifest directly and
holds it to the rules the assistant directories enforce at review time. The
ruleset lives in `12-apps/ci/.github/actions/mcp-store-compliance`, so tightening
it here tightens every org repo on its next CI run.

It fails a manifest when any tool:

- lacks a human-readable `annotations.title`, or one of the three boolean hints
  (`readOnlyHint`, `openWorldHint`, `destructiveHint`) — the Anthropic directory
  requires the title and derives auto-permissions from the hints, and the Apps
  SDK guidelines list missing annotations as a frequent rejection;
- claims both `readOnlyHint` and `destructiveHint`;
- has a name longer than 64 characters, or no description;
- has a description that steers the model (ignore-previous, system-prompt
  references, "you must call…", discouraging other tools, encoded blobs);
- **accepts** a payment-card, government-identifier, credential, or
  precise-location field; or
- **returns** one without redacting it. `outputSchema` is advertisement only —
  most dispatchers forward the upstream body verbatim — so a narrowed response
  schema is not enough. The gate clears the field only when the tool declares it
  in `redactResponse`, i.e. when the server actually strips it.

Field names are matched word-wise after a camelCase split, deliberately
fail-closed: `verificationToken` and `api_key` are flagged, `tokenization` is
not. A false positive costs one documented line; a missed credential costs a
rejection or a leak.

Declare genuine exceptions per repo in `mcp-store-exceptions.json`, each with a
reason (`_`-prefixed keys are treated as comments). Entries that match no served
tool fail as stale:

```json
{
  "listStoreDomains": {
    "output": ["data.domains.verificationToken"],
    "reason": "DNS TXT ownership proof; grants no access and the operator must read it."
  }
}
```

Repos with no MCP manifest at `manifest-path` skip the job with a notice, so
this is safe on the floating `@v2` tag. Point it elsewhere with `manifest-path`,
or opt out with `run-store-compliance: false`.

Plus a committed source-of-truth pair the scripts operate on: the rendered
**OpenAPI** document and the **generated MCP tool manifest** (both regenerated by
`@repo/mcp` from the app's Zod-schema'd routes). Drift between endpoint schemas and
the manifest is exactly what `mcp:check` catches.

# Consuming the RBAC coverage gate

The access-control sibling of the MCP contract gate: a reusable gate
(`rbac-coverage.yml`) that keeps a repo's **authorization** surface complete. It
runs in the CALLER's checkout and only orchestrates — the app owns the coverage
logic behind one script.

The pattern it enforces: every access-controlled surface the app ships — each
guarded route/handler and each permission-bearing server action — either maps to
a **declared permission** in the RBAC model, or sits on a **reviewed exclusions
allowlist** (e.g. `rbac-exclusions.json`) with a reason. It's the RBAC analogue of
`mcp:coverage`: where that keeps the agent surface complete, this stops a new
endpoint silently shipping OUTSIDE the permission model (unguarded, or guarded by
an unregistered permission).

## A. Caller job (add to your CI workflow)

```yaml
  rbac-coverage:
    needs: static             # optional: gate on the static tier's change-detector
    if: needs.static.outputs.code == 'true'
    # Least-privilege on two axes (see the MCP notes above): a read-only token,
    # and NO inherited secrets.
    permissions:
      contents: read
      # packages: read   # add ONLY if pnpm install pulls private GitHub Packages
    uses: 12-apps/ci/.github/workflows/rbac-coverage.yml@v2
    with:
      # Build the RBAC package before the gate runs, if it needs one.
      pre-command: pnpm --filter @repo/rbac build
    # NOTE: intentionally no `secrets: inherit` — this gate needs no secrets.
```

**Secrets — pass none.** Same rule and rationale as the MCP gate: every job runs
consumer-controlled code, so withhold `secrets: inherit`; `permissions` scopes
only the `GITHUB_TOKEN`, not env secrets. `rbac:coverage` is a **static** analysis
of the route/action surface vs the permission registry — design it to run offline
(no live DB or real credentials).

**Private packages.** Identical wiring to the MCP gate — grant `packages: read`
and set `github-packages-scope: '@my-org'` (see that section above). Public-only
consumers set neither.

Inputs (all optional): `node-version` (default `24`), `run-coverage` (default
true — self-skips with a notice until the consumer defines the script; set
`false` to opt out explicitly), `pre-command`, `github-packages-scope` (default
empty — see the MCP Private-packages section), `package-dir` (default `.` — the
directory whose `package.json` holds the `rbac:coverage` script; point it at a
workspace package, e.g. `apps/web`, if the script lives there).

The self-skip is only for a **valid** manifest that hasn't adopted the script
yet. A `package.json` that is **missing, unreadable, or malformed** at
`package-dir` is a hard **failure** (not a silent skip), so a broken consumer
config surfaces instead of quietly disabling the gate.

## B. Required in the consumer repo

`package.json` script:

| Script | Purpose |
|--------|---------|
| `rbac:coverage` | Enumerate the guarded routes/handlers + permission-bearing server actions and **exit non-zero** if any is neither mapped to a declared permission nor carried on the reviewed exclusions allowlist. On by default but only runs when the script exists (skips with a notice otherwise), so adoption is per-repo: define the script and the gate arms itself. |

Plus the committed source-of-truth the script operates on: the **permission
registry** (the app's declared permissions) and a **reviewed exclusions file**
(e.g. `rbac-exclusions.json`) — the consumer owns this file and its shrink policy.

# Consuming the entitlement-gate coverage gate

The plan-tier sibling of the RBAC gate: a reusable gate
(`entitlements-coverage.yml`) that keeps a repo's **entitlement** surface
complete. It runs in the CALLER's checkout and only orchestrates — the app owns
the coverage logic behind one script.

The pattern it enforces: every routed page the app ships either declares the
**plan feature** that gates it, or sits on a **reviewed exceptions allowlist**
with a reason.

Why it is worth a gate of its own, next to `rbac:coverage`: the two failures look
nothing alike. An unguarded route is a security hole, and it turns up in an
audit. An **ungated page** is a revenue hole and turns up nowhere — the page just
works, the tier meant to unlock it sells nothing, and the omission is
indistinguishable from a deliberate decision. This gate forces the distinction:
"ungated" has to be written down where a reviewer sees it.

## A. Caller job (add to your CI workflow)

```yaml
  entitlements-coverage:
    needs: static             # optional: gate on the static tier's change-detector
    if: needs.static.outputs.code == 'true'
    # Least-privilege on two axes (see the MCP notes above): a read-only token,
    # and NO inherited secrets.
    permissions:
      contents: read
    uses: 12-apps/ci/.github/workflows/entitlements-coverage.yml@v2
    with:
      package-dir: apps/admin   # where entitlements:coverage is defined
      install: false            # the script is plain node with no dependencies
    # NOTE: intentionally no `secrets: inherit` — this gate needs no secrets.
```

**`install: false` is the interesting one.** Write the coverage script as plain
node that reads the route tree and the feature catalog as text, and the gate
costs a checkout plus a node — not a full monorepo install. That is the
difference between a ~20s lane and a multi-minute one, on a check that runs on
every PR. Leave `install` at its default `true` if the script imports anything;
a script that needs deps and runs without them fails loudly on the missing
import rather than silently passing.

**Secrets — pass none.** Same rule and rationale as the MCP and RBAC gates: every
job runs consumer-controlled code, so withhold `secrets: inherit`; `permissions`
scopes only the `GITHUB_TOKEN`, not env secrets. `entitlements:coverage` is a
**static** analysis of the route tree vs the feature catalog — design it to run
offline (no live DB or real credentials).

**Private packages.** Identical wiring to the MCP gate — grant `packages: read`
and set `github-packages-scope: '@my-org'` (see that section above). Ignored when
`install: false`, since nothing is installed. Public-only consumers set neither.

Inputs (all optional): `node-version` (default `24`), `run-coverage` (default
true — self-skips with a notice until the consumer defines the script; set
`false` to opt out explicitly), `install` (default true), `pre-command`,
`github-packages-scope` (default empty), `package-dir` (default `.` — the
directory whose `package.json` holds the `entitlements:coverage` script; point it
at a workspace package, e.g. `apps/admin`, if the script lives there).

The self-skip is only for a **valid** manifest that hasn't adopted the script
yet. A `package.json` that is **missing, unreadable, or malformed** at
`package-dir` is a hard **failure** (not a silent skip), so a broken consumer
config surfaces instead of quietly disabling the gate.

## B. Required in the consumer repo

`package.json` script:

| Script | Purpose |
|--------|---------|
| `entitlements:coverage` | Enumerate the routed pages and **exit non-zero** if any is neither gated by a declared plan feature nor carried on the reviewed exceptions allowlist. On by default but only runs when the script exists (skips with a notice otherwise), so adoption is per-repo: define the script and the gate arms itself. |

Plus the committed source-of-truth the script operates on: the **feature catalog**
(the app's declared plan features) and a **reviewed exceptions file** (e.g.
`entitlement-gate-exceptions.json`) — the consumer owns this file and its shrink
policy. Worth cross-checking in the same pass, since each is a way for the gate
to pass while the product is wrong: a gate naming a feature key the catalog does
not declare (an unknown key typically resolves "not supported", which most
implementations render UNLOCKED), and a navigation entry that advertises a
feature no gated page actually owns.

# Consuming the MCP test-coverage gate

The third MCP sibling: a reusable gate (`mcp-test-coverage.yml`) that keeps a
repo's **served** MCP tool surface **tested**. It runs in the CALLER's checkout
and only orchestrates — the app owns the coverage logic behind one script.

The contract gate proves the surface is complete and internally consistent; it
cannot prove a tool works. A live smoke run can, but it needs a real deployment
and a real token, so it can never be a CI gate. This closes the part CI *can*
answer offline — every served tool has a test — and, more importantly, stops the
debt growing while the rest is being paid down.

**The ratchet is the gate.** The exemptions list is shrink-only and enforced by
the same two rules as the [`.quality-exceptions` ratchet](#quality-exceptions-ratchet-automatic):

- **Shrink-only:** a PR may only REMOVE entries, never add them. You cannot
  grandfather a new tool — write its test instead.
- **Touch-must-fix:** if a PR changes the source behind a still-listed tool, the
  entry must be removed in the same PR — which means the test gets written.

One exception, and only one: on the **adoption PR** — where the exemptions file
does not exist at the merge base — the initial baseline is accepted with a
notice, since otherwise the rule would demand the entire debt be paid before the
ratchet could start. From the next PR onward the file exists at the base and
shrink-only applies with no exception. A file left holding only comments counts
as no file at all, so a repo that reaches full coverage can keep the header
without failing its own gate.

Make this check required in branch protection (`MCP Test Coverage (reusable) /
MCP Test Coverage`) so the burn-down cannot be bypassed.

## A. Caller job (add to your CI workflow)

```yaml
  mcp-test-coverage:
    needs: static             # optional: gate on the static tier's change-detector
    if: needs.static.outputs.code == 'true' && contains(fromJSON(needs.static.outputs.matched), 'mcp')
    # Least-privilege on two axes (see the MCP notes above): a read-only token,
    # and NO inherited secrets.
    permissions:
      contents: read
      # packages: read   # add ONLY if pnpm install pulls private GitHub Packages
    uses: 12-apps/ci/.github/workflows/mcp-test-coverage.yml@v2
    with:
      package-dir: apps/web
      exemptions-file: apps/web/mcp/mcp-test-exemptions
    # NOTE: intentionally no `secrets: inherit` — this gate needs no secrets.
```

**Secrets — pass none.** Same rule and rationale as the other two gates: every
job runs consumer-controlled code, so withhold `secrets: inherit`; `permissions`
scopes only the `GITHUB_TOKEN`, not env secrets. `mcp:test-coverage` is a
**static** analysis of the tool registry vs the test tree — design it to run
offline.

**Private packages.** Identical wiring to the MCP contract gate — grant
`packages: read` and set `github-packages-scope: '@my-org'`. Public-only
consumers set neither.

Inputs (all optional): `node-version` (default `24`), `run-coverage` (default
true — self-skips with a notice until the consumer defines the script; set
`false` to opt out explicitly), `pre-command`, `github-packages-scope`,
`package-dir` (default `.`), and `exemptions-file` (default
`mcp-test-exemptions`, resolved from the repo ROOT — not from `package-dir`).

The ratchet runs on `pull_request` events only, since it needs a base ref to diff
against, and no-ops when the exemptions file is absent — so a repo that reaches
full coverage simply deletes the file. It runs even when the coverage step
FAILED: "the list grew" is usually *why* it failed, and reporting the symptom
while hiding the policy breach would be the wrong way round.

## B. Required in the consumer repo

`package.json` script:

| Script | Purpose |
|--------|---------|
| `mcp:test-coverage` | Enumerate the **served** tools and **exit non-zero** if any is neither tested nor carried on the exemptions list, or if any exemption has gone stale (its tool is now tested, is now withheld, or no longer exists). Called again with `--exempt-files`, print the source file behind each exempt tool — one repo-relative path per line — which is what touch-must-fix diffs against. On by default but only runs when the script exists (skips with a notice otherwise). |

Plus the committed **exemptions file** (one entry per line, `#` comments
ignored). What counts as "tested" is deliberately the consumer's call — this
workflow never looks at a test. Note that tightening that definition later only
moves tools out of `tested`, and the ratchet forbids paying for that with new
entries: a tightened definition must be paid for with tests, in the PR that
tightens it.

# Consuming the Next.js prod-smoke gate

A reusable gate (`nextjs-prod-smoke.yml`) that builds a Next.js app for
**production** and boots the standalone server to prove it actually comes up.

Why it's separate from e2e: Playwright runs against `next dev`, which does not
enforce the production runtime — the RSC server→client serialization boundary,
env validation, or a real standalone boot. So a class of defects passes e2e yet
500s in prod (a server component passing a **function-valued prop** across the RSC
boundary, a missing prod env var, a Prisma client that only inits under dev). This
lane catches that class in CI.

**Honest scope:** only the build+boot **scaffold** is centralized (install →
pre-command → prod build → run a consumer smoke script). WHAT to probe — which
endpoints/pages must 200, how to mint an auth cookie, how to seed a throwaway DB —
is app-specific and stays your `smoke-script` (default `prod:smoke`).

## A. Caller job (add to your CI workflow)

```yaml
  prod-smoke:
    needs: static             # optional: gate on the static tier / a change-detector
    if: needs.static.outputs.code == 'true'
    permissions:
      contents: read
      # packages: read   # add ONLY if pnpm install pulls private GitHub Packages
    uses: 12-apps/ci/.github/workflows/nextjs-prod-smoke.yml@v2
    with:
      pre-command: pnpm --filter @repo/shared-helpers prisma:generate
      build-command: SKIP_ENV_VALIDATION=1 USE_FILE_DB=1 pnpm turbo run build --filter=web
      # smoke-script: prod:smoke     # package.json script to probe + run (default)
    # NOTE: intentionally no `secrets: inherit` — this gate needs no secrets.
```

**Secrets — pass none.** Same rule and rationale as the MCP contract gate (see
above): every job runs consumer-controlled code, so withhold `secrets: inherit`;
`permissions` scopes only the `GITHUB_TOKEN`, not env secrets. The smoke must boot
against a **throwaway** local DB (e.g. PGlite) and a self-minted cookie — no live
DB or real credentials. Bake non-secret build/runtime flags inline in
`build-command` (`SKIP_ENV_VALIDATION=1`, `USE_FILE_DB=1`).

**Private packages.** Identical wiring to the MCP gate — grant `packages: read`
and set `github-packages-scope: '@my-org'`. Public-only consumers set neither.

Inputs (all optional): `node-version` (default `24`), `run-smoke` (default true —
self-skips with a notice until the `smoke-script` exists; set `false` to opt out),
`smoke-script` (default `prod:smoke`), `build-command` (the prod build; empty
skips the build step), `pre-command`, `github-packages-scope`, `package-dir`
(default `.` — the directory whose `package.json` holds the `smoke-script`; point
it at a workspace package, e.g. `apps/web`, if the script lives there), and
`pglite-template-migrations` (empty by default — a hashFiles() glob over the
consumer's committed migrations; when set, the job caches the PGlite schema
template its throwaway-DB provisioning copies from, so the smoke skips the
initdb + migration replay on a warm key; needs no secrets).

The self-skip is only for a **valid** manifest that hasn't adopted the script
yet. A `package.json` that is **missing, unreadable, or malformed** at
`package-dir` is a hard **failure** (not a silent skip), so a broken consumer
config surfaces instead of quietly disabling the gate.

## B. Required in the consumer repo

`package.json` script:

| Script | Purpose |
|--------|---------|
| `prod:smoke` (or your `smoke-script` name) | Boot the production build (the `build-command` above produced it) against a throwaway DB, mint any auth cookie it needs, GET the key public + guarded endpoints/pages, and **exit non-zero** if any probe fails or the server logs a serialization/runtime error. Owns the endpoint list, seeding, and boot. Probed for existence; the job self-skips if absent. |

---

# Consuming the cost report & change detection

Two reusable workflows — `cost-report.yml` (one always-current PR comment
estimating the PR's runner-minute spend) and `detect-changes.yml` (caller-declared
path categories → per-category booleans for job `if:`) — plus the concurrency
snippet every caller should own. They are documented in full, with an end-to-end
wiring example, in **[README.md](./README.md#cost--smart-execution)**.

Two things to read before wiring `detect-changes.yml` in:

- If your repo already calls `monorepo-static.yml`, put the categories in its
  `extra-filters` input instead of adding a second detector job — see the
  FUT-468 note in the *Monorepo CI pipeline* section above, which is the same
  billed-minute regression.
- **Both need an explicit `permissions:` block on the calling job.**
  `detect-changes.yml` needs `contents: read` + `pull-requests: read`;
  `cost-report.yml` needs `pull-requests: write` + `actions: read` and
  `secrets: inherit` (no PAT). A called workflow may not request more than its
  caller grants, and getting this wrong does **not** fail gracefully — GitHub
  rejects the whole run at startup with no jobs, no logs, and no annotation
  naming the missing scope. A job that inherits a workflow-level
  `contents: read` is exactly that case.

Both live on `@v2`, which is the supported major — `v1` is frozen and no longer
advances (see **Versioning** in the README).

# Keeping a bundle budget from being loosened quietly

A bundle budget is a ledger of ceilings committed next to the code and
re-measured on every build. The good ones fail in **both** directions — over the
ceiling, and *stale* when the bundle shrank and the number did not — because a
ceiling drifting above the truth has quietly stopped gating.

That stale half is also the hole. It requires an `--update` that rewrites the
ledger from the current measurement, and the same command raises the ceilings as
happily as it lowers them. So the cheapest exit from a red budget is the command
the failure message just taught you:

```
eager raw is 812.4 KiB, over the 737.4 KiB ceiling by 75.0 KiB.
  → pnpm quality:bundle:update      # green again, two numbers up, nobody decided
```

The gate can *ask* the author not to ("check what the entry chunk gained before
raising this"). Prose is not a gate, and the one thing a local script cannot see
is the number the ledger used to hold.

A diff can. `bundle-ceiling-guard` reads the ledger at the merge base and at
HEAD and holds one rule:

> **Tightening is free. Loosening costs a sentence.**

Loosening means a ceiling that rose, a floor that fell, a limit that vanished, or
a surface that stopped being measured at all — that last one because a gate you
can delete in one line is not a gate, and deleting it is the loosest move on the
board.

## A. Caller job

Needs the merge base, so pair it with `fetch-base`:

```yaml
jobs:
  bundle-ceiling:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0          # the guard diffs; a shallow tree has no base
      - id: base
        uses: 12-apps/ci/.github/actions/fetch-base@v2
      - uses: 12-apps/ci/.github/actions/bundle-ceiling-guard@v2
        with:
          ledger: .bundle-budget.json
          base-ref: ${{ steps.base.outputs.merge-base }}
          # ceiling-keys: raw,brotli   # may only go DOWN  (defaults)
          # floor-keys: chunks         # may only go UP
```

It builds nothing and measures nothing — your own budget script stays the single
implementation of that, so the two can never disagree about whether a tree
passes. This is node builtins reading two JSON blobs out of git, and runs in
about a second.

Put it where **no paths filter can skip it** (this org's repos use a
`ci-success`-style job with `if: always()`). A budget is a completeness property:
when its trigger misses, the result is not a red run but *no run at all*.

## B. What the ledger must look like

Any JSON with a `surfaces` object keyed by surface name. Which keys are limits is
yours to declare, because only you know which of your numbers is a maximum:

```jsonc
{
  "surfaces": {
    "storefront": {
      "dist": "apps/client/dist",
      "raw": 737414,      // ceiling-key: may only go down
      "brotli": 204344,   // ceiling-key
      "chunks": 4         // floor-key: recombining cacheable chunks into one is
                          // a regression that leaves every byte total untouched
    }
  }
}
```

Everything not named in `ceiling-keys` / `floor-keys` is ignored, so a `measured`
block that moves on every build costs nothing.

## C. Loosening one on purpose

Sometimes the bytes genuinely have to move. Record it against the surface:

```jsonc
"loosened": {
  "raw": 760000,
  "why": "The PIX QR encoder moved onto first paint: the shopper cannot pay without it, so deferring it would trade bytes for a broken checkout."
}
```

Two rules, and both exist because an exemption list is where things go to be
forgotten:

- **It must name the new value.** The moment the ceiling moves again the recorded
  number no longer matches, and the next author owes their own sentence about
  their own regression. One raise, one argument.
- **It must read like an argument.** Empty, a bare label, or an opener like
  `TODO` / `TBD` / `n/a` / `WIP` is refused. (`Because <the reason>` is fine —
  only a bare `because` is not. A rule that rejected real prose would teach worse
  writing, not tighter limits.)

Retiring a surface takes the same sentence, at the top level, since there is no
surface left to hang it on:

```jsonc
"retired": { "storefront": { "why": "..." } }
```

## D. What it will not do

- It never fails a diff that only **tightens** — that is the ratchet working, and
  it must stay free or nobody will ratchet.
- A ledger absent from the base is an **adoption**, not a violation: there is no
  previous number to loosen, so the first PR to add one passes.
- Everything else fails closed. A head ledger that is missing, unreadable or
  malformed is an error, because a guard that cannot read what it guards must
  never report success.

# An APK that carries only what it declares

What an Android app ships is decided by its libraries as much as by its own
code. A sound library can bring an audio permission, a video player and
the `WebView` that player draws subtitles with, and nothing in the app's diff
says so. A store or a device maker reads the APK, so this check does too.

`apk-policy` opens the built APK (its merged manifest, every `classes*.dex`, its
native libraries and its JavaScript bundle) and fails on anything the policy in
your repository does not declare. It uses node builtins only and needs no
Android SDK.

From `expo-apk.yml`, name the policy. The build then fails before the APK is
uploaded:

```yaml
    with:
      app-path: apps/courier
      apk-policy: apps/courier/apk-policy.json
```

From a job of your own:

```yaml
      - uses: 12-apps/ci/.github/actions/apk-policy@v2
        with:
          apk: out/app-release.apk
          policy: apps/courier/apk-policy.json
```

The policy, with every field optional:

```json
{
  "permissions": ["android.permission.INTERNET"],
  "exportedComponents": ["${applicationId}.MainActivity"],
  "nativeLibraries": ["libhermesvm.so"],
  "forbiddenPackages": ["androidx.media3"],
  "forbiddenClasses": {
    "android.webkit.WebView": {
      "allowedMethods": { "findAddress": "a static text parser, it opens no page" }
    }
  },
  "forbiddenBundleText": ["dangerouslySetInnerHTML"]
}
```

- `permissions`, `exportedComponents` and `nativeLibraries` are **closed lists**:
  whatever the APK has beyond them fails, so a new library's permission is read
  by a person before it ships.
- `forbiddenClasses` fails on a class that extends the named one and on any call
  to it. A call that is not the refused use is allowed by method, with its reason.
- `forbiddenBundleText` finds text a Hermes or plain bundle holds, whether it is
  kept in one byte a letter or in two. It says the
  text is there, not that it runs.
- A field you leave out is not checked, and the job summary says so. An unknown
  field, a value of the wrong shape, a class name that could match nothing
  (`com/player`, `com.player.*`), an empty policy and an APK that cannot be read
  are errors (exit 2).

It reads names. An interface, a class that is only named and never called, and
a view named in a layout file are not looked at. A class loaded by reflection from a string is not seen, and an
obfuscated build renames an app's and a library's own packages, so a
`forbiddenPackages` entry finds nothing there. Framework classes such as
`android.webkit.WebView` keep their names.

# Job timeouts (nothing to configure)

Every job these workflows define carries `timeout-minutes`. Without one a job
runs to GitHub's six-hour default, and a hang is then indistinguishable from
work: the check never resolves, auto-merge waits on it, and nothing anywhere
says which of the two it is.

**A consumer cannot fix this from its own repo.** `timeout-minutes` is rejected
on a job that calls a reusable workflow — actionlint puts it exactly:

```
when a reusable workflow is called with "uses", "timeout-minutes" is not
available. only following keys are allowed: "name", "uses", "with",
"secrets", "needs", "if", and "permissions"
```

So a caller's own guard can only ever bound the jobs it defines itself, and the
lanes it delegates here stay unbounded no matter what it does. That is why the
bound lives on this side, and why `.github/workflows/__tests__/job-timeouts.test.mjs`
fails the build if a new job here ships without one.

The defaults are sized from observed maxima times generous headroom, on purpose:
these bound a HANG, not slowness. A bound tight enough to trip a slow-but-working
run converts a rare infrastructure stall into routine flakiness, which is worse
than the thing it catches. So when a lane legitimately gets slower, **raise the
bound rather than shave it.**

The short lanes are fixed. The lanes whose cost scales with YOUR suite — the one
thing this repo cannot observe — take an override:

| workflow | input | default | covers |
|---|---|---|---|
| `monorepo-tests.yml` | `unit-timeout-minutes` | `45` | each unit shard |
| `monorepo-tests.yml` | `integration-timeout-minutes` | `60` | each integration shard (boots a DB first) |
| `monorepo-tests.yml` | `build-timeout-minutes` | `45` | the build job |
| `monorepo-static.yml` | `lint-timeout-minutes` | `30` | lint |
| `monorepo-static.yml` | `type-check-timeout-minutes` | `30` | type-check |
| `monorepo-static.yml` | `retry-gate-timeout-minutes` | `20` | the retry gate |
| `quality.yml` | `static-gates-timeout-minutes` | `45` | the whole gate set |
| `quality.yml` | `e2e-timeout-minutes` | `60` | both e2e jobs |
| `package-gates.yml` | `timeout-minutes` | `15` | your own gate scripts |

Each bounds ONE job, not the lane as a whole — a sharded suite gets the bound
per shard.

```yaml
  tests:
    uses: 12-apps/ci/.github/workflows/monorepo-tests.yml@v2
    with:
      integration-timeout-minutes: 90   # migrations + PGlite on a big schema
```

### A package whose type check needs most of the runner

Off a pull request, Type Check runs `turbo run check-types` over every package,
and turbo starts up to ten of them at once. Each package's `tsc` caps only its
own heap (`--max-old-space-size`), so several together can exceed the host's
memory without any one reaching its cap: the job dies with exit 137 and no heap
error. Name the package that dominates in `type-check-alone`, and the full type
check runs every other package first, in parallel, then that one by itself:

```yaml
  static:
    uses: 12-apps/ci/.github/workflows/monorepo-static.yml@v2
    with:
      type-check-alone: web   # 10.7 GB alone; with admin's 3.5 GB it OOM-killed a 14.1 GB slot
```

Pull requests (`--affected`) are unchanged. It costs the full run the length of
that package's own check, since nothing runs beside it.

`type-check-legs` does the same split in parallel, one slot per leg, so neither
the peaks nor the wall times add up. Each leg is a job of its own, named by the
leg, running `turbo run check-types <filter>`; the filters should partition the
workspace, and exactly one leg writes the turbo cache pull requests restore:

```yaml
  static:
    uses: 12-apps/ci/.github/workflows/monorepo-static.yml@v2
    with:
      type-check-legs: >-
        [{"name": "Type Check", "filter": "--filter=!web"},
         {"name": "Type Check · web", "filter": "--filter=web", "save-cache": false}]
```

Off a pull request only: a pull request, and a caller that passes nothing, keep
one job named Type Check. A leg's filter takes only `--filter=…` arguments; the
job fails on anything else. Each extra leg pays its own checkout, install and
pre-typecheck command (about a minute on future-pay's fleet).

**A slot that runs out of memory is a lane to fix, never a bigger machine to
buy** (future-pay's owner, 2026-12-02). Split the work with `type-check-legs`,
cap what runs at once (`TURBO_CONCURRENCY` from `pre-typecheck-command`), or
shrink the program; `memory-runner` is deprecated for that reason.

# Running your own gate scripts

`package-gates.yml` runs the gate scripts a consumer already owns. It supplies
only the SHAPE every ratchet needs and none of them should hand-roll: checkout,
pnpm, Node, npm auth, `pnpm install --frozen-lockfile`, least-privilege
permissions and a bounded timeout.

The sibling gates here (`rbac-coverage.yml`, `entitlements-coverage.yml`,
`mcp-test-coverage.yml`) each wrap exactly ONE named script. A consumer adding a
ratchet of its own had nowhere to put it, so it copied ~30 lines of setup into
its own `ci.yml` — once per gate. That copy is the part that rots: it is where a
Node version drifts, where the pnpm 10 userconfig trap gets forgotten, and where
a missing `timeout-minutes` lets a hang burn six hours.

```yaml
jobs:
  ratchets:
    # A budget is a COMPLETENESS property: any file can move a counted line, and
    # a budget going stale is a failure with no touched path at all. Run it
    # unconditionally — a paths filter that misses here means NO run, not a red
    # one.
    if: always()
    permissions:
      contents: read
    uses: 12-apps/ci/.github/workflows/package-gates.yml@v2
    secrets:
      NPM_TOKEN: ${{ secrets.NPM_TOKEN }}   # only if your install resolves restricted packages
    with:
      name: Ratchets
      gates: |
        A batched State API seed says what its order is|pnpm quality:seed-order
        The gate still recognises a batched seed|node --test scripts/__tests__/e2e-seed-order.test.mjs
```

**Write the LABEL as the property, not the script name.** It is what a failure
is reported as (`::error title=<LABEL>::`), and "A batched seed says what its
order is" is a sentence someone can act on where `seed-order` is not.

**Every gate runs.** A failing gate does not abort the ones after it; the job
runs them all and fails at the end naming each that failed. A budget sweep
usually trips several ratchets at once, and reporting one per push turns one fix
into four.

Only the FIRST `|` splits, so a command may contain pipes. Blank lines and `#`
comments are ignored. A line with no separator is an ERROR rather than a command
with a blank label — a gate nobody can name in a failure is what the label
exists to prevent, and an empty `gates` list is an error for the same reason: a
caller that runs nothing must not read as passing.

| input | default | what it is for |
|---|---|---|
| `gates` | *required* | the gates, one `LABEL\|COMMAND` per line |
| `name` | `Package Gates` | job display name, so several callers stay distinguishable |
| `node-version` | `24` | Node for the gates |
| `package-dir` | `.` | directory the gates run from; install still runs at the root |
| `install` | `true` | set false for gates that are pure Node builtins |
| `pre-command` | `''` | shell run after install, before the gates (e.g. build a package) |
| `timeout-minutes` | `15` | bound so a hang fails in minutes, not six hours |
| `github-packages-scope` | `''` | scope served by GitHub Packages (needs `packages: read`) |

## Already inside a job? Use the action

When the gate wants something the job just produced — a build, a dist — calling
the workflow would pay for a second checkout and install to redo it. Use the
composite action directly instead:

```yaml
      - name: The storefront's critical path holds only what it declares
        uses: 12-apps/ci/.github/actions/package-gates@v2
        with:
          gates: |
            The critical path holds only what it declares|pnpm quality:eager
```

Same runner, same reporting, no setup — it assumes the job has already done it.

**Secrets:** the workflow takes `NPM_TOKEN` only, and only because a restricted
install needs it. Every gate is consumer-controlled code, so nothing else may be
passed; `permissions: contents: read` scopes the GITHUB_TOKEN but does NOT
protect env secrets, and withholding `secrets: inherit` is the separate,
necessary control.

# Fetching a PR base you can actually diff against

The reusable workflows here already do this for their own lanes. This section is
for a repo that runs **its own** `turbo --affected` job, or any gate that diffs
against the base.

**Never `git fetch --depth=<n> origin <base>` for that.** A depth-limited fetch
does not simply fetch less: on a complete checkout it *grafts the repository
shallow* (git writes `.git/shallow`), and merge-base traversals across the graft
point then fail outright. Measured on a scratch repo pair:

```
is-shallow after a full clone:       false
merge-base BEFORE the depth-1 fetch: 9f1a52c…   ← the branch point was right there
is-shallow AFTER the depth-1 fetch:  true
merge-base AFTER the depth-1 fetch:  fatal: no merge base
```

The repository *had* the answer and the fetch threw it away. Both directions of
the fallout are green, which is what makes it expensive to notice:

- `turbo --affected` prints `unable to detect git range, assuming all files have
  changed` and runs **every** package — a full run wearing the word "affected";
- a gate that greps a three-dot diff and swallows errors (`|| true`) sees an
  empty file list and **skips itself**, reporting success.

A bigger number is not the fix — `--depth=50` only moves the cliff to the branch
that diverged 51 commits ago, and it fails the same silent way. Use the action:

```yaml
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0          # or leave it shallow; the action deepens as needed

      - name: Fetch the base
        id: base
        if: ${{ github.event_name == 'pull_request' }}
        uses: 12-apps/ci/.github/actions/fetch-base@v2

      - name: Build
        run: pnpm turbo run build --affected
        env:
          # Pin turbo to a SHA that exists locally. Left alone it resolves
          # GITHUB_BASE_REF by NAME, and a pull request checkout has no local
          # `main` branch — the same "assume everything changed" full run,
          # reached by another route. turbo honours the PAIR, not
          # TURBO_SCM_BASE alone.
          TURBO_SCM_BASE: ${{ steps.base.outputs.base-sha }}
          TURBO_SCM_HEAD: HEAD
```

It leaves `FETCH_HEAD` at the base tip (so an existing three-dot diff keeps
working unchanged), deepens only when the checkout was genuinely shallow, and
outputs `merge-base` and `base-sha`.

**Treat an empty output as "run everything", never as "nothing changed".** Both
outputs are empty only when the histories are unrelated — precisely the case
where narrowing would be a silent skip. Needs `node` on the runner (every
GitHub-hosted runner has it).

# Consuming the Terminology check

One word per concept. The repo keeps a glossary (the word to use, the words not
to), and a pull request that adds a forbidden word fails with the substitute on
the finding: `"entregador" → use "motoboy"`. The mechanism is the
[`terminology`](./.github/actions/terminology/README.md) action; the glossary
is the consumer's, one JSON file, and nothing here knows its words.

## A. Caller job

```yaml
on:
  pull_request:

jobs:
  terminology:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@v4
      - id: base
        uses: 12-apps/ci/.github/actions/fetch-base@v2
      - uses: 12-apps/ci/.github/actions/terminology@v2
        with:
          config: docs/glossary.json
          base-ref: ${{ steps.base.outputs.base-sha }}
```

No install and no build: one Node process that reads files and git. The action
does not check out or fetch, so the job provides the base itself (`fetch-base`
as above, or `fetch-depth: 0` with `base-ref: origin/<base branch>`).

**Run it on pull requests only when a term is enforced on `new` lines.** Such a
term is judged on the lines added since the merge base, and a push to the
default branch has none to count from. With no `base-ref` the step fails
(exit 2) rather than skip those terms. A glossary whose every term is enforced
on `all` lines needs no base and can run on any event.

## B. Required in the consumer repo

The glossary, at the path given as `config`:

```json
{
  "include": ["apps/*/src/**/*pt-BR*.ts", "docs/help/**"],
  "exclude": ["**/__tests__/**"],
  "skipLines": ["keywords:"],
  "terms": [
    { "use": "motoboy", "avoid": ["entregador", { "word": "entregadores", "use": "motoboys" }],
      "autofix": true, "enforce": "new", "reason": "A pessoa que entrega é sempre \"motoboy\"." },
    { "use": "ficha técnica", "definition": "A composição de um produto." }
  ]
}
```

Every key, the strict validation, and what is read in a code file (the text of
string and template literals only, never a comment, a key, an import path or a
slug) are in the action's README. Three things decide whether adoption is calm:

- **Start a term on `"enforce": "new"`.** Existing copy passes, new lines fail,
  and the sweep that rewrites the old lines is a pull request of its own. Move
  the term to `all` when the sweep has merged.
- **Turn `autofix` on only for a swap that is always right.** A plural, a
  feminine or a phrase with a different article gets its own entry
  (`{ "word": "entregadora", "autofix": false }`).
- **A moved line is a new line.** Renames are not followed, so a file moved in
  the same pull request is judged whole for `new` terms.

## C. The same check on a laptop, and before the commit

The CLI is the action's script, run from a checkout of this repository
(`<ci>`), with nothing to install:

```bash
node <ci>/.github/actions/terminology/check.mjs --config docs/glossary.json --base origin/main
node <ci>/.github/actions/terminology/check.mjs --config docs/glossary.json --base origin/main --fix
```

`--fix` rewrites what the glossary marks as safe and reports the rest. In a
pre-commit hook, `--staged --fix` reads the index, rewrites the working tree and
prints `fixed: <path>` for each file to stage again; a file with unstaged
changes is left alone and stays a finding. The hook snippet is in the README.

## D. What it will not do

It judges literals, not JSX text, and it fails (exit 2) on a code file it cannot
scan rather than judge half of it. It never passes having read nothing: a scope
that matches no tracked file, a glossary that forbids nothing and a base that
does not resolve are all exit 2.

# Consuming the Commit-message gate

Enforces [Conventional Commits](https://www.conventionalcommits.org/) on a pull
request: the format, the allowed types, a 72-character header, imperative mood,
no trailing period, no emoji, 100-character body lines, and no AI attribution.
The full contract is in [CONTRIBUTING.md](./CONTRIBUTING.md).

Needs **nothing** in the consumer repo — no `package.json`, no devDependency, no
config file. The rule set is written by the workflow itself, so a repo that is
only workflows and shell scripts can still be gated.

## A. Caller workflow (consumer `.github/workflows/commitlint.yml`)

```yaml
name: Commit messages
on:
  pull_request:
    # `edited` is load-bearing — a malformed PR title fixed after the first run
    # must re-trigger the check, or the fix never turns it green.
    types: [opened, edited, synchronize, reopened]

permissions:
  contents: read
  pull-requests: read

jobs:
  commitlint:
    uses: 12-apps/ci/.github/workflows/commitlint.yml@v2
```

## B. Both the commits and the PR title are linted

Not redundancy. With `squash_merge_commit_title: COMMIT_OR_PR_TITLE` — the
setting these repos use — GitHub takes the **single commit's subject** when a PR
has one commit and the **PR title** when it has several. Either can be the
subject that lands on `main`, so both are checked.

That subject is machine-read once it lands: semantic-release derives the version
bump from it, and this repo's `release-major-tag.yml` decides whether to advance
the supported major by looking for a `!` marker or a `BREAKING CHANGE:` footer.

## C. Inputs

| Input | Default | Purpose |
|---|---|---|
| `node-version` | `'24'` | Node used to run commitlint |
| `config-path` | `''` | Path to the consumer's own commitlint config. Empty uses the shared rule set |
| `require-issue-ref` | `false` | Require `(#123)` in every commit. Off by default — demanding an issue number for a one-line fix in a **public** repo turns a drive-by contribution into a two-step chore. Turn it on where every change is tracked |

## 6. First DigitalOcean provision

Run the caller via **workflow_dispatch** with `action=provision`,
`target=digitalocean`. It creates the droplet and prints its IP; set the
`DEPLOY_HOST` repo Variable to that IP so subsequent push-to-main runs deploy to
it.

---

# Consuming the Conflict monitor

Says on a PR the moment its base makes it conflict, and counts every time that
happened. GitHub has no "became conflicting" event and computes `mergeable`
lazily, so the monitor re-runs each merge itself with `git merge-tree` — no
worktree, no checkout of the PR.

* **`probe`** — every open PR against the base (or one, with `pr`). A
  conflicted PR gets ONE comment, found by a hidden marker and edited in place:
  created on the first conflict, edited when the conflicted set changes, marked
  resolved when the branch merges cleanly again, and not touched otherwise. The
  table names each file, its conflict shape (`edit/edit`, `insert/insert`,
  `add/add`, `modify/delete`, …), its group, and the base PRs that touched it
  since the branch last synced.
* **`report`** — replays every time a PR branch merged the base in and it did
  not merge cleanly, over the whole history, and writes the counts per group
  (all time and a trailing window) as a job summary and a `conflict-report`
  artifact.

## A. Caller workflow (consumer `.github/workflows/conflict-monitor.yml`)

Two reusable workflows, one per mode: `conflict-probe.yml` needs
`pull-requests: write` (it comments), `conflict-report.yml` only reads. They
are separate files because GitHub checks every job a called workflow declares
against the caller's grant at startup, whatever the job's `if:` — one file
holding both would make every report caller grant write.

```yaml
name: Conflict monitor
on:
  push:
    branches: [main]
  pull_request:
    types: [synchronize]
  schedule:
    - cron: '17 11 * * 1'
  workflow_dispatch: {}

permissions:
  contents: read

jobs:
  probe:
    # A fork's or Dependabot's token is read-only on `pull_request`; their
    # comment resolves at the next push to the base instead.
    if: >-
      github.event_name == 'push' ||
      (github.event_name == 'pull_request' &&
       github.event.pull_request.head.repo.full_name == github.repository &&
       github.actor != 'dependabot[bot]')
    permissions:
      contents: read
      pull-requests: write
    uses: 12-apps/ci/.github/workflows/conflict-probe.yml@v2
    with:
      pr: ${{ github.event.pull_request.number || '' }}

  report:
    if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'
    permissions:
      contents: read
      pull-requests: read
    uses: 12-apps/ci/.github/workflows/conflict-report.yml@v2
```

The `pull_request: synchronize` trigger is what turns a comment to "resolved"
within minutes: a push to the base is what MAKES a PR conflict, but the push
that fixes it — the author's merge, or a heal job's — lands on the PR branch.

The probe checks out the BASE, never the PR head, and executes nothing from a
PR's tree: it only reads the head ref through `git merge-tree`. It keeps its
comment by a hidden marker AND a bot author, so a comment somebody else pastes
the marker into is neither edited nor trusted.

`conflict-report.yml` takes `since`, `until` and `base-tip`: the same three
values reproduce the same numbers on any later run.

## B. The group config (`.github/conflict-monitor.json`, optional)

Groups are your vocabulary, so they are yours to declare. Rules are tried in
order and the first match wins; a file no rule claims is `code`, and the report
splits `code` by what the conflict looked like (`stacked`, `duplicated scope`,
`append point`, `moved or deleted`, `concurrent edit`).

```json
{
  "buckets": [
    { "name": "removed from git", "absent": true, "paths": ["apps/web/mcp/manifest.json"] },
    { "name": "route table", "paths": ["apps/web/server/routes.generated.ts"] },
    { "name": "dependencies", "paths": ["pnpm-lock.yaml", "**/package.json"] }
  ],
  "ticketPattern": "FUT-\\d+"
}
```

* `paths` are globs: `**` crosses directories and may match none, `*` stays in
  one segment, and a pattern is anchored at the root (`.*.json` is a ROOT file).
* `absent: true` claims a path only once it no longer exists at the base tip —
  how a file you took out of git keeps classifying in the history report
  without the rule claiming a live file later. List exact paths there, not a
  glob: a glob would claim a live file the day a refactor removes it.
* `ticketPattern` is matched against each PR's title and head branch; it only
  feeds the informational "duplicated scope shared a ticket" count.

A malformed config fails the step naming the file and the reason.

## C. What it cannot see

A sync done by REBASE leaves no merge commit, so the report cannot count it.
The culprits are candidates: base commits that touched the conflicted file,
which is not proof they touched the conflicting lines.

---

# Consuming the Conflict monitor's re-stack

A branch C cut from the branch of PR P, both targeting `main`. P is
squash-merged: its commits never reach `main`, one squash commit does. When C
next takes `main` in, git's merge base is the old `main` commit P branched
from, so P's code is "added on both sides" and every place C changed P's lines
conflicts — with C's own parent.

The `restack` mode makes that merge with the right base. It builds a
throwaway commit Z (`main`'s tree, with `main` and P's last head that C holds
as parents), merges C with Z, and when that is clean pushes the result as an
ordinary merge commit with the parents (C, `main`). Z is never pushed. When
the merge still conflicts, it pushes nothing, and the probe's ONE comment
lists only the files that conflict even with P's pre-squash head as a base,
with the command that takes `main` in that way.

On future-pay's 60 historical stacked syncs this merge was clean on 46, and
on 40 of those the person resolving by hand committed exactly its tree.

## A. Caller workflow: a `restack` job, and the probe after it

```yaml
on:
  push:
    branches: [main]
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review, closed]
  schedule:
    - cron: '17 11 * * 1'
  workflow_dispatch:
    inputs:
      since: { type: string, required: false, default: '' }
      until: { type: string, required: false, default: '' }

jobs:
  restack:
    if: >-
      github.event_name == 'push' ||
      (github.event_name == 'pull_request' &&
       contains(fromJSON('["opened","reopened","synchronize"]'), github.event.action) &&
       github.event.pull_request.head.repo.full_name == github.repository &&
       github.actor != 'dependabot[bot]')
    permissions:
      contents: read
      pull-requests: read
    uses: 12-apps/ci/.github/workflows/conflict-restack.yml@v2
    with:
      pr: ${{ github.event.pull_request.number || '' }}
    secrets:
      PUSH_TOKEN: ${{ secrets.SOME_PAT }}

  probe:
    needs: restack
    # Its condition is unchanged; `!cancelled()` keeps it running when
    # `restack` is skipped or fails, and lets a cancelled run stay cancelled.
    if: >-
      !cancelled() && (
      github.event_name == 'push' ||
      (github.event_name == 'pull_request' &&
       github.event.action == 'synchronize' &&
       github.event.pull_request.head.repo.full_name == github.repository &&
       github.actor != 'dependabot[bot]'))
    permissions:
      contents: read
      pull-requests: write
    uses: 12-apps/ci/.github/workflows/conflict-probe.yml@v2
    with:
      pr: ${{ github.event.pull_request.number || '' }}
      restacked: ${{ needs.restack.outputs.pushed }}

  report:
    if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'
    permissions:
      contents: read
      pull-requests: read
    uses: 12-apps/ci/.github/workflows/conflict-report.yml@v2
    with:
      since: ${{ inputs.since || '' }}
      until: ${{ inputs.until || '' }}
```

`conflict-restack.yml` takes `config`, `base`, `pr`, `dry-run` and
`node-version`, with the probe's defaults, and the secret `PUSH_TOKEN`.

* **`PUSH_TOKEN`** is a PAT that can push to PR branches. A push made with
  `GITHUB_TOKEN` starts no workflow, so the re-stacked PR would sit with zero
  check runs; the PAT's push fires `synchronize`, and CI runs once, as it
  would after a hand merge. The token is sent as an http extraheader in the
  push call only, never in a URL and never in `.git/config`. Without it the
  job plans, logs a `::warning::` and pushes nothing.
* **The runner is fixed** to `ubuntu-latest`: the job holds a PAT, so it runs
  on a runner recycled per job, with no `runner` input and no `CI_RUNNER`
  fallback to move it. It checks out the BASE with `persist-credentials:
  false` and runs nothing from a PR: only `merge-tree`, `commit-tree` and
  `push`.
* **The output `pushed`** is `{"<pr>": {"head": <sha>, "baseSha": <sha>}}`.
  The probe takes it as `restacked`: a PR listed there is not fetched again
  (`refs/pull/N/head` lags a push by seconds), counts as clean against that
  base, and an existing comment is marked resolved.
* **Concurrency:** one group per target,
  `conflict-restack-<repo>-<pr or 'all'>`, never cancelled mid-push, like the
  probe's. Single-PR runs for two PRs both run. A full run and a single-PR run
  on the same PR may overlap; the push is a lease, so the second fails instead
  of clobbering, and the next event re-plans. No group is shared with a heal
  job: each side's push is refused when the other moved the branch first.

## B. The `restack` key in `.github/conflict-monitor.json`

Nothing happens until the key exists: the job exits 0 having read and written
nothing, and the PR that adds the key is green on arrival, since its own run
reads the BASE's config.

```json
{
  "buckets": [ … ],
  "restack": {
    "push": true,
    "ignoreHeads": ["renovate/", "chore/post-merge-regen-"],
    "command": "pnpm restack",
    "quietMinutes": 15
  }
}
```

| key | default | |
|---|---|---|
| `push` | `true` | `false` is the kill switch: plan, log and warn, push nothing |
| `ignoreHeads` | `[]` | head-branch PREFIXES the bot never writes to |
| `command` | none | your local command, quoted in the probe's comment next to the raw git recipe |
| `quietMinutes` | `0` (off) | the bot leaves a DRAFT alone while its head commit is younger than this many minutes |

A bad block (an unknown key, a wrong type) fails the restack job naming the
reason. `report` never reads it, and `probe` reads only `command`, ignoring a
block it cannot parse.

## C. What it writes, and what it never touches

**The plan, per open PR:**

1. The plain merge with `main` must conflict. A PR GitHub can merge is left
   alone, so a second run is a no-op.
2. The culprits of the conflicted files (`main`'s first-parent commits since
   the branch last took `main`, E0's set) are mapped to their PR through
   `GET /commits/{sha}/pulls`, keeping the PR whose `merge_commit_sha` is the
   commit. A `(#N)` in the subject is only a fast path, taken when PR N's
   merge commit agrees: a squash title can lack the number, or name another
   PR.
3. A parent counts when the branch holds its commits and `main` does not
   (the held test E0 and the overlap mode use), and `main` has not reverted
   its squash (`This reverts commit <sha>`, or `Revert "…(#P)…"`).
4. Its held head is the first commit on the parent head's first-parent chain
   that the branch contains. With several parents, Z takes one per held head.
5. `merge-tree branch Z`: clean is pushed, conflicted is left to the probe.

**The commit:** the merged tree, parents (branch, `main`), author and
committer `github-actions[bot]`, and a message that passes a conventional
commitlint with an issue reference required:

```
chore(stack): merge main after the squash of #2514 (#2519)

Take main in with the pre-squash head of #2514 as an extra merge base, so the parent's own code no
longer conflicts with its squash. The merge has two parents, this branch and main; the throwaway
base commit is not part of the history.

Restack-Base: <the held head>
Restack-Parent: #2514
```

**The push:** `git push --force-with-lease=refs/heads/<ref>:<planned head>
origin <commit>:refs/heads/<ref>`, after asserting that the commit descends
from the planned head. It is a compare-and-swap that never rewrites: a branch
the author moved, or deleted, fails the lease — it is never overwritten and
never recreated — and the next event re-plans. The planned head is read from
the head branch itself, not from `refs/pull/N/head`.

**Never written to:** forks; PRs whose base is not the default branch (a
real `gh stack` member, which GitHub re-stacks, or an ad-hoc `--base` PR);
the heads `main`, `master`, `develop`, `release/*`; a branch under classic
branch protection, or under a ruleset rule that stops a fast-forward push
(`update`, `pull_request`, `required_status_checks`, `required_linear_history`,
`required_signatures`, `required_deployments`, `merge_queue`, read from
`GET /rules/branches/{branch}`); heads matching `ignoreHeads`. The branch
API's `protected` flag alone does not exclude a PR: a repo-wide ruleset that
only names branches or forbids force-pushes sets it on every branch. Drafts ARE re-stacked,
except, with `quietMinutes` set, a draft the bot would push to whose head commit
is younger than that and is not the bot's own: a draft that was just pushed to is
a fix round in flight, and a merge commit pushed under its author turns their
next push into a non-fast-forward and spends a CI run on a head without the fix.
The clock is the head's committer time, so a commit made long before its push is
not held. The job logs `skipped — a draft pushed to N min ago`; the PR is planned
again at the next push to the base, and until then the probe's comment carries
the command. A
PR whose base is not the default branch gets no comment either: the probe
lists only default-base PRs, as before.

**The ping-pong cap:** when the head branch was ever force-pushed over one of
the bot's re-stacks for the same parent, the bot does not re-stack again; the
probe's comment carries the command. The PR timeline cannot tell: it lists
only the commits the PR has now. So the mode reads the repository activity
API, `GET /repos/{o}/{r}/activity?ref=refs/heads/<ref>&activity_type=force_push`,
which keeps every force-push with its `before` and `after`, and for each one
`GET /repos/{o}/{r}/compare/{after}...{before}`, which lists the commits it
discarded. A discarded commit by `github-actions[bot]` with a matching
`Restack-Parent` trailer stops the bot. Only force-pushes since the PR was
opened count, and a compare that answers 404 (a discarded commit GitHub no
longer keeps) is no bot re-stack. Both endpoints need `contents: read`, which
the job's `GITHUB_TOKEN` has: GitHub's REST docs list them under "Contents"
(read) and among the endpoints an installation token, which `GITHUB_TOKEN`
is, may call. If the record cannot be read anyway, the PR is skipped (fail
closed) and the job prints a `::warning::` naming the cause.

**A push the remote refuses** (a ruleset the branch API's `protected` flag
does not show, a server hook) is a `::warning::` and that PR's entry; the run
stays green for every other PR.

**The commit date** is the later of its two parents' committer dates, so two
runs planning the same head on the same base write the same commit, and the
second push is a no-op.

**The tokens:** `PUSH_TOKEN` and `GITHUB_TOKEN` leave the process
environment before the first git call, so no git subprocess inherits them;
only the push gets the PAT, as an extraheader. Every git call of the mode
runs with hooks and fsmonitor off.

**A comment can flap once.** The bot plans on the head branch, while a
probe on the PR's next `synchronize` reads `refs/pull/N/head`, which lags a
push by seconds. That probe can still see the head before the re-stack and
write "stacked" after an earlier run wrote "resolved"; the re-stack's own
`synchronize` run resolves it again.

**The record:** the job summary lists every PR as re-stacked, planned only,
still conflicting (with its files), moved before the push, or skipped (with
the reason). One machine-readable line goes to the log:

```
restack {"base":"<sha>","open":8,"pushed":[[2519,"<sha>",[2514]]],"planned":[],"residual":[[1849,[1837],["docs/x.md"]]],"skipped":[[2401,"a fork"]],"leaseFailed":[],"rejected":[],"failed":[],"reads":19}
```

## D. What the probe and the report do with a stacked PR

* **The probe** analyses a stacked PR against Z instead of the base tip. Its
  comment lists only the files that still conflict there, says "Stacked on
  #P (squash-merged): these files conflict even with #P's pre-squash head as
  the merge base", and adds `command` and the raw git recipe. The recipe
  computes each parent's held head itself, so the comment prints no trailer
  value a hand merge could paste. It is fail-fast: one `( set -eu … )`
  subshell that refuses an empty held head or merge base and goes on only
  when the merge in progress is Z's, and a commit line that runs only while
  that merge is in progress — so a failed step (an unpublished
  `refs/pull/N/head`, a dirty worktree) commits nothing. A stacked PR
  whose Z merge is clean but that was not pushed (no token, the ping-pong
  cap, a lease lost) gets a comment saying so, never "resolved". A PR that is
  not stacked keeps exactly the comment it had.
* **The report** replays each stacked sync against Z too. A file Z still
  conflicts on is grouped by its shape in that merge: a real conflict. A file
  Z resolves is `code: stacked` — a person did by hand what the re-stack
  automates — unless the sync is a tool merge: `Restack-Base`/`Restack-Parent`
  trailers naming exactly the held heads and parents the report computes
  itself, and the committed blob equal to Z's. Then the file is not counted,
  and the sync is listed as "re-stacked by the tool", or "redone at push" with
  `Restack-Redo: yes`. A trailer copied from another sync is refused when it
  names another held head or parent; two siblings cut from one parent commit
  share a held head, and there the blob check holds. A forged trailer can hide
  only a blob byte-identical to the tool's output, never a residual file.
* **Merge drivers: the blob check stays strict.** A real `git merge` of Z
  (your local command, the recipe) runs the `.gitattributes` drivers, which
  `merge-tree` does not. When a driver writes another blob than Z's for a
  file Z merges cleanly, that file of a trailered merge is counted as
  `code: stacked`, like any hand resolution: counted, never explained away.
  There is no exemption by attribute, because a repository can give every
  code file a driver (future-pay: `*.ts merge=imports`), and an exemption
  would let the trailers alone hide any blob. It should be rare: a driver
  runs only on a file BOTH sides changed, and here only where Z already
  merges that file cleanly; such a week shows up named, by PR and commit.
  A file Z still conflicts on is counted by its shape or its bucket whatever
  resolved it, as before: a driver-resolved lockfile lands in
  `dependencies`, never in `code: stacked`.
* The duplicated-scope line under the table ("N of the duplicated-scope
  files were created by two PRs sharing a ticket id") follows the
  re-stack-aware group: on future-pay's pinned window it reads 20 instead of
  3, because #1849's 17 add/add files with #1837 (both FUT-2233) move there.
  Each file's `culprits` in `report.json` is also mapped through
  `merge_commit_sha` now.
* The report's table prints the re-stack-aware groups and, next to them, the
  **legacy** columns: the rule before this (every conflicted file of a
  stacked sync is `code: stacked`). Both map a culprit to its PR through the
  PR list's `merge_commit_sha` first and `(#N)` second. A section names, per
  window, every sync re-stacked by the tool, redone at push, and left in
  `code: stacked`, as PR and commit.

On future-pay, pinned to the epic's window (`until 2026-09-29T13:14:23Z`,
`base-tip eb17230`, `since 2026-09-15`), `code: stacked` reads 318 / 55
legacy and 249 / 9 re-stack-aware; the 69 / 46 files that move go to
concurrent edit, append point and duplicated scope by their shape under Z.

## E. What it cannot do, and what it costs

* **Real conflicts stay.** A parent that kept changing lines after the child
  took it, where the child changed them too, conflicts under any merge base.
* **No merge driver runs.** `merge-tree` runs none of a repository's
  `.gitattributes` drivers, so a residual a driver would resolve (a lockfile, a
  ledger) is not pushed; a local `git merge` of Z, which the recipe does, runs
  them.
* **A rebase onto `main`** leaves no merge, and nothing here sees it.
* **Cost of the restack job:** one `merge-tree` per open PR; for a
  conflicted one, up to two calls per culprit squash (`GET /pulls/{n}` for the
  `(#N)` fast path, then `GET /commits/{sha}/pulls`), cached per run, and the
  parent's head fetched from `refs/pull/N/head`; for a PR about to be pushed,
  one activity read, one compare per force-push of its branch, and one branch
  read. The wall time is about the probe's, dominated by the full-history
  checkout.
* **Cost added to the probe:** every CONFLICTED PR, stacked or not, now
  costs the same culprit mapping (up to two REST calls per culprit squash,
  cached per run and shared across PRs) and one `refs/pull/P/head` fetch per
  mapped parent, then a second `merge-tree` against Z when it is stacked. A
  clean PR costs nothing new, and a non-stacked PR's comment is byte for byte
  what it was.

---

# Consuming the Conflict monitor's overlap warning

The probe says a PR conflicts AFTER the base has moved. The overlap mode says
it one step earlier, to two open PRs at once: "#Y and this PR change the same
lines of `path`, and whichever merges second will conflict". It merges every
pair of open PRs against each other with `git merge-tree`, the way the real
merge would go, so a warning is a predicted conflict, not a guess from file
names.

* **Who is told:** both PRs of a pair. Each carries ONE overlap comment,
  beside the probe's conflict comment and never inside it, listing every
  partner, path and kind: `same lines`, `same spot` (both append at one
  place), `both add`, `deletes or moves`, or git's own kind verbatim
  (`distinct types`, `unknown` for a binary file).
* **What it asks for:** nothing. It is information; its one line of advice
  reads "No action needed. If #Y merges first, the conflict comment will list
  what to resolve."
* **When it writes:** only when the set of (partner, path, kind) changes. A
  partner the comment has never named gets a FRESH comment (the old one is
  deleted after the new one is posted), because an edit notifies nobody. A
  partner that merged becomes a "#Y merged" row. When nothing is left, the
  comment turns to "No open PR overlaps this one any more". A PR that stops
  being paired, because its base was retargeted or its head is newly ignored,
  has its comment turned once to "no longer checked". This is given up in one
  case: two PRs that overlap only each other and stop being paired in the
  same run keep their last comment. The same is true of a PR that only an
  untrusted (forged or corrupted) comment names as a partner, because the
  sweep follows trusted comments only.
* **What it leaves out:** a pair that only shares a file and merges cleanly
  (job summary and log line only); a path or bucket you ignore; a PR whose
  head branch you ignore; a stack, meaning a PR whose base is another PR's
  branch, or a head that holds another open PR's commits; and a file the PR
  ALREADY conflicts on with the base, which is the probe's.

## A. Caller workflow: a third job in `.github/workflows/conflict-monitor.yml`

```yaml
on:
  push:
    branches: [main]
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review, closed]
  schedule:
    - cron: '17 11 * * 1'
  workflow_dispatch: {}

jobs:
  probe:
    # Unchanged, except that it now keeps to `synchronize` among the PR events.
    if: >-
      github.event_name == 'push' ||
      (github.event_name == 'pull_request' &&
       github.event.action == 'synchronize' &&
       github.event.pull_request.head.repo.full_name == github.repository &&
       github.actor != 'dependabot[bot]')
    # …as in "Consuming the Conflict monitor"

  overlap:
    if: >-
      github.event_name == 'push' || github.event_name == 'workflow_dispatch' ||
      (github.event_name == 'pull_request' &&
       github.event.pull_request.head.repo.full_name == github.repository &&
       github.actor != 'dependabot[bot]')
    permissions:
      contents: read
      pull-requests: write
    uses: 12-apps/ci/.github/workflows/conflict-overlap.yml@v2
```

`conflict-overlap.yml` takes `config`, `base`, `dry-run` and `node-version`,
with the probe's defaults. It writes OTHER PRs' comments, so it runs in one
repository-wide concurrency group (`conflict-overlap-<repo>`), never cancelled
mid-run. A newer run replacing a pending one shows as a **cancelled** check.
That is expected and not a failure, because every run recomputes every pair.

Every run is a full recompute, so the next run of any kind bounds how stale a
comment can be. `closed` is on the list because a close without a merge moves
nothing on the base. Like the probe, it checks out the BASE and executes
nothing from a PR.

## B. The `overlap` key in `.github/conflict-monitor.json`

Nothing happens until the key exists: the job exits 0 having read and written
nothing. So the PR that adds the key is green on arrival, since its own run
reads the BASE's config.

```json
{
  "buckets": [ … ],
  "overlap": {
    "comment": true,
    "ignoreBuckets": ["route table", "ADR index", "ledgers"],
    "ignorePaths": ["pnpm-lock.yaml", "**/*.generated.ts"],
    "ignoreHeads": ["renovate/", "chore/post-merge-regen-"]
  }
}
```

| key | default | |
|---|---|---|
| `comment` | `true` | `false` is the kill switch: the job summary and the log line only, no comment written |
| `ignoreBuckets` | `[]` | names of buckets declared in `buckets`, matched as they classify (first rule wins, `absent` honoured). Name the files a job regenerates; a bucket two PRs really do edit by hand is a real overlap |
| `ignorePaths` | `[]` | globs, as in `buckets` |
| `ignoreHeads` | `[]` | head-branch PREFIXES whose PRs are never paired (dependency bots, a regeneration PR) |

The probe and the report never read the block. A bad one, such as an unknown
key or a bucket that is not declared, fails the overlap job naming the reason,
and leaves the other two modes on the same file untouched.

## C. What it records, and what it costs

Each run writes the pairs to the job summary, and prints ONE machine-readable
line to the log, which you can read back through `GET /actions/jobs/{id}/logs`:

```
overlap-pairs {"base":"<sha>","open":8,"reads":19,"rateUsed":212,"rateLimit":1000,"r2":[[2281,2283,["docs/x.md"]]],"r1":[[2274,2281]],"skipped":[],"failedPairs":[]}
```

`r2` holds the predicted conflicts, which are commented; `r1` holds the pairs
that share a file and merge cleanly.

A run reads:

* one PR-list page per 100 open PRs, whatever their base;
* each paired PR's files and comments;
* the comments of an open PR it does not pair, but only when a paired PR's
  comment still names it as a partner. That happens once, in the run where
  the PR stops being paired;
* one `GET /pulls/{n}` for a partner a comment still shows as open that has
  left the open list, at most 25 per run. Each answer settles that partner:
  it becomes a merged row, which is final and never read again, or it is
  dropped. Only a partner whose read fails is asked again. The order rotates
  by run, so partners that keep failing cannot hold the others back. When the
  bound is hit, the rest keep their rows until a later run, and the log says
  so. In the steady state, a run makes no lookups at all.

It writes once per create or edit, and twice per re-post. The `GITHUB_TOKEN`
budget is shared by every workflow in the repository, so `rateUsed` is worth
watching.

A comment stays under GitHub's 65,536-character limit however large the
overlap is:

* it shows at most 100 file rows, all from open partners and within a
  character budget, and counts the rest (`| #Y | 312 more file(s) |`);
* it tracks up to 200 partners, each with a count and a hash of all its rows.
  Past 200 partners on ONE PR, the rest are folded into a single count, which
  is accepted. Folded partners are not carried through a run that cannot read
  them, and are dropped rather than shown as merged;
* paths are cut at 256 characters, and control characters, a newline among
  them, are shown as visible symbols;
* the digest covers every row, shown or not, so a change among the hidden rows
  still updates the comment.

A PR whose head, files or comments cannot be read is skipped, and its partners
keep what their comments already said about it. A failed write fails the run.

The overlap comment is found by its marker AND the `github-actions[bot]`
login, and the state it carries is validated before use. A comment anybody
else writes, marker or not, is neither edited nor trusted.

---

# Consuming Post-merge regeneration

Everything a repository can derive once a pull request has merged is derived
ONCE, after the merge, instead of by every pull request. That covers an index
table, the next record number and a tightened budget. Two open PRs deriving
the same file conflict at the same line; one job deriving it after both have
merged does not.

The job runs the caller's `command` on the LIVE tip of the base. When the
command changes anything, the job opens ONE pull request and squash-merges it
through auto-merge. The merge starts no workflow on the base, so there is no
deploy and no second regeneration.

## A. Caller workflow (consumer `.github/workflows/post-merge-regen.yml`)

```yaml
name: Post-merge regeneration
on:
  push:
    branches: [main]
  workflow_dispatch: {}

permissions:
  contents: read

jobs:
  regen:
    permissions:
      contents: write
      pull-requests: write
    uses: 12-apps/ci/.github/workflows/post-merge-regen.yml@v2
    with:
      command: node scripts/post-merge-regen.mjs
      title: 'chore(docs): regenerate after the merge (#123)'
      allow-paths: |
        docs/adr/**
    secrets:
      PR_TOKEN: ${{ secrets.SOME_PAT }}
```

- **`command`** runs at the repository root, on the base tip, in a job of its
  own. That job has a read-only token and no secret. The command must be
  idempotent: run it twice on one tree, and the second run changes nothing. It
  may not change anything under `.github/`, and the land job refuses a patch
  that does.
- **`title`** is the PR title and the commit header. Put whatever your commit
  rules demand in it, such as a ticket reference; the job cannot invent one.
- **`PR_TOKEN`** is a PAT with contents and pull-requests write. It pushes the
  branch and opens the PR, so the PR's `pull_request` checks run. A PR opened
  with `GITHUB_TOKEN` has its runs held for approval and could never merge.
- **`commit-author`** defaults to github-actions[bot]. If your ruleset holds
  "unattributed" changes, set it to the PAT's user, because the push is made as
  that user.
- **`allow-paths`** (optional) lists the globs the regeneration may write. A
  path outside the list turns the run red instead of landing with zero
  approvals. All of `.github/` is always refused, and a file renamed out of it
  counts as a change to it.
- **Runners** must be ephemeral. Code the command leaves on a reused host
  would run next to the PAT in `land`.
- **Concurrency** is the engine's. The reusable workflow serializes whole runs
  itself, so do not add a group of your own on the calling job.
- **`workflow_dispatch`** is how you run it sooner. A regen merge starts
  nothing, so without a dispatch the next regeneration waits for the next human
  merge.

## B. The three jobs

1. **`prepare`** runs with `GITHUB_TOKEN` and checks nothing out.
   - It reads the base tip.
   - If an open regen PR already covers that tip, it re-arms that PR's
     auto-merge and stops.
   - Otherwise, it switches auto-merge OFF on every other open regen PR, then
     reads the tip again, so a PR that merged in between is included.
2. **`generate`** runs with read-only contents and no secret. It checks out that
   tip, runs the command, and uploads `git diff --cached --binary` as an
   artifact.
3. **`land`** runs in a fresh checkout of the tip, and git runs there with
   hooks and fsmonitor off.
   1. It applies the patch and commits it on `<branch-prefix><sha7>`.
   2. It pushes and opens a non-draft PR with the PAT. The PAT is sent as an
      http extraheader, never inside a URL.
   3. It enables squash auto-merge with `GITHUB_TOKEN`. If the PR is already
      mergeable, it merges it directly.
   4. It closes the superseded regen PRs.
   - A branch left behind by an earlier attempt is reused when its tree matches
     this regeneration, and refused, by name, when it does not.
   - With no patch, `land` only closes the superseded PRs.

If the command fails, nothing lands. The superseded PRs stay open with
auto-merge off until the next run replaces them.

## C. What it asks of the consumer

- **Reserve the prefix.** The job closes any open PR whose head starts with
  `branch-prefix`.
- **Allow auto-merge on the repository.** A review-thread-resolution rule
  still applies to the regen PR, like any other.
- **Keep the regen PR out of your own automation.** A heal job that merges the
  base into open PRs should skip the prefix: the job replaces those PRs rather
  than updating them.
- **Accept that a regen merge fires no push workflow.** Anything you run on
  `push` to the base, such as a conflict probe or a heal, sees that commit at
  the next human merge.



### Explicit runner choice for monorepo callers

`monorepo-static.yml`, `monorepo-tests.yml`, `commitlint.yml` and
`post-merge-regen.yml` accept the optional string input `runner`. Its empty
default preserves the existing choice: `vars.CI_RUNNER`, then `ubuntu-latest`.
A nonempty input takes priority for **every job** in the called workflow.
Public repositories that must stay on GitHub-hosted runners pass it on every
call, even if an organization variable contains a private fleet label:

```yaml
jobs:
  static:
    uses: 12-apps/ci/.github/workflows/monorepo-static.yml@v2
    with:
      runner: ubuntu-latest
```

Pass the same input to tests, commitlint and regeneration when used. This input
changes job routing only: it does not create runners, mutate repository settings,
change token permissions or grant access to a fleet. Existing private consumers
that omit it retain their configured runner. For post-merge regeneration, both
explicit and inherited choices must be ephemeral per job, as its existing
secret-isolation contract requires.

# Consuming IaC plan/apply

`iac.yml` checks, plans and applies ONE OpenTofu root per call. On a pull
request it runs `tofu fmt -check`, `init -backend=false`, `validate`, `tofu
test` when the root has a `tests/` directory, and then `plan -refresh=false`.
The plan runs under a reviewer-less plan environment, and its output is ONE
comment per root that each run edits in place. A newer push cancels an older
plan. On a push to the default branch it applies under the root's own
environment. Apply runs in a concurrency group per root
(`iac-<working_directory>`, `cancel-in-progress: false`): a running apply is
never cancelled, and GitHub drops an apply that is only queued behind it in
favour of the newer one.

## A. Caller workflow (consumer `.github/workflows/infra.yml`)

```yaml
on:
  pull_request:
    paths: ['infra/**']
  push:
    branches: [main]
    paths: ['infra/**']

permissions:
  contents: read
  pull-requests: write
  id-token: write

jobs:
  dev:
    uses: 12-apps/ci/.github/workflows/iac.yml@v2
    with:
      working_directory: infra/envs/dev
      apply_environment: infra-dev
      required_secrets: HOSTINGER_API_TOKEN   # apply only; plan_secrets defaults to none
    secrets: inherit
  prod:
    needs: dev
    uses: 12-apps/ci/.github/workflows/iac.yml@v2
    with:
      working_directory: infra/envs/prod
      apply_environment: infra-prod
      required_secrets: HOSTINGER_API_TOKEN
    secrets: inherit
```

Leave out `apply_environment` to only check a directory, such as a module with
its own `tests/`.

## B. What each environment holds

| name | kind | plan environment | apply environment |
|---|---|---|---|
| `IAC_AWS_ROLE_ARN` | variable | a role that reads the state | a role that reads and writes it |
| `HOSTINGER_API_TOKEN` | secret | **never** (no read-only token exists; the plan gets a placeholder) | yes |
| `CLOUDFLARE_API_TOKEN` | secret | a DNS-read token, when the root lists it in `plan_secrets` | a DNS-edit token |

`required_secrets` names what apply needs and `plan_secrets` what the plan
needs. A name the job does not export is an error, because the gate would
otherwise skip forever while the secret exists. Adding a provider means adding
its variable in `iac.yml`.

**What the plan environment exposes.** It has no reviewers, and the plan runs
the pull request's own code. Anyone who can push a branch to the repository
can therefore read what that environment holds: its secrets, and everything
the state-read role can read. State holds every sensitive attribute the roots
write, so never put a token that can change anything in the plan environment,
and treat read access to state as access to whatever state contains. Without
refresh, the plan compares the code with the state, and drift shows up only
when apply plans again with the real token.

## C. Before the credentials exist

Until the environment holds every item in B, plan and apply **skip**. The job
stays green and posts a notice, a step summary and the plan comment, each
naming what is missing. The checks in the first job still run. A root can
therefore land, and be reviewed as code, before the owner creates its
credentials. GitHub creates an environment the first time a job names it, and
it creates it with no reviewers. Add the required reviewers to every apply
environment that matters before you add its secrets.
