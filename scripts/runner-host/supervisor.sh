#!/usr/bin/env bash
# One runner slot: register a single-use runner, run one job, clean up, repeat.
#
#   supervisor.sh <slot>
#
# Every iteration asks GitHub for a just-in-time (JIT) runner config — a runner
# that is registered, takes exactly ONE job and is deregistered by GitHub — and
# starts a fresh container from $CI_RUNNER_IMAGE with it. When the job ends,
# fails, times out or the slot is stopped, the container is removed together
# with everything the job wrote: its workspace, its private Docker daemon's
# images and volumes, and any npm config or credential a step left behind. The
# next job starts from the image again, which is the property a GitHub-hosted
# runner has and a long-lived self-hosted one does not.
#
# Configuration is the environment (systemd reads it from /etc/ci-runner/env).
#
#   Credentials — one of:
#   CI_RUNNER_APP_ID + CI_RUNNER_APP_KEY_FILE   a GitHub App (preferred). Every
#                     iteration mints a short-lived installation token narrowed
#                     to the one permission runner registration needs.
#                     CI_RUNNER_APP_INSTALLATION_ID is optional (looked up).
#   CI_RUNNER_TOKEN   a fine-grained PAT (Administration: write on the repo, or
#                     Self-hosted runners: write on the org).
#   Neither ever reaches a job: the container only receives its own JIT config.
#
#   CI_RUNNER_SCOPE   `repos/<owner>/<repo>` or `orgs/<org>`
#   CI_RUNNER_LABELS  comma-separated custom labels, e.g. `future-pay-ci`
#   CI_RUNNER_SHARE_LABELS + CI_RUNNER_SHARE_SLOTS  extra labels a slot offers
#                     while no job for its own label is queued (FUT-6459, below)
#   CI_RUNNER_IMAGE   image to start per job (default ci-runner:latest)
#   CI_RUNNER_GROUP_ID  runner group id (default 1, the Default group)
#   CI_RUNNER_NAME    name prefix (default: the host name)
#
#   Limits (all optional):
#   CI_RUNNER_MEMORY  per-job memory cap, e.g. `7000m` (swap capped to the same),
#                     or `auto`: 90% of this host's RAM / CI_RUNNER_SLOTS, read
#                     when the job starts, so one image fits any instance size
#   CI_RUNNER_CPUS    per-job CPU quota, e.g. `2.5` (unset: none)
#   CI_RUNNER_PIN_CPUS  1 (default): slot N owns cores (N-1)*k .. N*k-1, where
#                     k = cores / CI_RUNNER_SLOTS. Tools size their worker pools
#                     by the cores they SEE (nproc, os.availableParallelism), and
#                     a quota does not change that: three slots that each saw all
#                     eight cores ran 3x too many vitest forks and timed tests
#                     out (future-pay #1978). 0 shares every core.
#   CI_RUNNER_DISK    per-job disk cap, e.g. `40G`: the job's workspace and its
#                     Docker data live on a loop-mounted ext4 file of this size,
#                     formatted fresh for every job. Unset: an anonymous volume.
#   CI_RUNNER_JOB_TIMEOUT_MINUTES  wall-clock cap on one job once it has
#                     STARTED (default 360). Waiting for a job is not capped.
#   CI_RUNNER_DOCKER_GRACE_SECONDS  how long a Docker daemon that stops
#                     answering mid-job is waited for before the job is given
#                     up (default 180). With live-restore (install.sh) the job's
#                     container keeps running through a dockerd or containerd
#                     restart, so ending the watch then would remove a live job.
#
# Operations: the slot's state is written to $CI_RUNNER_STATE_DIR/slot-<n>.json
# (default /run/ci-runner) for `ci-runner-status`. It holds names, times and
# PIDs — never a token.
#
# Test seams: CI_RUNNER_API (API base URL), CI_RUNNER_ONCE=1 (one iteration),
# CI_RUNNER_POLL_SECONDS (watch interval), CI_RUNNER_DATA_DIR (loop files),
# CI_RUNNER_LOG_DRIVER (default journald; json-file where there is no journald).
set -euo pipefail

slot="${1:?usage: supervisor.sh <slot>}"
: "${CI_RUNNER_SCOPE:?CI_RUNNER_SCOPE is not set (repos/<owner>/<repo> or orgs/<org>)}"
: "${CI_RUNNER_LABELS:?CI_RUNNER_LABELS is not set}"
if [[ -z "${CI_RUNNER_TOKEN:-}" && -z "${CI_RUNNER_APP_ID:-}" ]]; then
  echo "ci-runner[${slot}]: set CI_RUNNER_APP_ID + CI_RUNNER_APP_KEY_FILE (GitHub App) or CI_RUNNER_TOKEN" >&2
  exit 64
fi
if [[ -n "${CI_RUNNER_APP_ID:-}" && ! -r "${CI_RUNNER_APP_KEY_FILE:-}" ]]; then
  echo "ci-runner[${slot}]: CI_RUNNER_APP_KEY_FILE is not a readable file" >&2
  exit 64
fi
image="${CI_RUNNER_IMAGE:-ci-runner:latest}"
api_base="${CI_RUNNER_API:-https://api.github.com}"
group_id="${CI_RUNNER_GROUP_ID:-1}"
prefix="${CI_RUNNER_NAME:-$(hostname -s)}-${slot}"
container="ci-runner-${slot}"
state_dir="${CI_RUNNER_STATE_DIR:-/run/ci-runner}"
state="${state_dir}/slot-${slot}.json"
data_dir="${CI_RUNNER_DATA_DIR:-/var/lib/ci-runner}"
poll="${CI_RUNNER_POLL_SECONDS:-5}"
job_timeout=$(( ${CI_RUNNER_JOB_TIMEOUT_MINUTES:-360} * 60 ))
docker_grace="${CI_RUNNER_DOCKER_GRACE_SECONDS:-180}"
max_failures=8

mkdir -p "$state_dir"

log() { echo "ci-runner[${slot}]: $*" >&2; }

# ── state for ci-runner-status ───────────────────────────────────────────────
# Rewritten whole (write + rename) so a reader never sees half a file.
phase=starting runner_name="" job="" job_started="" last_failure="" last_failure_at=""
save_state() {
  local pid=""
  pid=$(docker inspect -f '{{.State.Pid}}' "$container" 2>/dev/null || true)
  jq -n --arg slot "$slot" --arg phase "$phase" --arg runner "$runner_name" \
    --arg container "$container" --arg pid "${pid:-}" --arg job "$job" \
    --arg job_started "$job_started" --arg heartbeat "$(date +%s)" \
    --arg last_failure "$last_failure" --arg last_failure_at "$last_failure_at" \
    '{slot:$slot, phase:$phase, runner:$runner, container:$container, pid:$pid,
      job:$job, job_started:$job_started, heartbeat:($heartbeat|tonumber),
      last_failure:$last_failure, last_failure_at:$last_failure_at}' \
    > "${state}.tmp" && mv "${state}.tmp" "$state"
}
fail() { last_failure="$1"; last_failure_at="$(date -u +%FT%TZ)"; log "$1"; }

