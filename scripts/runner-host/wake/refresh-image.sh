#!/usr/bin/env bash
# Rebuild the fleet's image from a ci commit, prove a fresh host from it
# works, and redeploy it with the settings the fleet runs today.
#
#   AWS_REGION=<home region> RUNNER_LABEL=<label> FUNCTION_NAME=<scaler> \
#     CI_REF=<sha> SUBNET_ID=subnet-… SECURITY_GROUP_ID=sg-… \
#     INSTANCE_PROFILE_ARN=arn:aws:iam::…:instance-profile/ci-runner-host \
#     ./refresh-image.sh
#
# Every one of them is required. A default would name one consumer's fleet, and
# a second consumer that forgot a variable would rebuild and redeploy that one.
#
# Why it exists: hosts live minutes and terminate, so nothing on them ever
# updates. Every host runs the GitHub runner, Node and OS packages the image
# was built with, and GitHub stops accepting a runner that falls too far
# behind its latest release. A consumer calls runner-image-refresh.yml weekly.
#
# Steps, each of which stops the run on failure, and every instance it starts
# is terminated on exit whatever happened:
#   1. a golden host from the image the fleet launches now, updated to CI_REF
#      and prepared by prepare-golden.sh, then imaged;
#   2. a FRESH host from the new image: the runner image, its runner binary,
#      Node in the tool cache and the slot units must all be there. A failure
#      here deploys nothing;
#   3. deploy.sh with AMI_ID and the fleet's live settings (live-settings.mjs:
#      budget, regions, idle minutes, settle seconds, pnpm store, and the
#      webhook secret, so a
#      refresh never rotates it), which copies the image to every region,
#      points the templates at it and prunes the old images;
#   4. with LIGHT_FUNCTION_NAME, MEDIUM_FUNCTION_NAME and/or CPU_FUNCTION_NAME,
#      the same image deployed again to each of those scalers' fleets (README
#      "A light pool", "A medium pool", "A cpu pool"), with ITS live settings, read in step 0 with the first
#      fleet's so a pool scaler that cannot be read stops the run before any
#      host starts. Unset, nothing.
#
# GOLDEN_BASE picks what the golden host starts from:
#   fleet  (default) the image the fleet launches now, updated in place;
#   ubuntu the latest Canonical Ubuntu 24.04 image, on a ROOT_GB root volume,
#          with the kit installed from scratch.
# Why `ubuntu` exists: an image built from the previous one inherits every
# block that image ever wrote. EBS takes no discard, so fstrim cannot give them
# back, and the snapshot only grows. On 2026-09-29 hosts used ~27 GB of a
# 116 GB root while the snapshot was 76 GB. Every region's copy, every
# snapshot and every host's volume pays for that. A clean base resets it, and
# ROOT_GB sizes the root (deploy.sh then launches the fleet at the new image's
# size). ROOT_GB is refused with `fleet`: a volume cannot be smaller than the
# snapshot it is made from.
#
# BUILD_ONLY=1 stops after step 2: the image is made and checked, its id is
# printed, and no template, scaler or setting is touched. For a change that
# must be proven on one pool before the others get it (FUT-8091).
#
# When the scaler reads GitHub as an App (its GITHUB_APP_ID), the image's hosts
# register as that App too, and the hosts' instance role must be allowed
# ssm:GetParameter on the App's key (README, "The hosts' credential").
#
# Neither host registers a runner. The smoke host's user data blanks the
# credential before any slot starts. The golden host needs the real one in
# its env file (the image carries it), so its slots and idle timer are held by
# a runtime drop-in under /run, which the image does not capture.
#
# Every instance is tagged ci-runner-refresh=$REFRESH_ID, so the workflow's
# always() step can terminate what a cancelled or timed-out run left behind:
# the runner SIGKILLs the step's process tree, and no EXIT trap runs then.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
region="${AWS_REGION:?set AWS_REGION to the home region of the fleet}"
label="${RUNNER_LABEL:?set RUNNER_LABEL to the runner label of the fleet}"
fn="${FUNCTION_NAME:?set FUNCTION_NAME to the scaler Lambda of the fleet}"
ref="${CI_REF:?set CI_REF to the ci commit the image should run}"
: "${SUBNET_ID:?}" "${SECURITY_GROUP_ID:?}" "${INSTANCE_PROFILE_ARN:?}"
template="ci-runner-fleet-${label}"
refresh_id="${REFRESH_ID:-manual-$(date -u +%Y%m%d%H%M%S)}"
types=(m7a.2xlarge m6a.2xlarge m7i.2xlarge m6i.2xlarge)
golden_base="${GOLDEN_BASE:-fleet}"
root_gb="${ROOT_GB:-}"
ci_source="${CI_SOURCE:-https://github.com/12-apps/ci.git}"
build_only="${BUILD_ONLY:-0}"
[[ "$build_only" == 0 || "$build_only" == 1 ]] || { echo "refresh: BUILD_ONLY must be 0 or 1, not ${build_only}" >&2; exit 1; }
case "$golden_base" in
  fleet) [[ -z "$root_gb" ]] || { echo "refresh: ROOT_GB needs GOLDEN_BASE=ubuntu; a volume cannot shrink below its snapshot" >&2; exit 1; } ;;
  ubuntu) [[ "$root_gb" =~ ^[1-9][0-9]*$ ]] || { echo "refresh: GOLDEN_BASE=ubuntu needs ROOT_GB, the root volume in GiB" >&2; exit 1; } ;;
  *) echo "refresh: GOLDEN_BASE must be fleet or ubuntu, not ${golden_base}" >&2; exit 1 ;;