# ── GitHub credentials ───────────────────────────────────────────────────────
b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

# A GitHub App JWT (RS256, 9 minutes) signed with the App's private key.
app_jwt() {
  local now header payload unsigned sig
  now=$(date +%s)
  header=$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)
  payload=$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' $((now - 60)) $((now + 540)) "$CI_RUNNER_APP_ID" | b64url)
  unsigned="${header}.${payload}"
  sig=$(printf '%s' "$unsigned" | openssl dgst -sha256 -sign "$CI_RUNNER_APP_KEY_FILE" | b64url)
  printf '%s.%s' "$unsigned" "$sig"
}

gh_get() { # <token> <url>
  curl -fsS --retry 3 --retry-delay 2 -H "Authorization: Bearer $1" \
    -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" "$2"
}

# The token this iteration uses. For an App: a fresh installation token (1 h)
# narrowed to runner administration on the scope and nothing else.
token=""
auth() {
  if [[ -z "${CI_RUNNER_APP_ID:-}" ]]; then token="$CI_RUNNER_TOKEN"; return 0; fi
  local jwt inst body
  jwt=$(app_jwt) || return 1
  inst="${CI_RUNNER_APP_INSTALLATION_ID:-}"
  if [[ -z "$inst" ]]; then
    inst=$(gh_get "$jwt" "${api_base}/${CI_RUNNER_SCOPE}/installation" | jq -er '.id') || return 1
  fi
  if [[ "$CI_RUNNER_SCOPE" == repos/* ]]; then
    body=$(jq -n --arg r "${CI_RUNNER_SCOPE##*/}" '{repositories:[$r], permissions:{administration:"write"}}')
  else
    body='{"permissions":{"organization_self_hosted_runners":"write"}}'
  fi
  token=$(curl -fsS --retry 3 --retry-delay 2 -X POST -H "Authorization: Bearer ${jwt}" \
    -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" \
    "${api_base}/app/installations/${inst}/access_tokens" -d "$body" | jq -er '.token') || return 1
}

api() {
  curl -fsS --retry 3 --retry-delay 2 \
    -H "Authorization: Bearer ${token}" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "$@"
}

# A slot killed mid-job (reboot, OOM, timeout, `systemctl restart`) leaves its
# runner registered and offline. Remove this slot's leftovers so the runner
# list only ever shows machines that exist — and never another slot's.
remove_stale() {
  local ids
  ids=$(api "${api_base}/${CI_RUNNER_SCOPE}/actions/runners?per_page=100" \
    | jq -r --arg p "${prefix}-" \
        '.runners[] | select(.status == "offline" and (.name | startswith($p))) | .id') || return 0
  for id in $ids; do
    api -X DELETE "${api_base}/${CI_RUNNER_SCOPE}/actions/runners/${id}" >/dev/null || true
  done
}

jit_config() {
  # runner_name is set by the caller: this runs in a $(…) subshell, so an
  # assignment here would never reach the state file or the logs.
  # The work folder is GitHub's own, /home/runner/work, not the runner's
  # default `_work` under its install directory. actions/cache stores a path
  # outside the workspace RELATIVE to the workspace: saved on GitHub as
  # ../../../.cache/ms-playwright, it restored under /home/runner/actions-runner
  # here, so the Playwright browser and the pnpm store were never found.
  local body
  body=$(jq -n \
    --arg name "$runner_name" \
    --arg labels "$reg_labels" \
    --argjson group "$group_id" \
    '{name: $name, runner_group_id: $group, work_folder: "/home/runner/work",
      labels: ($labels | split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0))
        | reduce .[] as $l ([]; if any(.[]; . == $l) then . else . + [$l] end))}')
  api -X POST "${api_base}/${CI_RUNNER_SCOPE}/actions/runners/generate-jitconfig" -d "$body" \
    | jq -er '.encoded_jit_config'
}

# ── an idle main slot also takes light and medium jobs (FUT-6459) ────────────
# A main-pool host (two 4-core slots) often works with one slot empty: 22% of
# the main slot-hours on 2026-12-21/22, about 80 slot-hours. Light and medium
# jobs (medians 11 s and 26 s) meanwhile boot hosts of their own. So a slot in
# CI_RUNNER_SHARE_SLOTS (default `1`; `all`, or a comma list) registers its next
# runner with CI_RUNNER_SHARE_LABELS too (e.g.
# `future-pay-ci-light,future-pay-ci-medium`), but only when GitHub lists no
# queued job for this host's own label (the first of CI_RUNNER_LABELS): a light
# job must never take the slot a main job is waiting for. The read is the
# scaler's (wake/github.mjs, queuedJobIds): the queued and in-progress runs,
# then each run's latest jobs. It fails closed: an error, an answer that does
# not parse, more than CI_RUNNER_SHARE_MAX_RUNS runs (10; a busy hour, when
# sharing is not wanted anyway) or CI_RUNNER_SHARE_CHECK_SECONDS (5) in all
# registers the normal labels. CI_RUNNER_SHARE_LABELS empty (the default): off.
# CI_RUNNER_SHARE_CHECK=0 skips the read and always offers the shared labels: an
# ordinary hour lists more runs than the cap (15 queued and 13 in progress on
# 2026-12-23 16:44 UTC), so the checked arm would almost never share. Unchecked,
# a main job may wait for a short light job, or the main scaler launches as
# usual, since a busy shared runner is not idle capacity.
# CI_RUNNER_SHARE_CHECK=idle makes the slot the light and medium jobs' last
# resort instead: it shares only while those pools have no idle runner. With a
# light host idle, a light job that took the main slot would leave it to idle
# out, and a main job arriving then would boot a 2xlarge. It asks GitHub
# nothing: the light and medium scalers write what they saw at their last
# evaluation to /ci-runner/<label>/idle (wake/idle.mjs), and one
# `aws ssm get-parameters` reads them all. It shares only when every share
# label has its parameter, each is at most CI_RUNNER_SHARE_IDLE_MAX_AGE (420 s:
# the sweep writes every 5 minutes) old, and none counts an idle runner without
# this host's own label (the other main hosts' sharing runners carry the light
# label too). Anything else, or CI_RUNNER_SHARE_CHECK_SECONDS spent, registers
# the normal labels.
share_slot=0
if [[ -n "${CI_RUNNER_SHARE_LABELS:-}" ]]; then
  case ",${CI_RUNNER_SHARE_SLOTS-1}," in
    ,all,) share_slot=1 ;;
    *",${slot},"*) share_slot=1 ;;
  esac
fi
share_check="${CI_RUNNER_SHARE_CHECK:-1}"
share_seconds="${CI_RUNNER_SHARE_CHECK_SECONDS:-5}"
share_max_runs="${CI_RUNNER_SHARE_MAX_RUNS:-10}"
share_max_age="${CI_RUNNER_SHARE_IDLE_MAX_AGE:-420}"
own_label=$(jq -rn --arg l "$CI_RUNNER_LABELS" '$l | split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0)) | .[0] // ""')
reg_labels="$CI_RUNNER_LABELS"

# A token that can read Actions: the registration token is narrowed to runner
# administration only. A PAT is used as it is.
share_token() { # <seconds>
  if [[ -z "${CI_RUNNER_APP_ID:-}" ]]; then printf '%s' "$CI_RUNNER_TOKEN"; return 0; fi
  local jwt inst body
  jwt=$(app_jwt) || return 1
  inst="${CI_RUNNER_APP_INSTALLATION_ID:-}"
  if [[ -z "$inst" ]]; then
    inst=$(curl -fsS --max-time "$1" -H "Authorization: Bearer ${jwt}" -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" "${api_base}/${CI_RUNNER_SCOPE}/installation" | jq -er '.id') || return 1
  fi
  body=$(jq -n --arg r "${CI_RUNNER_SCOPE##*/}" '{repositories:[$r], permissions:{actions:"read"}}')
  curl -fsS --max-time "$1" -X POST -H "Authorization: Bearer ${jwt}" \
    -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" \
    "${api_base}/app/installations/${inst}/access_tokens" -d "$body" | jq -er '.token'
}
share_get() { # <token> <seconds> <url>; no retry: the deadline is short
  curl -fsS --max-time "$2" -H "Authorization: Bearer $1" \
    -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" "$3"
}
# Prints how many jobs for <label> are queued (0, or the first run's count
# that has any); fails when the answer cannot be trusted.
main_queued() { # <label>
  local label="$1" deadline left t status ids="" id n
  [[ -n "$label" && "$CI_RUNNER_SCOPE" =~ ^repos/[^/]+/[^/]+$ ]] || return 1
  deadline=$(( $(date +%s) + share_seconds ))
  t=$(share_token "$share_seconds") || return 1
  [[ -n "$t" ]] || return 1
  # The runs first (two requests), so a busy hour, with more runs than
  # share_max_runs, costs no job list: the App's allowance is the scalers' too.
  for status in queued in_progress; do
    left=$(( deadline - $(date +%s) )); (( left > 0 )) || return 1
    ids+=" $(share_get "$t" "$left" "${api_base}/${CI_RUNNER_SCOPE}/actions/runs?status=${status}&per_page=100" \
      | jq -er '.workflow_runs | if type == "array" then map(.id | tostring) | join(" ") else error("no runs") end')" || return 1
  done
  local -a runs
  read -ra runs <<<"$ids"
  (( ${#runs[@]} <= share_max_runs )) || return 1
  for id in "${runs[@]}"; do
    [[ "$id" =~ ^[0-9]+$ ]] || return 1
    left=$(( deadline - $(date +%s) )); (( left > 0 )) || return 1
    n=$(share_get "$t" "$left" "${api_base}/${CI_RUNNER_SCOPE}/actions/runs/${id}/jobs?filter=latest&per_page=100" \
      | jq -er --arg l "$label" '.jobs | if type == "array" then map(select(.status == "queued" and ((.labels // []) | index([$l])))) | length else error("no jobs") end') || return 1
    [[ "$n" =~ ^[0-9]+$ ]] || return 1
    if (( n > 0 )); then printf '%s\n' "$n"; return 0; fi
  done
  printf '0\n'
}
# Prints how many idle runners of the share labels' pools lack <own label>,
# from the scalers' parameters; prints why and fails when that is not known.
share_idle() { # <own label>
  local own="$1" l out
  local -a names=()
  [[ -n "$own" && -n "${CI_RUNNER_REGION:-}" && "$share_max_age" =~ ^[0-9]+$ && "$share_seconds" =~ ^[0-9]+$ && "$share_seconds" != 0 ]] \
    || { echo "no region, own label or limits"; return 1; }
  for l in ${CI_RUNNER_SHARE_LABELS//,/ }; do
    [[ "$l" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "'${l}' is not a label"; return 1; }
    names+=("/ci-runner/${l}/idle")
  done
  (( ${#names[@]} )) || { echo "no share label"; return 1; }
  # One attempt, inside the deadline: a slot waits for this before it registers.
  out=$(AWS_MAX_ATTEMPTS=1 timeout "$share_seconds" aws ssm get-parameters --region "$CI_RUNNER_REGION" \
    --names "${names[@]}" --output json --cli-connect-timeout "$share_seconds" --cli-read-timeout "$share_seconds" 2>/dev/null) \
    || { echo "the SSM read failed or timed out"; return 1; }
  out=$(jq -r --argjson now "$(date +%s)" --argjson max "$share_max_age" --arg own "$own" --argjson n "${#names[@]}" '
    def count: if (.by | type) == "object"
      then [.by | to_entries[] | select((.key | split(",") | index([$own])) | not) | .value] | add // 0
      else .idle end;
    if ((.InvalidParameters // []) | length) > 0 then "!missing \(.InvalidParameters | join(" "))"
    elif ((.Parameters // []) | length) != $n then "!an answer without every parameter"
    else [.Parameters[] | {name: .Name, v: (try (.Value | fromjson) catch null)}] as $ps
      | ($ps | map(select((.v | type) != "object" or (.v.at | type) != "number" or (.v.idle | type) != "number")) | map(.name)) as $bad
      | if ($bad | length) > 0 then "!unreadable \($bad | join(" "))"
        else ($ps | map(select($now - .v.at > $max)) | map("\(.name) \($now - .v.at)s old")) as $stale
        | if ($stale | length) > 0 then "!stale \($stale | join(", "))"
          else [$ps[] | .v | count] as $c
          | if ($c | all(type == "number" and . >= 0)) then "\($c | add) \([$ps[] | $now - .v.at] | max)"
            else "!unreadable counts" end
          end
        end
    end' <<<"$out" 2>/dev/null) || { echo "an answer that does not parse"; return 1; }
  [[ "$out" =~ ^[0-9]+\ -?[0-9]+$ ]] || { echo "${out#!}"; return 1; }
  printf '%s\n' "$out"
}
# Sets reg_labels for this registration and logs the decision in one line.
choose_labels() {
  reg_labels="$CI_RUNNER_LABELS"
  (( share_slot )) || return 0
  local n
  if [[ "$share_check" == 0 ]]; then
    reg_labels="${CI_RUNNER_LABELS},${CI_RUNNER_SHARE_LABELS}"
    log "share: unchecked (CI_RUNNER_SHARE_CHECK=0); ${runner_name} also takes ${CI_RUNNER_SHARE_LABELS}"
  elif [[ "$share_check" == idle ]]; then
    if ! n=$(share_idle "$own_label"); then
      log "share: the idle ${CI_RUNNER_SHARE_LABELS} runners are not known (${n}); ${runner_name} takes ${own_label:-its own} jobs only"
    elif (( ${n%% *} > 0 )); then
      log "share: ${n%% *} idle ${CI_RUNNER_SHARE_LABELS} runner(s) (seen ${n##* }s ago); ${runner_name} takes ${own_label} jobs only"
    else
      reg_labels="${CI_RUNNER_LABELS},${CI_RUNNER_SHARE_LABELS}"
      log "share: no idle ${CI_RUNNER_SHARE_LABELS} runner (seen ${n##* }s ago); ${runner_name} also takes ${CI_RUNNER_SHARE_LABELS}"
    fi
  elif ! n=$(main_queued "$own_label"); then
    log "share: the ${own_label:-?} queue could not be read; ${runner_name} takes ${own_label:-its own} jobs only"
  elif (( n > 0 )); then
    log "share: ${n} ${own_label} job(s) queued; ${runner_name} takes ${own_label} jobs only"
  else
    reg_labels="${CI_RUNNER_LABELS},${CI_RUNNER_SHARE_LABELS}"
    log "share: no ${own_label} job queued; ${runner_name} also takes ${CI_RUNNER_SHARE_LABELS}"
  fi
  return 0
}

# ── per-job disk ─────────────────────────────────────────────────────────────
mnt="${data_dir}/slot-${slot}"
img="${data_dir}/slot-${slot}.img"
disk_up() {
  [[ -n "${CI_RUNNER_DISK:-}" ]] || return 0
  mkdir -p "$data_dir" "$mnt"
  mountpoint -q "$mnt" && umount -l "$mnt"
  rm -f "$img"
  truncate -s "$CI_RUNNER_DISK" "$img"
  mkfs.ext4 -q -F -m 0 "$img"
  mount -o loop "$img" "$mnt"
  mkdir -p "$mnt/docker" "$mnt/work"
}
disk_down() {
  [[ -n "${CI_RUNNER_DISK:-}" ]] || return 0
  mountpoint -q "$mnt" && umount -l "$mnt" || true
  rm -f "$img"
}

# ── the slot's own pnpm store (FUT-6459) ─────────────────────────────────────
# Every job used to download all of future-pay's ~1900 packages from npm, about
# 500 MB, which was 61% of the fleet's inbound bytes (and so of the ACKs AWS
# bills as egress). The image's warm store could not replace it: mounted on its
# own path it is another mount than the workspace, so pnpm copied every file
# and the install got slower (30-61 s against 13.6 s, 2026-09-25).
#
# So a slot that keeps a store mounts ONE host directory as the whole work
# folder, with the store inside it: store and node_modules share a mount and
# pnpm hardlinks. The store outlives the job (and, below, the checkouts' git
# objects); nothing else does: the rest of the directory is removed before and
# after every job. The first job of a slot downloads as before, every later job
# on that host reuses what it fetched.
# CI_RUNNER_PNPM_KEEP_SLOTS lists the slots that keep one (default `all`), or
# empty for none. Slot 1 alone was the arm of the experiment: seeded from the
# image it downloaded 34 packages a job against 2,117 for slot 2 and installed
# in 19 s against 34 s (2026-12-10/11, 210 and 143 jobs), so every slot keeps one.
# Never with a per-job disk, whose work folder is reformatted every job.
keep_store=0
if [[ -z "${CI_RUNNER_DISK:-}" ]]; then
  case ",${CI_RUNNER_PNPM_KEEP_SLOTS-all}," in
    ,all,) keep_store=1 ;;
    *",${slot},"*) keep_store=1 ;;
  esac
fi
work="${data_dir}/slot-${slot}-work"
store_max_mb="${CI_RUNNER_PNPM_KEEP_MAX_MB:-16000}"
# The image's store (prepare-golden.sh with PNPM_STORE_PACKAGES), hardlinked
# into a slot's empty store: the same filesystem, so no byte is copied, and a
# host's FIRST job reuses it too. A host runs ~1.4 jobs per slot before it
# stops (2026-12-10: 48 slot-1 jobs on 34 hosts), so a store filled by the
# slot alone saved only a third of the downloads (FUT-6459).
seed="${CI_RUNNER_PNPM_SEED:-${data_dir}/pnpm-store}"
# The image carries that copy ready made (SEED_ONLY below, FUT-8910): made at a
# host's first start, it read every inode from a disk that is slow on first
# touch, the likely cause of a first job's longer wait. While this marker exists no
# container has had the copy, so its size is not checked either: `du` reads the
# same inodes. It sits outside the work folder, where no job can write it.
unused="${data_dir}/slot-${slot}.unused"
# ── the slot's git objects and actions (FUT-6459) ────────────────────────────
# With npm off the wire, a job's checkout was the bulk of what a host downloads:
# 146 MB a job on 7 hosts (89 jobs, 2026-12-16 20:30-20:55 UTC), against 108 MB
# for a depth-1 fetch of future-pay and 194 MB for its history. So the work
# folder also keeps each checkout's `.git` (`<repo>/<repo>/.git`, nothing of its
# tree) and the runner's `_actions` and `_tool`. actions/checkout finds the
# repository, cleans and resets it, and fetches only what the slot lacks: a
# week-old `.git` took 19 MB instead of 108 (2026-12-16), a minutes-old one
# about nothing. A slot ran 2.84 jobs that evening (301 jobs on 106 slots), so
# about two checkouts in three fetch next to nothing. A checkout it cannot
# reuse it deletes and fetches whole, as before. Past CI_RUNNER_GIT_KEEP_MAX_MB
# they are dropped like an over-cap store.
#
# FUT-7169: the first version kept the `.git` whole, config and sparse patterns
# included, and a full checkout after a non-cone sparse one wrote only the last
# job's few paths. It ran on the fleet for about 80 minutes and broke other
# PRs. Its unit tests only looked at which files survived. So a kept `.git` is now rebuilt
# (git_rebuild, below), kept-checkout-replay.test.mjs runs actions/checkout's
# own command order job after job on one slot, and the change comes back as an
# experiment: CI_RUNNER_GIT_KEEP_SLOTS lists the slots that keep checkouts
# (`1`, `all`, or empty for none). Slot 1 ran as the arm against slot 2 for
# ten hours: fewer failed jobs, checkout 33% and jobs 11% faster, and 58% fewer
# git bytes per checkout. So the default is `all`. CI_RUNNER_GIT_KEEP=0 turns
# it off everywhere.
keep_git=0
if (( keep_store )) && [[ "${CI_RUNNER_GIT_KEEP:-1}" != 0 ]]; then
  case ",${CI_RUNNER_GIT_KEEP_SLOTS-all}," in
    ,all,) keep_git=1 ;;
    *",${slot},"*) keep_git=1 ;;
  esac
fi
git_max_mb="${CI_RUNNER_GIT_KEEP_MAX_MB:-6000}"
# A kept `.git` is rebuilt from what the fetch saves, never kept whole (FUT-7169).
# Its config, index and info/ are the last job's: a non-cone sparse checkout
# leaves core.sparseCheckout=true and its patterns there, the next full
# checkout's `sparse-checkout disable` + `--unset-all extensions.worktreeConfig`
# brings them back, and that job checks out a few paths of the old ref (no
# package.json, "not uptodate" errors). Its hooks and config (core.fsmonitor,
# core.hooksPath) would also run in the next job, which may hold more privilege.
# So only objects/ (without alternates), shallow, the remote refs of packed-refs
# and refs/remotes move into a fresh `.git`, with HEAD detached at the commit it
# held and a config that names only the origin URL. Files are moved, written and
# read as data: no git runs as root on a config a job wrote. A HEAD or URL that
# does not parse, or a symlink in what is used, drops the checkout, and the next
# job fetches whole.
git_origin_url() {
  awk '
    /^[[:space:]]*\[/ { s = ($0 ~ /^[[:space:]]*\[remote "origin"\][[:space:]]*$/); next }
    s && /^[[:space:]]*url[[:space:]]*=/ { sub(/^[[:space:]]*url[[:space:]]*=[[:space:]]*/, ""); sub(/[[:space:]]+$/, ""); print; exit }
  ' "$1/config" 2>/dev/null
}
git_head_sha() {
  local g="$1" line ref
  [[ -f "$g/HEAD" && ! -L "$g/HEAD" ]] || return 1
  IFS= read -r line < "$g/HEAD" || [[ -n "$line" ]] || return 1
  if [[ "$line" =~ ^[0-9a-f]{40}$ ]]; then
    printf '%s\n' "$line"
  elif [[ "$line" =~ ^ref:\ (refs/[A-Za-z0-9._/-]+)$ && "$line" != *..* ]]; then
    ref="${BASH_REMATCH[1]}"
    if [[ -f "$g/$ref" && ! -L "$g/$ref" ]]; then
      IFS= read -r line < "$g/$ref" || [[ -n "$line" ]] || return 1
      printf '%s\n' "$line"
    elif [[ -f "$g/packed-refs" && ! -L "$g/packed-refs" ]]; then
      awk -v r="$ref" '$2 == r { print $1; exit }' "$g/packed-refs"
    fi
  fi
}
git_rebuild() {
  local g="$1/.git" n="$1/.git.rebuild" url sha owner
  [[ -d "$g" && ! -L "$g" && -d "$g/objects" && ! -L "$g/objects" ]] || return 1
  # Root follows a symlink anywhere along a path, not only at its end: a job's
  # `objects/info -> /etc` or `refs -> /host/dir` would have it delete, move or
  # read host files. So any symlink in what is used refuses the whole `.git`,
  # before anything is touched; a FIFO for config or HEAD would hang the read.
  [[ -f "$g/config" && ! -L "$g/config" && -f "$g/HEAD" && ! -L "$g/HEAD" && ! -L "$g/refs" ]] || return 1
  [[ ! -L "$g/packed-refs" && ! -L "$g/shallow" ]] || return 1
  [[ -z "$(find "$g/objects" "$g/refs" -type l -print -quit 2>/dev/null)" ]] || return 1
  # A sparse checkout fetches with --filter=blob:none: its objects miss blobs,
  # and only the config this rebuild drops tells git so. Kept, its tip is a
  # "have" whose blobs the server never sends, and every later fetch of that
  # line fails ("remote did not send all necessary objects"). So a partial
  # clone is never kept; the job after a sparse one starts fresh.
  [[ -z "$(find "$g/objects/pack" -maxdepth 1 -name '*.promisor' -print -quit 2>/dev/null)" ]] || return 1
  grep -Eqi '^[[:space:]]*(promisor|partialclonefilter)[[:space:]]*=' "$g/config" 2>/dev/null && return 1
  url=$(git_origin_url "$g") || true
  [[ "$url" =~ ^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
  sha=$(git_head_sha "$g") || true
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  owner=$(stat -c '%u:%g' "$g") || return 1
  # An empty info/ as `git init` makes: a non-cone sparse checkout appends to
  # info/sparse-checkout and does not create the folder.
  rm -rf "$n" && mkdir -p "$n/refs/heads" "$n/refs/tags" "$n/info" || return 1
  mv "$g/objects" "$n/objects" || return 1
  rm -rf "$n/objects/info/alternates" "$n/objects/info/http-alternates"
  [[ -f "$g/shallow" && ! -L "$g/shallow" ]] && { mv "$g/shallow" "$n/shallow" || return 1; }
  if [[ -f "$g/packed-refs" && ! -L "$g/packed-refs" ]]; then
    grep -E '^(# pack-refs with:.*|[0-9a-f]{40} refs/remotes/[^[:space:]]+)$' "$g/packed-refs" > "$n/packed-refs" || true
  fi
  [[ -d "$g/refs/remotes" && ! -L "$g/refs/remotes" ]] && { mv "$g/refs/remotes" "$n/refs/remotes" || return 1; }
  find "$n/refs" -name '*.lock' -prune -exec rm -rf {} + 2>/dev/null || true
  printf '%s\n' "$sha" > "$n/HEAD" || return 1
  printf '[remote "origin"]\n\turl = %s\n' "$url" > "$n/config" || return 1
  # Moved files keep the job's owner; what is written here is root's until chowned.
  # Only these: a moved file could be a job's hardlink, and chown follows inodes.
  chown -h "$owner" "$n" "$n/refs" "$n/refs/heads" "$n/refs/tags" "$n/info" "$n/HEAD" "$n/config" || return 1
  [[ -f "$n/packed-refs" ]] && { chown -h "$owner" "$n/packed-refs" || return 1; }
  rm -rf "$g" && mv "$n" "$g"
}
work_reset() {
  (( keep_store )) || return 0
  mkdir -p "$work"
  if (( keep_git )); then
    local mb
    mb=$(find "$work" -mindepth 3 -maxdepth 3 -name .git -type d -print0 2>/dev/null | xargs -0 -r du -scm 2>/dev/null | tail -n1 | cut -f1) || true
    if [[ -n "$mb" ]] && (( mb > git_max_mb )); then
      log "kept checkouts at ${mb} MB, over ${git_max_mb}: dropped"
      find "$work" -mindepth 3 -maxdepth 3 -name .git -type d -exec rm -rf {} + 2>/dev/null || true
    fi
    find "$work" -mindepth 1 -maxdepth 1 ! -name .pnpm-store ! -name _actions ! -name _tool ! -name '[._]*' -type d -print0 2>/dev/null \
      | while IFS= read -r -d '' top; do
          find "$top" -mindepth 1 -maxdepth 1 -print0 | while IFS= read -r -d '' sub; do
            if [[ -d "$sub/.git" && ! -L "$sub" && ! -L "$sub/.git" ]]; then
              find "$sub" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} + 2>/dev/null || true
              if ! git_rebuild "$sub"; then
                log "kept checkout ${sub#"$work"/} could not be rebuilt (HEAD, origin URL, a symlink or a partial clone): dropped"
                rm -rf "$sub" 2>/dev/null || true
              fi
            else
              rm -rf "$sub" 2>/dev/null || true
            fi
          done
        done || true
    find "$work" -mindepth 1 -maxdepth 1 -type d -empty ! -name .pnpm-store -delete 2>/dev/null || true
    find "$work" -mindepth 1 -maxdepth 1 ! -name .pnpm-store ! -name _actions ! -name _tool \( ! -type d -o -name '[._]*' \) -exec rm -rf {} + 2>/dev/null || true
  else
    find "$work" -mindepth 1 -maxdepth 1 ! -name .pnpm-store -exec rm -rf {} + 2>/dev/null || true
  fi
  # A store past its cap starts again empty: the disk is the slot's too.
  local mb
  [[ -d "$work/.pnpm-store" && ! -e "$unused" ]] || return 0
  mb=$(du -sm "$work/.pnpm-store" 2>/dev/null | cut -f1) || true
  if [[ -n "$mb" ]] && (( mb > store_max_mb )); then
    log "pnpm store at ${mb} MB, over ${store_max_mb}: emptied"
    rm -rf "$work/.pnpm-store"
  fi
}
# pnpm 12 keeps one SQLite index per store (v11/index.db, with a -wal and a -shm
# beside it while in use) and writes it in place. Hard-linked, it is one file
# under every slot: an install in one slot writes the others' index, and they
# list packages they do not hold (FUT-9348). So a slot's copy gets index files
# of its own. Copied beside the link, then renamed over it:
# the image's file is never written through. A store with no such file (v10
# alone) passes; one that fails to copy fails the whole copy.
own_index() { # <store copy>
  find "$1" -maxdepth 2 -name 'index.db*' -type f \
    -exec bash -c 'for f; do cp -p "$f" "$f.own" && mv -f "$f.own" "$f" || exit 1; done' _ {} + 2>/dev/null
}
work_seed() {
  (( keep_store )) || return 0
  [[ -d "$seed" && ! -e "$work/.pnpm-store" ]] || return 0
  if cp -al "$seed" "$work/.pnpm-store.tmp" 2>/dev/null && own_index "$work/.pnpm-store.tmp"; then
    mv "$work/.pnpm-store.tmp" "$work/.pnpm-store"
  else
    rm -rf "$work/.pnpm-store.tmp"
    log "could not seed the pnpm store from ${seed}; the job downloads"
  fi
}

# Whatever happened — job done, crash, timeout, `systemctl stop` — nothing of
# the job survives this slot.
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  disk_down
  work_reset
}

# A runner whose container ended deregisters itself (it is single-use) or is
# swept by the next iteration's remove_stale. One still waiting when the slot
# STOPS has neither: it would sit offline under Settings → Runners until this
# slot next starts, and for ever if it never does. So the slot takes its own
# registration with it — by exact name, never a neighbour's.
live=0
deregister_self() {
  (( live )) && [[ -n "$runner_name" ]] || return 0
  local id
  auth || return 0
  id=$(api --max-time 10 "${api_base}/${CI_RUNNER_SCOPE}/actions/runners?per_page=100" \
    | jq -r --arg n "$runner_name" '.runners[] | select(.name == $n) | .id') || return 0
  [[ -n "$id" ]] || return 0
  api --max-time 10 -X DELETE "${api_base}/${CI_RUNNER_SCOPE}/actions/runners/${id}" >/dev/null \
    && log "deregistered ${runner_name}" || true
}
on_exit() { cleanup; deregister_self; live=0; phase=stopped; save_state 2>/dev/null || true; }

# ── draining ─────────────────────────────────────────────────────────────────
# New scripts or a new image must never cost a running job: a restart removes
# the container mid-build (it cost a production CD job on 2026-09-24).
# install.sh asks for a drain by touching $state_dir/drain instead of
# restarting. A slot with no job answers at once; a slot with a job answers
# when the job ends, then exits for systemd to start the new scripts.
#
# A waiting runner is released through the API first. GitHub refuses to delete
# a runner it has just handed a job (422, busy), so the release cannot race an
# assignment; only after the delete succeeds is the container removed. A stale
# image alone (the weekly rebuild) recycles a waiting runner the same way,
# without exiting.
drain_file="${state_dir}/drain"
started_epoch=$(date +%s)
drain_requested() {
  [[ -e "$drain_file" ]] && (( $(stat -c %Y "$drain_file") > started_epoch ))
}
image_stale() {
  local want have
  want=$(docker image inspect -f '{{.Id}}' "$image" 2>/dev/null) || return 1
  have=$(docker inspect -f '{{.Image}}' "$container" 2>/dev/null) || return 1
  [[ -n "$want" && "$want" != "$have" ]]
}
release_idle() {
  local id
  auth || return 1
  id=$(api --max-time 10 "${api_base}/${CI_RUNNER_SCOPE}/actions/runners?per_page=100" \
    | jq -r --arg n "$runner_name" '.runners[] | select(.name == $n) | .id') || return 1
  [[ -n "$id" ]] || return 1
  api --max-time 10 -X DELETE "${api_base}/${CI_RUNNER_SCOPE}/actions/runners/${id}" >/dev/null || return 1
  docker rm -f "$container" >/dev/null 2>&1 || true
  live=0
}
trap on_exit EXIT
trap 'exit 143' TERM INT

# ── one job ──────────────────────────────────────────────────────────────────
# Whether the job's container is still running. A Docker daemon that does not
# answer is not a finished job: a dockerd or containerd restart (a package
# upgrade's service restart, FUT-5281) used to end this watch at once, and the
# cleanup then removed a container that live-restore had kept alive. So an
# unanswered inspect is retried until the daemon answers again or
# docker_grace seconds pass; only a daemon that answers and says the container
# is not running ends the job.
container_running() {
  local out down_since=""
  while true; do
    if out=$(timeout 15 docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null); then
      [[ -z "$down_since" ]] || log "docker answers again; still watching job '${job:-?}'"
      [[ "$out" == "true" ]]
      return
    fi
    if timeout 15 docker info >/dev/null 2>&1; then
      return 1   # the daemon answers and the container is gone
    fi
    if [[ -z "$down_since" ]]; then
      down_since=$(date +%s)
      log "docker does not answer; waiting up to ${docker_grace}s before giving up the job"
    elif (( $(date +%s) - down_since >= docker_grace )); then
      log "docker did not answer for ${docker_grace}s; giving up the job"
      return 1
    fi
    sleep "$poll"
  done
}


# A job that ended with no result (the runner or its worker died, or the cap
# killed it) leaves its reason in the runner's own diagnostic logs, inside the
# container this slot is about to remove. Their last lines go to the journal
# first, where host-logs.py ships them to CloudWatch (FUT-5281): the newest
# Runner_* and Worker_* file, DIAG_LINES lines each, token shapes masked.
diag_dir=/home/runner/actions-runner/_diag
diag_lines="${CI_RUNNER_DIAG_LINES:-20}"
diag_tail() {
  local tmp f name kind
  tmp=$(mktemp -d) || return 0
  if timeout 20 docker cp "${container}:${diag_dir}" - 2>/dev/null | tar -x -C "$tmp" 2>/dev/null; then
    for kind in Runner Worker; do
      f=$(find "$tmp" -type f -name "${kind}_*.log" -printf '%T@ %p\n' 2>/dev/null | sort -n | tail -n 1 | cut -d' ' -f2- || true)
      [[ -n "$f" ]] || continue
      name=$(basename "$f")
      tail -n "$diag_lines" "$f" | cut -c1-400 \
        | sed -E 's/(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/<redacted>/g; s/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/<redacted>/g; s/[A-Za-z0-9+\/_=-]{64,}/<redacted>/g' \
        | while IFS= read -r line; do log "diag ${name}: ${line}"; done || true
    done
  else
    log "diag: the runner's _diag could not be read from ${container}"
  fi
  rm -rf "$tmp"
}

# The job's ledger line (job-usage.sh writes it at job end: run, attempt,
# workflow, event, start and wall time), copied out of the exited container
# and logged, so host-logs.py ships it to CloudWatch and the daily report
# reads every fleet job from there in one query (FUT-5837). A job that never
# reached its completed hook (killed, or its host lost) has no line; the
# report reads such runs from GitHub.
usage_file=/run/ci-runner-usage/ledger
usage_out() {
  local tmp line
  tmp=$(mktemp -d) || return 0
  if timeout 20 docker cp "${container}:${usage_file}" - 2>/dev/null | tar -x -C "$tmp" 2>/dev/null && [[ -f "$tmp/ledger" ]]; then
    # One job per container, and the hook writes its line after the job's
    # last step: only the last line is the hook's. A step may append others
    # (it runs as `runner`, which can write the file), so they are not read.
    line=$(tail -n 1 "$tmp/ledger")
    # host-logs.py cuts a line at 1,000 characters, prefix included.
    [[ "$line" == '{"v":1,'*'}' && ${#line} -le 960 ]] && log "usage ${line}"
  fi
  rm -rf "$tmp"
}

# Watches the container until it exits: records the job it picked up, keeps
# the heartbeat fresh, and kills it if the job outlives its cap.
watch_job() {
  local since started_at=0 out result
  since=$(date +%s)
  while container_running; do
    if [[ -z "$job" ]]; then
      out=$(docker logs --since "$since" "$container" 2>&1 | grep -m1 -o 'Running job: .*' || true)
      if [[ -n "$out" ]]; then
        job="${out#Running job: }"; started_at=$(date +%s); job_started="$(date -u +%FT%TZ)"
        phase=running; log "running job '${job}' as ${runner_name}"
      elif { drain_requested || image_stale; } && release_idle; then
        log "released waiting runner ${runner_name} (drain or new image)"
        return 0
      fi
    elif (( $(date +%s) - started_at > job_timeout )); then
      fail "job '${job}' exceeded ${job_timeout}s; killing it"
      diag_tail
      docker rm -f "$container" >/dev/null 2>&1 || true
      return 0
    fi
    save_state
    sleep "$poll"
  done
  result=$(docker logs "$container" 2>&1 | grep -o 'completed with result: [A-Za-z]*' | tail -n1 | awk '{print $4}' || true)
  # Whether or not the poll saw "Running job:": a job shorter than the poll
  # (the light pool's are ~20 s) is still a job, and its line is the ledger.
  usage_out
  if [[ -n "$job" && "$result" != "Succeeded" ]]; then
    fail "job '${job}' ended with result: ${result:-unknown}"
    # A Failed or Canceled job ended normally; one with no result did not.
    [[ -n "$result" ]] || diag_tail
  fi
}

# PROT-526: on 2026-12-17 from 17:20 UTC, three github.com addresses
# (4.225.11.194, 4.225.187.240, 4.225.189.240) stopped answering every host in
# eu-north-1, while github.com's other addresses kept serving the same hosts.
# DNS hands a job one address; a job given a silent one hung 135 s in git and
# failed. So before each job the slot connects to the address github.com
# resolves to, and if it does not answer in CI_RUNNER_GITHUB_PROBE_S seconds,
# pins github.com in the job container (--add-host) to the first of
# CI_RUNNER_GITHUB_FALLBACK_IPS that does. An address that answers is pinned
# too: on 12-17 a job whose checkout fetched fine looked github.com up again
# 26 s later, got a silent address and failed. CI_RUNNER_GITHUB_PIN=0 turns it
# off.
github_reach() {
  timeout "${CI_RUNNER_GITHUB_PROBE_S:-3}" bash -c "exec 3<>/dev/tcp/$1/443" 2>/dev/null
}
github_pin() {
  [[ "${CI_RUNNER_GITHUB_PIN:-1}" != 0 ]] || return 0
  local ip c
  ip=$(getent ahostsv4 github.com 2>/dev/null | awk 'NR == 1 {print $1}')
  [[ -n "$ip" ]] || return 0
  # Pinned even when it answers: github.com's DNS rotates, and a job's later
  # lookup could land on a silent address (a 135 s fetch after a good checkout).
  if github_reach "$ip"; then
    args+=(--add-host "github.com:${ip}")
    return 0
  fi
  for c in ${CI_RUNNER_GITHUB_FALLBACK_IPS-172.130.201.80 172.130.153.16 172.130.18.192 172.130.45.112 172.130.99.48 140.82.121.4 140.82.121.3}; do
    [[ "$c" == "$ip" ]] && continue
    if github_reach "$c"; then
      log "github.com at ${ip} does not answer on 443: the job uses ${c}"
      args+=(--add-host "github.com:${c}")
      return 0
    fi
  done
  log "github.com at ${ip} does not answer on 443, nor does any fallback"
}

run_one() {
  disk_up
  work_reset
  work_seed
  local args=(run -d --name "$container" --privileged
    # Chromium dies on Docker's 64 MB default /dev/shm; GitHub's image has GBs.
    --shm-size 2g
    # Runner output to journald, tagged per slot; journald rotates it.
    --log-driver "${CI_RUNNER_LOG_DRIVER:-journald}"
    # Passed by NAME so the value never appears in this host's process list.
    --env RUNNER_JITCONFIG)
  if [[ -n "${CI_RUNNER_DISK:-}" ]]; then
    args+=(--volume "${mnt}/docker:/var/lib/docker" --volume "${mnt}/work:/home/runner/work")
  else
    # The inner dockerd's storage must not be overlay-on-overlay, and must go
    # away with the job.
    args+=(--volume /var/lib/docker)
  fi
  [[ "${CI_RUNNER_LOG_DRIVER:-journald}" == journald ]] && args+=(--log-opt "tag=ci-runner-${slot}")
  # The store's folder goes in twice: pnpm 10 reads npm_config_store_dir alone,
  # pnpm 12 pnpm_config_store_dir alone (FUT-9348).
  # The host's warm pnpm store (warm-pnpm-store.sh), shared by the slots:
  # pnpm's store is content-addressed and safe for concurrent installs, so a
  # job links from local disk what setup-node's cache would otherwise download.
  if (( keep_store )); then
    args+=(--volume "${work}:/home/runner/work" --env npm_config_store_dir=/home/runner/work/.pnpm-store --env pnpm_config_store_dir=/home/runner/work/.pnpm-store)
  elif [[ -n "${CI_RUNNER_PNPM_STORE:-}" && -d "${CI_RUNNER_PNPM_STORE}" ]]; then
    args+=(--volume "${CI_RUNNER_PNPM_STORE}:/opt/pnpm-store" --env npm_config_store_dir=/opt/pnpm-store --env pnpm_config_store_dir=/opt/pnpm-store)
  fi
  local memory="${CI_RUNNER_MEMORY:-}" slots="${CI_RUNNER_SLOTS:-1}"
  if [[ "$memory" == auto ]]; then
    local mem_mb="${CI_RUNNER_MEM_MB:-$(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo)}"
    memory="$(( mem_mb * 9 / 10 / slots ))m"
  fi
  [[ -n "$memory" ]] && args+=(--memory "$memory" --memory-swap "$memory")
  [[ -n "${CI_RUNNER_CPUS:-}" ]] && args+=(--cpus "$CI_RUNNER_CPUS")
  local cores="${CI_RUNNER_NPROC:-$(nproc)}"
  local per=$(( cores / slots ))
  if [[ "${CI_RUNNER_PIN_CPUS:-1}" != 0 ]] && (( per >= 1 && slot <= slots )); then
    args+=(--cpuset-cpus "$(( (slot - 1) * per ))-$(( slot * per - 1 ))")
  fi
  github_pin
  args+=("$image")

  if ! RUNNER_JITCONFIG="$1" docker "${args[@]}" >/dev/null; then
    fail "the job container did not start"
    return 1
  fi
  # From here on a job may write to the store. Not before: a container that did
  # not start left the copy as it was, and the next start must not `du` it.
  rm -f "$unused"
  touch "${state_dir}/container-started" || true   # ci-runner-prewarm.service waits for it
  live=1; phase=idle; job=""; job_started=""; save_state
  log "registered ${runner_name}; waiting for a job"
  watch_job
  live=0
}

# ── one-shot modes (install.sh / uninstall.sh / idle-stop.sh / prepare-golden.sh) ──
# SEED_ONLY: make this slot's copy of the image's store while the image is
# built, in place of whatever an earlier image or job left, then exit. Exit 1
# when there is no copy to show for it: an image without one is slow in silence.
if [[ "${CI_RUNNER_SEED_ONLY:-}" == 1 ]]; then
  trap - EXIT
  rm -rf "$work" "$unused"
  (( keep_store )) || exit 0
  umask 022
  mkdir -p "$work"
  work_seed
  [[ -d "$work/.pnpm-store" ]] || { log "no store copy was made from ${seed}"; exit 1; }
  touch "$unused"
  exit 0
fi

# RELEASE_WAITING: delete this slot's runner if it is still waiting, so the slot
# can be stopped without killing a job. Exit 0 when nothing is left to lose
# (released, or no runner), 3 when the runner has a job — GitHub answers 422
# to deleting a runner it has just handed one, so this cannot race it.
if [[ "${CI_RUNNER_RELEASE_WAITING:-}" == 1 ]]; then
  trap - EXIT
  [[ "$(jq -r '.phase // ""' "$state" 2>/dev/null)" == running ]] && exit 3
  runner_name=$(jq -r '.runner // ""' "$state" 2>/dev/null || true)
  [[ -n "$runner_name" ]] || exit 0
  auth || { log "the credential was refused"; exit 1; }
  id=$(api "${api_base}/${CI_RUNNER_SCOPE}/actions/runners?per_page=100" \
    | jq -r --arg n "$runner_name" '.runners[] | select(.name == $n) | .id') || exit 1
  [[ -n "$id" ]] || exit 0
  api -X DELETE "${api_base}/${CI_RUNNER_SCOPE}/actions/runners/${id}" >/dev/null || exit 3
  log "released waiting runner ${runner_name}"
  exit 0
fi

# CHECK_ONLY: prove the credential can manage runners on the scope, then exit.
# DEREGISTER_ONLY: remove every runner this HOST registered (any slot, any
# status), then exit.
if [[ "${CI_RUNNER_CHECK_ONLY:-}" == 1 || "${CI_RUNNER_DEREGISTER_ONLY:-}" == 1 ]]; then
  trap - EXIT
  auth || { log "the credential was refused"; exit 1; }
  runners=$(api "${api_base}/${CI_RUNNER_SCOPE}/actions/runners?per_page=100") \
    || { log "the credential cannot list runners on ${CI_RUNNER_SCOPE}"; exit 1; }
  if [[ "${CI_RUNNER_DEREGISTER_ONLY:-}" == 1 ]]; then
    host="${CI_RUNNER_NAME:-$(hostname -s)}-"
    for id in $(jq -r --arg p "$host" '.runners[] | select(.name | startswith($p)) | .id' <<<"$runners"); do
      api -X DELETE "${api_base}/${CI_RUNNER_SCOPE}/actions/runners/${id}" >/dev/null && log "deregistered runner ${id}"
    done
  fi
  exit 0
fi

# ── the loop ─────────────────────────────────────────────────────────────────
# A slot above this host's count runs nothing: a medium pool's host runs one
# slot from an image built with two (deploy.sh HOST_SLOTS rewrites the count at
# boot). 66 is in the unit's RestartPreventExitStatus, so systemd leaves it.
if [[ -n "${CI_RUNNER_SLOTS:-}" ]] && (( slot > CI_RUNNER_SLOTS )); then
  trap - EXIT
  log "slot ${slot} is above this host's ${CI_RUNNER_SLOTS} slot(s): not started"
  exit 66
fi
cleanup
failures=0
while true; do
  phase=registering; runner_name="${prefix}-$(date +%s)"; job=""; job_started=""; save_state
  # With Wants=docker.service a stopped daemon no longer stops the slot, so a
  # registration is only attempted once docker answers: otherwise each pass
  # would spend the App's shared rate limit on a runner that cannot start.
  if ! timeout 15 docker info >/dev/null 2>&1; then
    phase=backoff; save_state
    fail "docker does not answer; not registering"
    sleep 15
    continue
  fi
  if auth && remove_stale && choose_labels && jit=$(jit_config); then
    failures=0
    run_one "$jit" || true
    unset jit
    cleanup
    if drain_requested; then
      log "drained; exiting so systemd starts the current scripts"
      phase=stopped; save_state
      exit 0
    fi
  else
    failures=$((failures + 1))
    fail "could not register a runner (attempt ${failures}/${max_failures})"
    # Bounded: a bad credential or a long outage ends the process, systemd
    # restarts it after RestartSec, and `ci-runner-status` shows the failure.
    if (( failures >= max_failures )) || [[ "${CI_RUNNER_ONCE:-}" == 1 ]]; then
      phase=failed; save_state; exit 1
    fi
    phase=backoff; save_state
    sleep $(( 5 * 2 ** failures > 300 ? 300 : 5 * 2 ** failures ))
    continue
  fi
  [[ "${CI_RUNNER_ONCE:-}" == 1 ]] && exit 0
done