esac

aws() { command aws --region "$region" --output text "$@"; }
log() { printf 'refresh: %s\n' "$*" >&2; }
work=$(mktemp -d)
started=()
cleanup() {
  local status=$?
  # A TERM arriving mid-cleanup (the runner sends one after its INT) must not
  # cut the terminate short.
  trap '' INT TERM
  if [[ ${#started[@]} -gt 0 ]]; then
    if aws ec2 terminate-instances --instance-ids "${started[@]}" >/dev/null; then
      log "terminated ${started[*]}"
    else
      # An on-demand m7a.2xlarge left running costs ~$10 a day: never quietly.
      log "COULD NOT TERMINATE ${started[*]}: terminate them by hand (tag ci-runner-refresh=${refresh_id})"
      status=1
    fi
  fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

cat > "$work/user-data.yaml" <<'UD'
#cloud-config
bootcmd:
  - [sh, -c, "[ ! -f /etc/ci-runner/env ] || sed -i 's|^CI_RUNNER_TOKEN_PARAMETER=.*|CI_RUNNER_TOKEN_PARAMETER=|' /etc/ci-runner/env"]
  - [sh, -c, "[ ! -f /etc/ci-runner/env ] || sed -i -e 's|^CI_RUNNER_APP_ID=.*|CI_RUNNER_APP_ID=|' -e 's|^CI_RUNNER_APP_KEY_PARAMETER=.*|CI_RUNNER_APP_KEY_PARAMETER=|' /etc/ci-runner/env"]
UD

# launch <ami> <name> [gb] → sets $launched, on-demand, the fleet's disk
# shape; the root is the image's own size unless gb is given.
# Never call it as $(launch …): a subshell's `started+=` does not reach the
# EXIT trap, and the host outlives the run (it did, on the first real one).
launch() {
  local ami=$1 name=$2 gb=${3:-} dev t id
  dev=$(aws ec2 describe-images --image-ids "$ami" --query 'Images[0].RootDeviceName')
  [[ -n "$gb" ]] || gb=$(aws ec2 describe-images --image-ids "$ami" --query 'Images[0].BlockDeviceMappings[0].Ebs.VolumeSize')
  for t in "${types[@]}"; do
    if id=$(aws ec2 run-instances --image-id "$ami" --instance-type "$t" --subnet-id "$SUBNET_ID" \
        --security-group-ids "$SECURITY_GROUP_ID" --iam-instance-profile "Arn=${INSTANCE_PROFILE_ARN}" \
        --metadata-options HttpTokens=required,HttpEndpoint=enabled \
        --block-device-mappings "DeviceName=${dev},Ebs={VolumeSize=${gb},VolumeType=gp3,Iops=6000,Throughput=500,Encrypted=true,DeleteOnTermination=true}" \
        --instance-initiated-shutdown-behavior terminate --user-data "file://$work/user-data.yaml" \
        --tag-specifications "ResourceType=instance,Tags=[{Key=Project,Value=ci-runner},{Key=Name,Value=${name}},{Key=ci-runner-fleet,Value=golden},{Key=ci-runner-refresh,Value=${refresh_id}}]" \
          'ResourceType=volume,Tags=[{Key=Project,Value=ci-runner}]' \
        --query 'Instances[0].InstanceId' 2>"$work/launch.err"); then
      started+=("$id")
      launched=$id
      log "launched ${name} ${id} (${t})"
      return 0
    fi
  done
  cat "$work/launch.err" >&2
  return 1
}

wait_ssm() {
  local id=$1 state
  for _ in $(seq 1 90); do
    state=$(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=${id}" \
      --query 'InstanceInformationList[0].PingStatus' 2>/dev/null || true)
    [[ "$state" == Online ]] && return 0
    sleep 10
  done
  log "${id} never came online in SSM"
  return 1
}

# ssm <instance> <script file> <timeout s> → prints the output, fails with it
ssm() {
  local id=$1 file=$2 timeout=$3 cmd status
  cmd=$(aws ssm send-command --instance-ids "$id" --document-name AWS-RunShellScript --timeout-seconds "$timeout" \
    --parameters "commands=[\"echo $(base64 -w0 "$file") | base64 -d > /root/refresh-step.sh && bash /root/refresh-step.sh 2>&1\"]" \
    --query Command.CommandId)
  for _ in $(seq 1 $((timeout / 10 + 30))); do
    sleep 10
    status=$(aws ssm get-command-invocation --command-id "$cmd" --instance-id "$id" --query Status 2>/dev/null || true)
    case "$status" in Success | Failed | TimedOut | Cancelled) break ;; esac
  done
  aws ssm get-command-invocation --command-id "$cmd" --instance-id "$id" --query StandardOutputContent | grep -v 'npm notice' >&2 || true
  [[ "$status" == Success ]]
}

# ssm_one <instance> <one line of shell> → ssm with a script of that line
ssm_one() {
  printf '%s\n' "$2" > "$work/ssm-one.sh"
  ssm "$1" "$work/ssm-one.sh" 120
}

wait_image() {
  local ami=$1 state
  for _ in $(seq 1 270); do
    state=$(aws ec2 describe-images --image-ids "$ami" --query 'Images[0].State')
    [[ "$state" == available ]] && return 0
    [[ "$state" == failed ]] && { log "image ${ami} failed"; return 1; }
    sleep 20
  done
  log "image ${ami} still ${state} after 90 minutes"
  return 1
}

# ── 0. the live settings, before anything is spent ──────────────────────────
aws lambda get-function-configuration --function-name "$fn" \
  --query 'Environment.Variables' --output json > "$work/lambda-env.json"
aws ec2 describe-launch-template-versions --launch-template-name "$template" --versions '$Default' \
  --query 'LaunchTemplateVersions[0].LaunchTemplateData' --output json > "$work/template.json"
pool=$(aws ec2 describe-instances --filters "Name=tag:ci-runner-pool,Values=${label}" \
  "Name=instance-state-name,Values=pending,running,stopping,stopped" --no-paginate --query 'length(Reservations[].Instances[])')
# Captured first: `eval "$(cmd)"` succeeds when cmd fails, and the first real
# run went on with no settings at all until an unbound variable stopped it.
settings=$(node "$here/live-settings.mjs" "$work/lambda-env.json" "$work/template.json" "$pool" "$work/wake-secret")
eval "$settings"
# The scaler names the fleet it serves. A function and a label from two
# different fleets would image one and redeploy the other.
if [[ "$RUNNER_LABEL" != "$label" ]]; then
  log "${fn} scales the ${RUNNER_LABEL} fleet, not ${label}: nothing launched"
  exit 1
fi
log "live settings: regions ${REGIONS}, budget ${DAILY_BUDGET}, idle ${IDLE_MINUTES:-default}, pnpm store ${PNPM_STORE}, pool ${POOL_SIZE}"
# SETTLE_OVERRIDE replaces the scaler's live SETTLE_SECONDS (the wait before a
# launch, scale.mjs). A refresh otherwise carries the live value over, so this
# is the one reviewed way to change it: the next deploys keep what this one set.
# Refused before anything is launched unless it is a whole number of seconds
# from 0 to 90: the scaler sleeps the settle INSIDE its invocation (scale.mjs)
# and deploy.sh gives it a 120 s timeout, so a settle near that never launches
# anything and, holding the settle claim, stops every other evaluation too.
if [[ -n "${SETTLE_OVERRIDE:-}" ]]; then
  [[ "$SETTLE_OVERRIDE" =~ ^[0-9]{1,3}$ ]] && (( 10#$SETTLE_OVERRIDE <= 90 )) \
    || { log "SETTLE_OVERRIDE must be a whole number of seconds from 0 to 90 (the scaler's timeout is 120 s), got '${SETTLE_OVERRIDE}': nothing launched"; exit 64; }
  settle=$(( 10#$SETTLE_OVERRIDE ))
  if [[ "$settle" == "${SETTLE_SECONDS:-}" ]]; then
    log "settle: ${settle} (SETTLE_OVERRIDE, unchanged)"
  else
    log "settle: ${SETTLE_SECONDS:-default} -> ${settle} (SETTLE_OVERRIDE)"
  fi
  export SETTLE_SECONDS="$settle"
fi
# The value carried over must pass deploy.sh's own bound too, checked here so a
# bad live value stops the run before ~50 minutes of golden and smoke hosts.
if [[ -n "${SETTLE_SECONDS:-}" ]] && ! { [[ "$SETTLE_SECONDS" =~ ^[0-9]{1,3}$ ]] && (( 10#$SETTLE_SECONDS <= 90 )); }; then
  log "the live SETTLE_SECONDS '${SETTLE_SECONDS}' is outside 0 to 90; pass settle_seconds to replace it: nothing launched"
  exit 64
fi

# A light pool, a medium pool and a cpu pool: further scalers that launch this fleet's
# image under labels of their own (README, "A light pool", "A medium pool",
# "A cpu pool").
# Their settings are read now, so a pool scaler that is missing, unreadable or
# names this very fleet (or another pool's) stops the run before any host is
# paid for; each is deployed last, with the image step 3 shipped.
pools=()
[[ -z "${LIGHT_FUNCTION_NAME:-}" ]] || pools+=("light:${LIGHT_FUNCTION_NAME}")
[[ -z "${MEDIUM_FUNCTION_NAME:-}" ]] || pools+=("medium:${MEDIUM_FUNCTION_NAME}")
[[ -z "${CPU_FUNCTION_NAME:-}" ]] || pools+=("cpu:${CPU_FUNCTION_NAME}")
declare -A pool_settings=()
seen_fns=" ${fn} " seen_labels=" ${label} "
for pool in "${pools[@]}"; do
  kind="${pool%%:*}" pool_fn="${pool#*:}"
  var="${kind^^}_FUNCTION_NAME"
  [[ "$pool_fn" != "$fn" ]] || { log "${var} is ${fn} itself: nothing launched"; exit 64; }
  [[ "$seen_fns" != *" ${pool_fn} "* ]] || { log "${var} is ${pool_fn}, which this run already deploys: nothing launched"; exit 64; }
  aws lambda get-function-configuration --function-name "$pool_fn" \
    --query 'Environment.Variables' --output json > "$work/${kind}-env.json"
  pool_label=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).RUNNER_LABEL ?? "")' "$work/${kind}-env.json")
  [[ -n "$pool_label" && "$seen_labels" != *" ${pool_label} "* ]] \
    || { log "${pool_fn} scales '${pool_label}', not a fleet of its own beside ${label} and any other pool: nothing launched"; exit 64; }
  aws ec2 describe-launch-template-versions --launch-template-name "ci-runner-fleet-${pool_label}" --versions '$Default' \
    --query 'LaunchTemplateVersions[0].LaunchTemplateData' --output json > "$work/${kind}-template.json"
  pool_hosts=$(aws ec2 describe-instances --filters "Name=tag:ci-runner-pool,Values=${pool_label}" \
    "Name=instance-state-name,Values=pending,running,stopping,stopped" --no-paginate --query 'length(Reservations[].Instances[])')
  pool_settings[$kind]=$(node "$here/live-settings.mjs" "$work/${kind}-env.json" "$work/${kind}-template.json" "$pool_hosts" "$work/${kind}-secret")
  pool_settle=$(unset SETTLE_SECONDS; eval "${pool_settings[$kind]}"; printf '%s' "${SETTLE_SECONDS:-}")
  # A pool deployed without HOST_LABELS registers its hosts under the image's
  # own (main) label: redeploying it would keep feeding the main queue.
  pool_labels=$(unset HOST_LABELS; eval "${pool_settings[$kind]}"; printf '%s' "${HOST_LABELS:-}")
  if [[ ",${pool_labels}," != *",${pool_label},"* ]]; then
    log "${pool_fn}'s hosts register as '${pool_labels:-the image labels, no HOST_LABELS}', not ${pool_label}; redeploy it with HOST_LABELS=${pool_label}: nothing launched"
    exit 64
  fi
  if [[ -n "$pool_settle" ]] && ! { [[ "$pool_settle" =~ ^[0-9]{1,3}$ ]] && (( 10#$pool_settle <= 90 )); }; then
    log "${pool_fn}'s live SETTLE_SECONDS '${pool_settle}' is outside 0 to 90: nothing launched"
    exit 64
  fi
  seen_fns+="${pool_fn} " seen_labels+="${pool_label} "
  log "${kind} pool: ${pool_fn} scales ${pool_label}; it gets the new image after ${fn}"
done

# ── 1. golden ────────────────────────────────────────────────────────────────
if [[ "$golden_base" == ubuntu ]]; then
  # Canonical's account; the newest noble gp3 server image. DescribeImages
  # needs nothing the role does not already have for the fleet's own images.
  base=$(aws ec2 describe-images --owners 099720109477 \
    --filters 'Name=name,Values=ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*' 'Name=state,Values=available' \
    --query 'sort_by(Images, &CreationDate)[-1].ImageId')
  [[ "$base" == ami-* ]] || { log "no Ubuntu 24.04 image found in ${region}: nothing launched"; exit 1; }
  log "base image ${base} (clean Ubuntu 24.04, ${root_gb} GiB root), ci ${ref}"
  launch "$base" ci-runner-golden "$root_gb"
else
  base=$(jq -r .ImageId "$work/template.json")
  log "base image ${base} (what ${template} launches now), ci ${ref}"
  launch "$base" ci-runner-golden
fi
golden=$launched
# A clean Ubuntu has no kit, no /etc/ci-runner/env for install.sh to take the
# scope and label from, and no aws CLI for the boot-time token read
# (fetch-credential.sh). The fleet's own image has all three, and keeps what
# its env file says.
clean_kit=""
if [[ "$golden_base" == ubuntu ]]; then
  clean_kit="command -v git >/dev/null || { apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -yq git; }
[[ -d /opt/src/ci/.git ]] || git clone -q '${ci_source}' /opt/src/ci
command -v aws >/dev/null || snap install aws-cli --classic
export CI_RUNNER_SCOPE='repos/${REPOSITORY}' CI_RUNNER_LABELS='${RUNNER_LABEL}'"
fi
wait_ssm "$golden"
# The image's pnpm store (FUT-6459): with PNPM_STORE_LOCKFILE, the packages the
# consumer's lockfile pins (all but @12-apps/state-api, the one restricted
# package, which needs a token the image must not hold) are listed here, shipped compressed to the golden
# host and added to the store by prepare-golden.sh. Each runner slot
# hardlinks it into its own store (supervisor.sh), so a job downloads only
# what changed since the image was made.
store_cmd=""
if [[ -n "${PNPM_STORE_LOCKFILE:-}" ]]; then
  [[ -f "$PNPM_STORE_LOCKFILE" ]] || { log "PNPM_STORE_LOCKFILE ${PNPM_STORE_LOCKFILE} does not exist"; exit 1; }
  node "$here/../pnpm-store-packages.mjs" "$PNPM_STORE_LOCKFILE" --skip-scope @12-apps/state-api > "$work/pnpm-packages.txt"
  gzip -9c "$work/pnpm-packages.txt" | base64 -w0 > "$work/pnpm-packages.b64"
  log "pnpm store: $(wc -l < "$work/pnpm-packages.txt") packages from ${PNPM_STORE_LOCKFILE}, $(wc -c < "$work/pnpm-packages.b64") bytes to ship"
  # SendCommand caps one parameter's size, so the list goes over in pieces
  # small enough for any of them (~20 KB for future-pay: 9 commands).
  ssm_one "$golden" 'rm -f /root/pnpm-packages.b64'
  # `|| [[ -n ]]`: fold ends the last piece without a newline, and a bare
  # `read` drops it (2026-12-10: the list arrived cut, gunzip failed).
  while read -r piece || [[ -n "$piece" ]]; do
    ssm_one "$golden" "printf %s '${piece}' >> /root/pnpm-packages.b64"
  done < <(fold -w 2500 "$work/pnpm-packages.b64")
  sum=$(sha256sum "$work/pnpm-packages.b64" | cut -d' ' -f1)
  store_cmd="echo '${sum}  /root/pnpm-packages.b64' | sha256sum -c --quiet || { echo 'pnpm package list arrived damaged'; exit 1; }
base64 -d /root/pnpm-packages.b64 | gunzip > /root/pnpm-packages.txt
export PNPM_STORE_PACKAGES=/root/pnpm-packages.txt"
fi
# What the image's hosts register with: the App the scaler reads GitHub as,
# else the personal token (prepare-golden.sh).
if [[ -n "${APP_ID:-}" ]]; then
  credential="CI_RUNNER_APP_ID='${APP_ID}' CI_RUNNER_APP_KEY_PARAMETER='${APP_KEY_PARAMETER:-/ci-runner/github-app-private-key}'"
  log "the image's hosts register as GitHub App ${APP_ID}"
else
  credential="CI_RUNNER_TOKEN_PARAMETER='${TOKEN_PARAMETER:-/ci-runner/github-app-key}'"
  log "the image's hosts register with the personal token in ${TOKEN_PARAMETER:-/ci-runner/github-app-key}"
fi
cat > "$work/golden.sh" <<EOF
set -e
# install.sh starts the slots with the real token parameter and restarts the
# idle timer; held here, no slot registers a runner and the host does not power
# itself off mid-build. /run is not in the image.
for unit in ci-runner@.service ci-runner-idle.service; do
  mkdir -p "/run/systemd/system/\$unit.d"
  printf '[Unit]\nConditionPathExists=/nonexistent/refresh-image\n' > "/run/systemd/system/\$unit.d/refresh-hold.conf"
done
systemctl daemon-reload
systemctl stop ci-runner-idle.timer ci-runner-idle.service 2>/dev/null || true
for s in 1 2 3; do systemctl stop "ci-runner@\$s" 2>/dev/null || true; done
${clean_kit}
cd /opt/src/ci
git fetch -q origin "${ref}"
git checkout -q --detach FETCH_HEAD
git log --oneline -1
${store_cmd}
${credential} ./scripts/runner-host/wake/prepare-golden.sh '${SLOTS_PER_HOST:-2}' > /root/golden.log 2>&1 || { tail -40 /root/golden.log; exit 1; }
grep -E 'ready to image' /root/golden.log
systemctl stop ci-runner-idle.timer ci-runner-idle.service 2>/dev/null || true
for s in 1 2 3; do systemctl stop "ci-runner@\$s" 2>/dev/null || true; done
EOF
ssm "$golden" "$work/golden.sh" 3600
name="ci-runner-${label}-$(date -u +%Y%m%d-%H%M)"
ami=$(aws ec2 create-image --instance-id "$golden" --name "$name" \
  --tag-specifications "ResourceType=image,Tags=[{Key=Project,Value=ci-runner}]" "ResourceType=snapshot,Tags=[{Key=Project,Value=ci-runner}]" \
  --query ImageId)
log "imaging ${golden} as ${name}: ${ami}"
wait_image "$ami"

# ── 2. a fresh host from it ─────────────────────────────────────────────────
launch "$ami" ci-runner-smoke
fresh=$launched
wait_ssm "$fresh"
cat > "$work/smoke.sh" <<'EOF'
set -e
systemctl stop ci-runner-idle.timer 2>/dev/null || true
systemctl is-enabled ci-runner@1.service ci-runner-credential.service ci-runner-idle.timer
docker image inspect ci-runner:latest --format 'runner image {{.Id}}'
docker run --rm --entrypoint bash ci-runner:latest -c '
  set -e
  # Assigned first: set -e ignores a failed $(…) inside an echo.
  v=$(/home/runner/actions-runner/bin/Runner.Listener --version)
  echo "runner $v"
  echo "node $(ls /opt/hostedtoolcache/node | paste -sd " ")"
  # One line each: set -e ignores a failure inside an && list.
  ls /opt/hostedtoolcache/node | grep -q "^24\."
  ls /opt/hostedtoolcache/node | grep -q "^26\."'
echo SMOKE-OK
EOF
ssm "$fresh" "$work/smoke.sh" 900 || { log "the fresh host failed its checks — nothing deployed; ${ami} stays for inspection"; exit 1; }

if [[ "$build_only" == 1 ]]; then
  log "BUILD_ONLY: ${ami} (${name}) passed its checks in ${region}; no template and no scaler was touched"
  exit 0
fi

# ── 3. deploy with the live settings ────────────────────────────────────────
log "deploying ${ami} with the live settings: regions ${REGIONS}, budget ${DAILY_BUDGET}, idle ${IDLE_MINUTES:-default}, pnpm store ${PNPM_STORE}, spot ${SPOT_STRATEGY:-default}${TYPE_PRIORITY:+ (first: ${TYPE_PRIORITY})}, settle ${SETTLE_SECONDS:-default}"
AMI_ID="$ami" WAKE_SECRET_FILE="$work/wake-secret" AWS_REGION="$region" bash "$here/deploy.sh"

# ── 4. the light and medium pools, on the same image ──────────────────────
for pool in "${pools[@]}"; do
  kind="${pool%%:*}" pool_fn="${pool#*:}"
  log "deploying ${ami} to the ${kind} pool ${pool_fn} with its own live settings"
  (
    # Nothing of the first fleet's may leak in: every setting the pool's scaler
    # does not state falls back to deploy.sh's default, as a hand deploy would.
    while read -r name; do unset "$name"; done < <(printf '%s\n' "$settings" | sed -n 's/^export \([A-Z_]*\)=.*/\1/p')
    unset SETTLE_SECONDS HOST_LABELS HOST_SLOTS HOST_SHARE_LABELS HOST_SHARE_SLOTS HOST_SHARE_CHECK WEBHOOK_SECRET_PARAMETER
    eval "${pool_settings[$kind]}"
    # The pool's webhook is the one its owner made by hand: never touched here.
    AMI_ID="$ami" WAKE_SECRET_FILE="$work/${kind}-secret" AWS_REGION="$region" FUNCTION_NAME="$pool_fn" CREATE_WEBHOOK=0 \
      bash "$here/deploy.sh"
  )
done
