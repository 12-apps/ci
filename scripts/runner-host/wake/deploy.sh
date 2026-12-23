#!/usr/bin/env bash
# Stand up the runner fleet: an AMI, a launch template for throwaway spot
# hosts in each region, and the Lambda that sizes the fleet to the queue
# (scale.mjs) and picks the region to launch in (index.mjs).
#
#   AWS_PROFILE=ci-runner-admin AWS_REGION=us-east-1 REPOSITORY=owner/repo \
#     RUNNER_LABEL=repo-ci FUNCTION_NAME=ci-runner-scale \
#     GOLDEN_INSTANCE_ID=i-0123... ./deploy.sh
#
# GOLDEN_INSTANCE_ID is a host prepared by prepare-golden.sh: the kit
# installed with CI_RUNNER_TOKEN_PARAMETER (no secret on disk), idle-stop on.
# It is imaged (with a reboot) and can be terminated afterwards. Pass AMI_ID
# instead to reuse an image. Needs IAM, Lambda and EC2 image/template rights,
# once; idempotent, re-run it to ship a new AMI or a new function version.
#
# Required: AWS_REGION (the home region: the scaler, the SSM token, the first
# template), REPOSITORY (owner/repo whose jobs the fleet runs), RUNNER_LABEL
# (the jobs' runs-on label; the templates are ci-runner-fleet-<label>) and
# FUNCTION_NAME (the scaler Lambda, and its role's name). None has a default:
# each names one fleet, and a default would let a second consumer that forgot
# one redeploy the first consumer's fleet.
#
# Env: INSTANCE_TYPES (current 8-vCPU x86 types, 32 GB m and 64 GB r:
# more spot pools, fewer reclaims; m5a is left out, its first-generation EPYC is
# slower per core than the runner the lanes are tuned for, and m7i-flex, the
# shallowest pool: nine of eighteen reclaims on 2026-09-24),
# SLOTS_PER_HOST (2: a 4-core, 14 GB slot, like the 4-vCPU runner the lanes are
# tuned for), MAX_HOSTS (30; 30 × 8 vCPU must fit the account's spot vCPU
# quota, L-34B43A08), POOL_SIZE (0; stopped hosts kept warm, see README), TOKEN_PARAMETER
# (/ci-runner/github-app-key),
# WAKE_SECRET_FILE (~/.ci-runner-wake-secret, created 0600, never printed),
# ROOT_IOPS (3000) and ROOT_THROUGHPUT (250 MB/s) for the hosts' gp3 root volume.
# 6000/500 cost $30 a volume-month over gp3's free 3000/125; measured 2026-09-28
# against 2026-09-29 (usage-report), 3000/250 made jobs 14% slower at the p50,
# capped at ~250 MB/s, for about $4 a day less: the owner kept 3000/250,
# REGIONS (us-east-2,eu-north-1,AWS_REGION): where hosts may run, cheapest
# first. The AMI is copied (by name) into each and gets a launch template of
# the same name there; a region that cannot be set up is left out with a
# warning. The hosts of every region read the token from AWS_REGION's SSM.
# DAILY_BUDGET (10 USD; 0 turns it off): once the fleet has spent it in a local
# day (BUDGET_UTC_OFFSET, -3), it shrinks to DEGRADED_MAX_HOSTS (2) spot hosts
# until local midnight, and fires the hook in ALERT_PARAMETER
# (/ci-runner/budget-alert, a JSON SecureString {"url", "headers"}) once.
# SPOT_STRATEGY (capacity-optimized): the EC2 Fleet spot allocation strategy.
# TYPE_PRIORITY (unset): with SPOT_STRATEGY=capacity-optimized-prioritized only,
# the INSTANCE_TYPES a spot launch prefers, most preferred first; every other
# type follows in INSTANCE_TYPES order, so no pool leaves the request (FUT-4427:
# the Intel pools were reclaimed 25-41 times per 100 host-hours, the AMD ones
# 3-8). A type not in INSTANCE_TYPES stops the deploy. Unset, the scaler's
# environment holds no TYPE_PRIORITY and every request is what it was.
# IDLE_MINUTES (2): a host powers itself off after this long without a job.
# SETTLE_SECONDS (30): a job queued with no free slot waits this long for one
# before the scaler launches a host for it (scale.mjs, settling). Most fleet
# jobs last under a minute, so most such jobs get a slot without a launch.
# ALLOW_STALE (0): deploy.sh refuses to run from a checkout behind origin/main,
# since every setting it does not read from the live fleet comes from this
# checkout's defaults. On 2026-09-30 a deploy from an older checkout put the
# fleet back on 6000/500 disks and 4xlarge hosts for a day. 1 skips the check.
# PNPM_STORE (off): `on` mounts the image's warm pnpm store into every job.
# HOST_LABELS (unset: the labels the image was built with): the runner labels
# this fleet's hosts register with, written over the image's CI_RUNNER_LABELS
# at boot. It must include RUNNER_LABEL. A second fleet from the SAME image (a
# light pool, README "A light pool") sets it to its own label; unset, the user
# data is what it was before this setting existed.
# HOST_SLOTS (unset: the slot count the image was built with): the runner slots
# each host runs, written over the image's CI_RUNNER_SLOTS at boot, so the
# memory cap and the pinned cores follow it; a slot unit above it exits at
# start (supervisor.sh). It must equal SLOTS_PER_HOST, the scaler's count. A
# medium pool (README "A medium pool") sets it when its slots per host differ
# from the image's; unset, the user data is what it was before this setting.
# HOST_SHARE_LABELS (unset: off), HOST_SHARE_SLOTS (unset: supervisor.sh's
# default, slot 1) and HOST_SHARE_CHECK (unset: 1, the queue is read; 0, not
# checked; idle, only while the share labels' pools have no idle runner): an
# idle slot of this fleet's hosts also takes the jobs of these labels
# (FUT-6459, README "An idle main slot takes light and medium jobs"). Each one
# set writes its CI_RUNNER_SHARE_* line into /etc/ci-runner/env at boot; unset,
# the user data is what it was before these settings. Only the main pool sets
# them. With HOST_SHARE_CHECK=idle the deploy also gives the hosts' role
# ssm:GetParameters on /ci-runner/<share label>/idle (an inline policy,
# share-idle; a failure warns and the deploy goes on, the hosts then do not share).
# PUBLISH_IDLE (0): 1 makes the scaler write its pool's idle runners to
# /ci-runner/<RUNNER_LABEL>/idle (idle.mjs), what a main host with
# HOST_SHARE_CHECK=idle reads; its role gets ssm:PutParameter on that one
# parameter. The light and medium pools set it.
# WEBHOOK_SECRET_PARAMETER (unset): an SSM SecureString in AWS_REGION that holds
# the webhook's secret, created by hand with the webhook itself. The scaler
# reads it at run time and the function's configuration never holds it; the
# deploy reads it once, into a 0600 file it deletes, to sign its own ping.
# Unset, the secret is WAKE_SECRET_FILE's, in the function's environment, as before.
# APP_ID (unset): a GitHub App installed on REPOSITORY. Set, the scaler reads
# GitHub with that App's installation token, minted from the private key in
# APP_KEY_PARAMETER (/ci-runner/github-app-private-key, a SecureString in
# AWS_REGION) and renewed before its hour is up (app-token.mjs), instead of the
# personal token in TOKEN_PARAMETER: its own allowance, not a person's. The App
# needs Actions: Read and write and Administration: Read (the runners).
# TOKEN_PARAMETER still creates the webhook. The hosts' credential is the
# image's, not this script's (refresh-image.sh: the same App, when set). Unset,
# the scaler's environment holds neither and reads the personal token as before.
# PRUNE_IMAGES (1): after a deploy, delete each region's older fleet images and
# their snapshots, keeping the image in use, the one before it and any a live
# host runs on (prune-images.mjs). Needs ec2:DeregisterImage and
# ec2:DeleteSnapshot; without them it warns and the deploy still succeeds.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
if [[ "${ALLOW_STALE:-0}" != 1 ]]; then
  git -C "$here" fetch -q origin main 2>/dev/null || { echo "deploy: cannot fetch origin/main to check this checkout is current (ALLOW_STALE=1 skips)" >&2; exit 1; }
  git -C "$here" merge-base --is-ancestor origin/main HEAD || {
    echo "deploy: this checkout is behind origin/main; its defaults are not the fleet's. Update it (or ALLOW_STALE=1)." >&2
    exit 1
  }
fi
region="${AWS_REGION:?set AWS_REGION to the home region of the fleet}"
repo="${REPOSITORY:?set REPOSITORY to the owner/repo whose jobs the fleet runs}"
label="${RUNNER_LABEL:?set RUNNER_LABEL to the runs-on label of its jobs}"
fn="${FUNCTION_NAME:?set FUNCTION_NAME to the scaler Lambda of the fleet}"
types="${INSTANCE_TYPES:-m7a.2xlarge,m6a.2xlarge,m7i.2xlarge,m6i.2xlarge,r7a.2xlarge,r6a.2xlarge,r7i.2xlarge,r6i.2xlarge}"
slots="${SLOTS_PER_HOST:-2}"
max_hosts="${MAX_HOSTS:-30}"
pool_size="${POOL_SIZE:-0}"
daily_budget="${DAILY_BUDGET:-10}"
degraded_max_hosts="${DEGRADED_MAX_HOSTS:-2}"
budget_utc_offset="${BUDGET_UTC_OFFSET:--3}"
alert_param="${ALERT_PARAMETER:-/ci-runner/budget-alert}"
spot_strategy="${SPOT_STRATEGY:-capacity-optimized}"
type_priority="${TYPE_PRIORITY:-}"
if [[ -n "$type_priority" ]]; then
  [[ "$type_priority" =~ ^[a-z0-9-]+\.[a-z0-9]+(,[a-z0-9-]+\.[a-z0-9]+)*$ ]] || { echo "deploy: TYPE_PRIORITY must be comma-separated instance types, got '${type_priority}'" >&2; exit 1; }
  for t in ${type_priority//,/ }; do
    [[ ",${types}," == *",${t},"* ]] || { echo "deploy: TYPE_PRIORITY names ${t}, which is not in INSTANCE_TYPES (${types})" >&2; exit 1; }
  done
  [[ "$spot_strategy" == capacity-optimized-prioritized ]] || echo "deploy: TYPE_PRIORITY is ignored unless SPOT_STRATEGY=capacity-optimized-prioritized (it is ${spot_strategy})" >&2
fi
idle_minutes="${IDLE_MINUTES:-2}"
settle_seconds="${SETTLE_SECONDS:-30}"
# The scaler sleeps the settle inside an invocation with a 120 s timeout (below):
# a settle near that never launches, so a value over 90 stops the deploy.
[[ "$settle_seconds" =~ ^[0-9]{1,3}$ ]] && (( 10#$settle_seconds <= 90 )) || { echo "deploy: SETTLE_SECONDS must be a whole number from 0 to 90, got '${settle_seconds}'" >&2; exit 1; }
host_slots="${HOST_SLOTS:-}"
if [[ -n "$host_slots" ]]; then
  [[ "$host_slots" =~ ^[1-9][0-9]?$ ]] || { echo "deploy: HOST_SLOTS must be a slot count from 1 to 99, got '${host_slots}'" >&2; exit 1; }
  [[ "$host_slots" == "$slots" ]] || { echo "deploy: HOST_SLOTS '${host_slots}' must equal SLOTS_PER_HOST '${slots}', or the scaler would launch for slots the hosts do not run" >&2; exit 1; }
fi
host_labels="${HOST_LABELS:-}"
if [[ -n "$host_labels" ]]; then
  [[ "$host_labels" =~ ^[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+)*$ ]] || { echo "deploy: HOST_LABELS must be comma-separated runner labels, got '${host_labels}'" >&2; exit 1; }
  [[ ",${host_labels}," == *",${label},"* ]] || { echo "deploy: HOST_LABELS '${host_labels}' must include RUNNER_LABEL '${label}', or no host would take this fleet's jobs" >&2; exit 1; }
fi
host_share_labels="${HOST_SHARE_LABELS:-}" host_share_slots="${HOST_SHARE_SLOTS:-}" host_share_check="${HOST_SHARE_CHECK:-}"
if [[ -n "$host_share_labels" ]]; then
  [[ "$host_share_labels" =~ ^[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+)*$ ]] || { echo "deploy: HOST_SHARE_LABELS must be comma-separated runner labels, got '${host_share_labels}'" >&2; exit 1; }
  [[ ",${host_share_labels}," != *",${label},"* ]] || { echo "deploy: HOST_SHARE_LABELS '${host_share_labels}' must not include RUNNER_LABEL '${label}': the hosts register with it already" >&2; exit 1; }
elif [[ -n "$host_share_slots$host_share_check" ]]; then
  echo "deploy: HOST_SHARE_SLOTS and HOST_SHARE_CHECK need HOST_SHARE_LABELS, the labels to share" >&2; exit 1
fi
[[ -z "$host_share_slots" || "$host_share_slots" =~ ^(all|[1-9][0-9]?(,[1-9][0-9]?)*)$ ]] || { echo "deploy: HOST_SHARE_SLOTS must be all or comma-separated slot numbers, got '${host_share_slots}'" >&2; exit 1; }
[[ -z "$host_share_check" || "$host_share_check" =~ ^(0|1|idle)$ ]] || { echo "deploy: HOST_SHARE_CHECK must be 0, 1 or idle, got '${host_share_check}'" >&2; exit 1; }
publish_idle="${PUBLISH_IDLE:-0}"
[[ "$publish_idle" =~ ^[01]$ ]] || { echo "deploy: PUBLISH_IDLE must be 0 or 1, got '${publish_idle}'" >&2; exit 1; }
idle_param=""
(( publish_idle )) && idle_param="/ci-runner/${label}/idle"
secret_param="${WEBHOOK_SECRET_PARAMETER:-}"
app_id="${APP_ID:-}"
app_key_param=""
if [[ -n "$app_id" ]]; then
  [[ "$app_id" =~ ^[0-9]+$ ]] || { echo "deploy: APP_ID must be the GitHub App's numeric id, got '${app_id}'" >&2; exit 1; }
  app_key_param="${APP_KEY_PARAMETER:-/ci-runner/github-app-private-key}"
  [[ "$app_key_param" =~ ^/[A-Za-z0-9_./-]+$ ]] || { echo "deploy: APP_KEY_PARAMETER must be an SSM parameter name starting with /, got '${app_key_param}'" >&2; exit 1; }
fi
[[ -z "$secret_param" || "$secret_param" =~ ^/[A-Za-z0-9_./-]+$ ]] || { echo "deploy: WEBHOOK_SECRET_PARAMETER must be an SSM parameter name starting with /, got '${secret_param}'" >&2; exit 1; }
pnpm_store="${PNPM_STORE:-off}"
[[ "$pnpm_store" == on || "$pnpm_store" == off ]] || { echo "deploy: PNPM_STORE must be on or off" >&2; exit 1; }
# Boot-time settings, applied to the image's /etc/ci-runner/env by cloud-init's
# bootcmd, which runs before network-online.target and so before any runner
# slot reads the file. No new image is needed to change them:
#  - the idle time: every minute a host stays up past its last job is billed,
#    and at 5 minutes that tail was about a quarter of a host's life;
#  - the runner's name, prefixed with the host's zone (eu-north-1a-ip-…): the
#    subnets of the fleet's regions overlap (172.31.0.0/20 is a zone in all
#    three), so a job's region cannot be told from its runner's IP;
#  - the warm pnpm store, off unless PNPM_STORE=on. Mounted into a job, it
#    sits on another mount than the workspace, so pnpm copies every file
#    instead of hardlinking it: on 2026-09-25 future-pay's install took 30-61 s
#    from the store against 13.6 s downloading all 1877 packages from npm into
#    the job's own store. Node in the tool cache is unaffected.
store_cmd=""
[[ "$pnpm_store" == off ]] && store_cmd="  - [sh, -c, \"sed -i 's/^CI_RUNNER_PNPM_STORE=.*/CI_RUNNER_PNPM_STORE=/' /etc/ci-runner/env\"]"
#  - no package change on a running host (FUT-5281): the apt timers and
#    unattended-upgrades are masked and the kit's image-rebuild timer is
#    disabled, before any of them can fire. Two commands, never one: the timer
#    is a regular file in /etc/systemd/system, which `mask` refuses, and a
#    failed multi-unit mask skips its reload and its --now stop, so the apt
#    timers already loaded would still fire. prepare-golden.sh removes all of
#    it from the image (and holds the snaps there; snapd is not up yet at
#    bootcmd); this line covers a host booted from an image built before that.
freeze_cmd='  - [sh, -c, "systemctl mask --now apt-daily.timer apt-daily-upgrade.timer apt-daily.service apt-daily-upgrade.service unattended-upgrades.service || true; systemctl disable --now ci-runner-image.timer || true"]'
#  - the runner labels, only with HOST_LABELS: one image serves two fleets
#    (a light pool), and a host registers with the labels of the fleet that
#    launched it. Without it no line is written, so the image's labels stand.
labels_cmd=""
[[ -n "$host_labels" ]] && labels_cmd="  - [sh, -c, \"sed -i 's/^CI_RUNNER_LABELS=.*/CI_RUNNER_LABELS=${host_labels}/' /etc/ci-runner/env\"]"
#  - the slot count, only with HOST_SLOTS: a medium pool may run another slot
#    count than the image was built with. Without it the image's count stands.
slots_cmd=""
[[ -n "${host_slots:-}" ]] && slots_cmd="  - [sh, -c, \"sed -i 's/^CI_RUNNER_SLOTS=.*/CI_RUNNER_SLOTS=${host_slots}/' /etc/ci-runner/env\"]"
#  - the shared labels, only with HOST_SHARE_*: the image has no such lines,
#    so each is dropped and appended (FUT-6459). Without them nothing is written.
share_cmd=""
share_line() { # <variable> <value>
  printf "  - [sh, -c, \"sed -i '/^%s=/d' /etc/ci-runner/env; echo %s=%s >> /etc/ci-runner/env\"]" "$1" "$1" "$2"
}
nl=$'\n'
[[ -n "${host_share_labels:-}" ]] && share_cmd="$(share_line CI_RUNNER_SHARE_LABELS "$host_share_labels")"
[[ -n "${host_share_slots:-}" ]] && share_cmd+="${nl}$(share_line CI_RUNNER_SHARE_SLOTS "$host_share_slots")"
[[ -n "${host_share_check:-}" ]] && share_cmd+="${nl}$(share_line CI_RUNNER_SHARE_CHECK "$host_share_check")"
# On the store's line, so the user data of a fleet without HOST_LABELS,
# HOST_SLOTS or HOST_SHARE_* is byte for byte what it was.
[[ -z "$labels_cmd" ]] || store_cmd+="${store_cmd:+$nl}${labels_cmd}"
[[ -z "$slots_cmd" ]] || store_cmd+="${store_cmd:+$nl}${slots_cmd}"
[[ -z "$share_cmd" ]] || store_cmd+="${store_cmd:+$nl}${share_cmd}"
user_data=$(base64 -w0 <<UD
#cloud-config
bootcmd:
  - [sh, -c, "sed -i 's/^CI_RUNNER_IDLE_MINUTES=.*/CI_RUNNER_IDLE_MINUTES=${idle_minutes}/' /etc/ci-runner/env"]
  - [sh, -c, "t=\$(curl -s -m 5 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60'); md() { curl -s -m 5 -H \"X-aws-ec2-metadata-token: \$t\" http://169.254.169.254/latest/meta-data/\$1; }; az=\$(md placement/availability-zone); ip=\$(md local-ipv4); [ -n \"\$az\" ] && [ -n \"\$ip\" ] || exit 0; sed -i '/^CI_RUNNER_NAME=/d' /etc/ci-runner/env; echo \"CI_RUNNER_NAME=\$az-ip-\$(echo \$ip | tr . -)\" >> /etc/ci-runner/env"]
${freeze_cmd}
${store_cmd}
UD
)
# gp3's baseline is 125 MB/s and 3000 IOPS. A job's dependency install is
# disk-bound once the cache is found (future-pay: 529 MB restored in 2.5 s,
# then 19 s to extract and more to link 1887 packages), so the root volume
# gets more; it is billed only while a host exists.
root_iops="${ROOT_IOPS:-3000}"
root_throughput="${ROOT_THROUGHPUT:-250}"
param="${TOKEN_PARAMETER:-/ci-runner/github-app-key}"
role="$fn"
template="ci-runner-fleet-${label}"
secret_file="${WAKE_SECRET_FILE:-$HOME/.ci-runner-wake-secret}"
regions="${REGIONS:-us-east-2,eu-north-1,${region}}"
aws() { command aws --region "$region" --output text "$@"; }
# The same call in another region.
in_region() { local r=$1; shift; command aws --region "$r" --output text "$@"; }
# An image's snapshot takes minutes to tens of minutes; the CLI waiter gives up at ten.
wait_image() {
  local r=$1 id=$2 state=""
  for _ in $(seq 1 270); do
    state=$(in_region "$r" ec2 describe-images --image-ids "$id" --query 'Images[0].State') || return 1
    [[ "$state" == available ]] && return 0
    [[ "$state" == failed ]] && { echo "deploy: ${id} in ${r} failed" >&2; return 1; }
    sleep 20
  done
  echo "deploy: ${id} in ${r} still ${state} after 90 minutes" >&2
  return 1
}
account=$(aws sts get-caller-identity --query Account)

# ── image ────────────────────────────────────────────────────────────────────
if [[ -z "${AMI_ID:-}" ]]; then
  : "${GOLDEN_INSTANCE_ID:?set GOLDEN_INSTANCE_ID (a host from prepare-golden.sh) or AMI_ID}"
  name="ci-runner-${label}-$(date -u +%Y%m%d-%H%M)"
  echo "deploy: imaging ${GOLDEN_INSTANCE_ID} as ${name} (the host reboots)..."
  AMI_ID=$(aws ec2 create-image --instance-id "$GOLDEN_INSTANCE_ID" --name "$name" \
    --tag-specifications "ResourceType=image,Tags=[{Key=Project,Value=ci-runner}]" \
    "ResourceType=snapshot,Tags=[{Key=Project,Value=ci-runner}]" --query ImageId)
  wait_image "$region" "$AMI_ID" || exit 1
fi
# The root volume can be no smaller than the image's snapshot.
root_gb=$(aws ec2 describe-images --image-ids "$AMI_ID" --query 'Images[0].BlockDeviceMappings[0].Ebs.VolumeSize')
root_device=$(aws ec2 describe-images --image-ids "$AMI_ID" --query 'Images[0].RootDeviceName')
src="${GOLDEN_INSTANCE_ID:-}"
if [[ -n "$src" ]]; then
  read -r subnet sg profile_arn < <(aws ec2 describe-instances --instance-ids "$src" \
    --query 'Reservations[0].Instances[0].[SubnetId,SecurityGroups[0].GroupId,IamInstanceProfile.Arn]')
else
  : "${SUBNET_ID:?}" "${SECURITY_GROUP_ID:?}" "${INSTANCE_PROFILE_ARN:?}"
  subnet=$SUBNET_ID sg=$SECURITY_GROUP_ID profile_arn=$INSTANCE_PROFILE_ARN
fi
host_role=$(aws iam get-instance-profile --instance-profile-name "${profile_arn##*/}" --query 'InstanceProfile.Roles[0].Arn')

# ── launch template: throwaway hosts that terminate when idle ───────────────
# No market options here: the scaler's fleet request asks for spot and falls
# back to on-demand when no spot pool has capacity (index.mjs). No subnet
# either: the request names one per zone, from the region's default VPC.
# Prints the template's ARN.
put_template() {
  local r=$1 ami=$2 sg=$3 data v
  data=$(jq -n --arg ami "$ami" --arg type "${types%%,*}" --arg profile "$profile_arn" \
    --arg sg "$sg" --arg label "$label" --arg ud "$user_data" \
    --arg dev "$root_device" --argjson gb "$root_gb" --argjson iops "$root_iops" --argjson tput "$root_throughput" '{
    ImageId: $ami, InstanceType: $type, UserData: $ud,
    IamInstanceProfile: {Arn: $profile},
    SecurityGroupIds: [$sg],
    MetadataOptions: {HttpTokens: "required", HttpEndpoint: "enabled"},
    InstanceInitiatedShutdownBehavior: "terminate",
    BlockDeviceMappings: [{DeviceName: $dev, Ebs: {VolumeSize: $gb, VolumeType: "gp3", Iops: $iops, Throughput: $tput, Encrypted: true, DeleteOnTermination: true}}],
    TagSpecifications: [
      {ResourceType: "instance", Tags: [{Key: "Project", Value: "ci-runner"}, {Key: "Name", Value: "ci-runner-fleet"}, {Key: "ci-runner-fleet", Value: $label}]},
      {ResourceType: "volume", Tags: [{Key: "Project", Value: "ci-runner"}]}
    ]}')
  if in_region "$r" ec2 describe-launch-templates --launch-template-names "$template" >/dev/null 2>&1; then
    v=$(in_region "$r" ec2 create-launch-template-version --launch-template-name "$template" --launch-template-data "$data" \
      --query LaunchTemplateVersion.VersionNumber) || return 1
    in_region "$r" ec2 modify-launch-template --launch-template-name "$template" --default-version "$v" >/dev/null || return 1
  else
    in_region "$r" ec2 create-launch-template --launch-template-name "$template" --launch-template-data "$data" \
      --tag-specifications "ResourceType=launch-template,Tags=[{Key=Project,Value=ci-runner}]" >/dev/null || return 1
  fi
  echo "arn:aws:ec2:${r}:${account}:launch-template/$(in_region "$r" ec2 describe-launch-templates \
    --launch-template-names "$template" --query 'LaunchTemplates[0].LaunchTemplateId')"
}

# Another region: the image copied under the same name (reused when a copy
# exists), a security group with no inbound rule in its default VPC, and the
# template. Prints the template's ARN.
setup_region() {
  local r=$1 name ami vpc sg
  name=$(aws ec2 describe-images --image-ids "$AMI_ID" --query 'Images[0].Name') || return 1
  ami=$(in_region "$r" ec2 describe-images --owners self --filters "Name=name,Values=${name}" --query 'Images[0].ImageId') || return 1
  if [[ -z "$ami" || "$ami" == None ]]; then
    echo "deploy: copying ${AMI_ID} to ${r}..." >&2
    ami=$(in_region "$r" ec2 copy-image --source-region "$region" --source-image-id "$AMI_ID" --name "$name" \
      --copy-image-tags --query ImageId) || return 1
  fi
  wait_image "$r" "$ami" || return 1
  vpc=$(in_region "$r" ec2 describe-vpcs --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId') || return 1
  [[ -n "$vpc" && "$vpc" != None ]] || { echo "deploy: ${r} has no default VPC" >&2; return 1; }
  sg=$(in_region "$r" ec2 describe-security-groups --filters "Name=vpc-id,Values=${vpc}" "Name=group-name,Values=ci-runner-host" \
    --query 'SecurityGroups[0].GroupId') || return 1
  if [[ -z "$sg" || "$sg" == None ]]; then
    sg=$(in_region "$r" ec2 create-security-group --vpc-id "$vpc" --group-name ci-runner-host \
      --description "CI runner hosts: outbound only" --query GroupId) || return 1
  fi
  put_template "$r" "$ami" "$sg"
}

template_arns=$(put_template "$region" "$AMI_ID" "$sg") || { echo "deploy: no launch template in ${region}" >&2; exit 1; }
live_regions=""
IFS=, read -ra wanted <<< "$regions"
for r in "${wanted[@]}"; do
  if [[ "$r" == "$region" ]]; then
    live_regions+="${live_regions:+,}${r}"
  elif arn=$(setup_region "$r"); then
    template_arns+=" ${arn}"
    live_regions+="${live_regions:+,}${r}"
  else
    echo "deploy: WARNING: ${r} left out of the fleet (see above)" >&2
  fi
done
[[ ",${live_regions}," == *",${region},"* ]] || live_regions+="${live_regions:+,}${region}"

# ── warm pool: stopped hosts whose disks have booted before ─────────────────
# A fresh host reads its root volume from the snapshot on first touch, which
# is most of its ~2.5 minutes to a first job. A stopped host keeps a volume
# that has already been read, so the scaler starts these first. They are
# persistent spot requests that STOP (idle-stop's poweroff, or an
# interruption) instead of terminating; they cost only their volumes while
# stopped. A pool host still on an older image is retired once it is stopped.
pool_hosts() {
  aws ec2 describe-instances --filters "Name=tag:ci-runner-pool,Values=${label}" \
    "Name=instance-state-name,Values=pending,running,stopping,stopped" \
    --query 'Reservations[].Instances[].[InstanceId,ImageId,State.Name,SpotInstanceRequestId]'
}
while read -r id image state request; do
  [[ -n "$id" && "$image" != "$AMI_ID" && "$state" == stopped ]] || continue
  echo "deploy: retiring pool host ${id} (image ${image})"
  [[ "$request" == None ]] || aws ec2 cancel-spot-instance-requests --spot-instance-request-ids "$request" >/dev/null
  aws ec2 terminate-instances --instance-ids "$id" >/dev/null
done < <(pool_hosts)
have=$(pool_hosts | awk -v ami="$AMI_ID" 'NF && ($2 == ami || $3 != "stopped")' | wc -l)
if (( have < pool_size )); then
  tags=$(jq -nc --arg label "$label" '[{ResourceType: "instance", Tags: [{Key: "Project", Value: "ci-runner"},
    {Key: "Name", Value: "ci-runner-pool"}, {Key: "ci-runner-fleet", Value: $label}, {Key: "ci-runner-pool", Value: $label}]},
    {ResourceType: "volume", Tags: [{Key: "Project", Value: "ci-runner"}]}]')
  echo "deploy: adding $(( pool_size - have )) pool host(s); each stops itself after its idle minutes"
  aws ec2 run-instances --launch-template "LaunchTemplateName=${template},Version=\$Default" \
    --count "$(( pool_size - have ))" --subnet-id "$subnet" --instance-initiated-shutdown-behavior stop \
    --instance-market-options '{"MarketType":"spot","SpotOptions":{"SpotInstanceType":"persistent","InstanceInterruptionBehavior":"stop"}}' \
    --tag-specifications "$tags" --query 'Instances[].InstanceId'
fi

# ── role: launch from THAT template, read the token, write own logs ─────────
# Created only when IAM says it does not exist (NoSuchEntity). Any other
# failure to read it stops here and names it: on 2026-12-10 the refresh's role
# could not read ci-runner-scale-cpu, the AccessDenied read as "missing", and
# the run died on CreateRole after three pools had been redeployed (FUT-6459).
new_role=0
if ! role_err=$(aws iam get-role --role-name "$role" 2>&1 >/dev/null); then
  if [[ "$role_err" != *NoSuchEntity* ]]; then
    echo "deploy: cannot read the role ${role} (not creating it): ${role_err}" >&2
    exit 1
  fi
  aws iam create-role --role-name "$role" --tags Key=Project,Value=ci-runner \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
  new_role=1
fi
# The queue the webhooks keep (queue.mjs): one item per waiting job, expired
# by TTL if a delivery never takes it off. On-demand billing: cents a month.
# Created only when DynamoDB says it does not exist. Any other failure to read
# it (the weekly refresh's role may not describe tables) leaves it as it is:
# on 2026-09-30 an AccessDenied read as "missing" sent that role to CreateTable
# and stopped the refresh after the image had passed its smoke check.
queue_table="ci-runner-queue-${label}"
if ! queue_err=$(aws dynamodb describe-table --table-name "$queue_table" 2>&1 >/dev/null); then
  if [[ "$queue_err" == *ResourceNotFoundException* ]]; then
    aws dynamodb create-table --table-name "$queue_table" --billing-mode PAY_PER_REQUEST \
      --attribute-definitions AttributeName=id,AttributeType=S --key-schema AttributeName=id,KeyType=HASH \
      --tags Key=Project,Value=ci-runner >/dev/null
    aws dynamodb wait table-exists --table-name "$queue_table"
    aws dynamodb update-time-to-live --table-name "$queue_table" \
      --time-to-live-specification Enabled=true,AttributeName=expires >/dev/null
  else
    echo "deploy: WARNING: could not read the queue table ${queue_table}; leaving it as it is (${queue_err##*: })" >&2
  fi
fi
policy=$(jq -n --arg lts "$template_arns" --arg hostrole "$host_role" --arg label "$label" \
  --arg param "arn:aws:ssm:${region}:${account}:parameter${param}" \
  --arg spend "arn:aws:ssm:${region}:${account}:parameter/ci-runner/spend-${label}" \
  --arg alert "arn:aws:ssm:${region}:${account}:parameter${alert_param}" \
  --arg hooksecret "${secret_param:+arn:aws:ssm:${region}:${account}:parameter${secret_param}}" \
  --arg appkey "${app_key_param:+arn:aws:ssm:${region}:${account}:parameter${app_key_param}}" \
  --arg idle "${idle_param:+arn:aws:ssm:${region}:${account}:parameter${idle_param}}" \
  --arg queue "arn:aws:dynamodb:${region}:${account}:table/${queue_table}" \
  --arg logs "arn:aws:logs:${region}:${account}:log-group:/aws/lambda/${fn}" '{
  Version: "2012-10-17",
  Statement: [
    {Effect: "Allow", Action: "ec2:RunInstances", Resource: "*", Condition: {ArnLike: {"ec2:LaunchTemplate": ($lts | split(" "))}}},
    {Effect: "Allow", Action: "ec2:CreateFleet", Resource: "*"},
    {Effect: "Allow", Action: "ec2:CreateTags", Resource: "*", Condition: {StringEquals: {"ec2:CreateAction": ["RunInstances", "CreateFleet"]}}},
    {Effect: "Allow", Action: ["ec2:DescribeLaunchTemplateVersions", "ec2:DescribeImages", "ec2:DescribeSubnets",
      "ec2:DescribeInstanceTypeOfferings", "ec2:GetSpotPlacementScores", "ec2:DescribeSpotPriceHistory"], Resource: "*"},
    {Effect: "Allow", Action: "ec2:StartInstances", Resource: "*", Condition: {StringEquals: {"aws:ResourceTag/ci-runner-pool": $label}}},
    {Effect: "Allow", Action: "iam:PassRole", Resource: $hostrole},
    {Effect: "Allow", Action: "ec2:DescribeInstances", Resource: "*"},
    {Effect: "Allow", Action: "ssm:GetParameter", Resource: ([$param, $alert] + (if $hooksecret == "" then [] else [$hooksecret] end) + (if $appkey == "" then [] else [$appkey] end))},
    {Effect: "Allow", Action: ["ssm:GetParameter", "ssm:PutParameter"], Resource: $spend},
    (if $idle == "" then empty else {Effect: "Allow", Action: "ssm:PutParameter", Resource: $idle} end),
    {Effect: "Allow", Action: ["dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:Scan", "dynamodb:UpdateItem"], Resource: $queue},
    {Effect: "Allow", Action: "kms:Decrypt", Resource: "*", Condition: {StringEquals: {"kms:ViaService": "ssm.\($param | split(":")[3]).amazonaws.com"}}},
    {Effect: "Allow", Action: "logs:CreateLogGroup", Resource: $logs},
    {Effect: "Allow", Action: ["logs:CreateLogStream", "logs:PutLogEvents"], Resource: ($logs + ":*")}
  ]}')
aws iam put-role-policy --role-name "$role" --policy-name fleet --policy-document "$policy"
# An EC2 Fleet request needs the account's fleet service-linked role once.
aws iam create-service-linked-role --aws-service-name ec2fleet.amazonaws.com >/dev/null 2>&1 || true
(( new_role )) && sleep 15
# The hosts' role is not this script's (README, "The hosts' credential"), so
# what a main host with HOST_SHARE_CHECK=idle reads is added to it as an
# inline policy of its own. A role this deploy cannot change (a refresh's)
# warns: the hosts then read nothing and register their normal labels.
if [[ "$host_share_check" == idle ]]; then
  share_policy=$(jq -n --arg labels "$host_share_labels" --arg base "arn:aws:ssm:${region}:${account}:parameter/ci-runner/" \
    '{Version: "2012-10-17", Statement: [{Effect: "Allow", Action: "ssm:GetParameters",
      Resource: ($labels | split(",") | map($base + . + "/idle"))}]}')
  aws iam put-role-policy --role-name "${host_role##*/}" --policy-name share-idle --policy-document "$share_policy" \
    || echo "deploy: WARNING: could not give ${host_role##*/} ssm:GetParameters on the share labels' idle parameters; the hosts will not share" >&2
fi

# ── secret, function, URL ────────────────────────────────────────────────────
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [[ -n "$secret_param" ]]; then
  # Into a 0600 file that goes with $work, never into a variable or the output.
  (umask 077; aws ssm get-parameter --name "$secret_param" --with-decryption --query Parameter.Value > "$work/webhook-secret") \
    || { echo "deploy: cannot read the webhook secret ${secret_param} (create it first: README, \"A light pool\")" >&2; exit 1; }
  [[ -s "$work/webhook-secret" ]] || { echo "deploy: ${secret_param} is empty" >&2; exit 1; }
  secret_file="$work/webhook-secret"
else
  [[ -s "$secret_file" ]] || (umask 077; openssl rand -hex 32 > "$secret_file")
fi
(umask 077; jq -n --rawfile s "$secret_file" --arg sp "$secret_param" --arg l "$label" --arg r "$repo" --arg t "$template" \
  --arg p "$param" --arg types "$types" --arg regions "$live_regions" --arg slots "$slots" --arg max "$max_hosts" \
  --arg budget "$daily_budget" --arg degraded "$degraded_max_hosts" --arg offset "$budget_utc_offset" --arg alert "$alert_param" --arg strategy "$spot_strategy" \
  --arg settle "$settle_seconds" --arg priority "$type_priority" --arg app "${app_id:-}" --arg appkey "${app_key_param:-}" --arg idle "${idle_param:-}" \
  '{Variables: ({MODE: "scale"} + (if $sp == "" then {WEBHOOK_SECRET: ($s | rtrimstr("\n"))} else {WEBHOOK_SECRET_PARAMETER: $sp} end) + {RUNNER_LABEL: $l, REPOSITORY: $r,
    LAUNCH_TEMPLATE: $t, TOKEN_PARAMETER: $p, INSTANCE_TYPES: $types, REGIONS: $regions, SLOTS_PER_HOST: $slots, MAX_HOSTS: $max,
    DAILY_BUDGET: $budget, DEGRADED_MAX_HOSTS: $degraded, BUDGET_UTC_OFFSET: $offset, ALERT_PARAMETER: $alert, SPOT_STRATEGY: $strategy,
    SETTLE_SECONDS: $settle} + (if $priority == "" then {} else {TYPE_PRIORITY: $priority} end)
    + (if $app == "" then {} else {GITHUB_APP_ID: $app, GITHUB_APP_KEY_PARAMETER: $appkey} end)
    + (if $idle == "" then {} else {IDLE_PARAMETER: $idle} end))}' > "$work/env.json")
cp "$here/wake.mjs" "$here/scale.mjs" "$here/budget.mjs" "$here/github.mjs" "$here/app-token.mjs" "$here/queue.mjs" "$here/idle.mjs" "$here/index.mjs" "$work/"
(cd "$work" && python3 -m zipfile -c fn.zip wake.mjs scale.mjs budget.mjs github.mjs app-token.mjs queue.mjs idle.mjs index.mjs)
if aws lambda get-function --function-name "$fn" >/dev/null 2>&1; then
  aws lambda update-function-code --function-name "$fn" --zip-file "fileb://$work/fn.zip" >/dev/null
  aws lambda wait function-updated-v2 --function-name "$fn"
  aws lambda update-function-configuration --function-name "$fn" --environment "file://$work/env.json" --timeout 120 >/dev/null
else
  aws lambda create-function --function-name "$fn" --runtime nodejs22.x --handler index.handler \
    --role "arn:aws:iam::${account}:role/${role}" --timeout 120 --memory-size 256 \
    --zip-file "fileb://$work/fn.zip" --environment "file://$work/env.json" --tags Project=ci-runner >/dev/null
fi
aws lambda wait function-updated-v2 --function-name "$fn"
# Overlapping evaluations are made safe by the launch's ClientToken
# (scale.mjs). A new account's 10-execution Lambda limit refuses any
# reservation, so none is made.

url=$(aws lambda get-function-url-config --function-name "$fn" --query FunctionUrl 2>/dev/null || true)
[[ -n "$url" && "$url" != None ]] || url=$(aws lambda create-function-url-config --function-name "$fn" --auth-type NONE --query FunctionUrl)
aws lambda add-permission --function-name "$fn" --statement-id url-invoke \
  --action lambda:InvokeFunctionUrl --principal '*' --function-url-auth-type NONE >/dev/null 2>&1 || true
aws lambda add-permission --function-name "$fn" --statement-id url-invoke-function \
  --action lambda:InvokeFunction --principal '*' --invoked-via-function-url >/dev/null 2>&1 || true

body='{"zen":"deploy check"}'
sig="sha256=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$(cat "$secret_file")" | awk '{print $NF}')"
answer=""
for _ in 1 2 3 4 5 6; do
  answer=$(curl -sS -X POST "$url" -H 'Content-Type: application/json' -H 'X-GitHub-Event: ping' \
    -H "X-Hub-Signature-256: $sig" -d "$body" || true)
  [[ "$answer" == *pong* ]] && break
  sleep 5
done
[[ "$answer" == *pong* ]] || { echo "deploy: the function URL did not answer a signed ping: $answer" >&2; exit 1; }

# ── sweep: evaluate what the queue still holds, every 5 minutes ─────────
# Evaluations run on a delivery, and GitHub never resends a failed one: on
# 2026-12-09 the jobs queued while the token's hourly limit was spent waited
# 86 minutes for the next push (FUT-6459). The sweep (scale.mjs) reads nothing
# from GitHub while the queue table is empty.
rule="${fn}-sweep"
rule_arn=$(aws events put-rule --name "$rule" --schedule-expression 'rate(5 minutes)' --state ENABLED \
  --description "Re-evaluate the ${fn} queue (FUT-6459)" --query RuleArn)
aws lambda add-permission --function-name "$fn" --statement-id events-sweep --action lambda:InvokeFunction \
  --principal events.amazonaws.com --source-arn "$rule_arn" >/dev/null 2>&1 || true
fn_arn=$(aws lambda get-function --function-name "$fn" --query Configuration.FunctionArn)
jq -n --arg arn "$fn_arn" '[{Id: "sweep", Arn: $arn, Input: "{\"sweep\":true}"}]' > "$work/sweep-targets.json"
aws events put-targets --rule "$rule" --targets "file://$work/sweep-targets.json" >/dev/null

# ── webhook: the function creates it (token from SSM needs Webhooks: write) ─
hook="not created (CREATE_WEBHOOK=0)"
if [[ "${CREATE_WEBHOOK:-1}" == 1 ]]; then
  jq -n --arg u "$url" '{setup: "webhook", url: $u}' > "$work/setup.json"
  aws lambda invoke --function-name "$fn" --cli-binary-format raw-in-base64-out \
    --payload "file://$work/setup.json" "$work/setup.out" >/dev/null
  hook=$(jq -r 'if .webhook then "\(.webhook) (id \(.id))" else "FAILED: \(.errorMessage // .)" end' "$work/setup.out")
  [[ "$hook" != FAILED* ]] || { echo "deploy: webhook ${hook}" >&2; exit 1; }
fi

# ── old images: keep what runs and the rollback, delete the rest ──────────
# Every deploy leaves an image (and its copies) behind, each a 72 GB snapshot
# billed by the month, and nothing else ever removes one: us-east-1 held seven
# on 2026-09-25. Last, so only a deploy that got this far prunes anything.
# prune-images.mjs decides; this only lists and deletes. Scoped by name to this
# fleet's images, so another project's AMIs in the account are never listed.
# The $Default image of every other ci-runner-fleet-* template in a region.
other_fleet_images() {
  local r=$1 t
  for t in $(in_region "$r" ec2 describe-launch-templates --filters "Name=launch-template-name,Values=ci-runner-fleet-*" \
      --query 'LaunchTemplates[].LaunchTemplateName'); do
    [[ "$t" == "$template" ]] && continue
    in_region "$r" ec2 describe-launch-template-versions --launch-template-name "$t" --versions '$Default' \
      --query 'LaunchTemplateVersions[0].LaunchTemplateData.ImageId' || return 1
  done
}
prune_region() {
  local r=$1 live others image snaps s
  command aws --region "$r" --output json ec2 describe-images --owners self \
    --filters "Name=name,Values=ci-runner-${label}-*" > "$work/images-${r}.json" || return 1
  command aws --region "$r" --output json ec2 describe-launch-template-versions \
    --launch-template-name "$template" > "$work/versions-${r}.json" || return 1
  live=$(in_region "$r" ec2 describe-instances --filters Name=tag-key,Values=ci-runner-fleet \
    "Name=instance-state-name,Values=pending,running,shutting-down,stopping,stopped" \
    --query 'Reservations[].Instances[].ImageId') || return 1
  # What ANOTHER fleet's template launches is in use too: a light pool launches
  # this fleet's image (README, "A light pool") under a template of its own,
  # which this fleet's history does not see. With no other fleet, nothing is added.
  others=$(other_fleet_images "$r") || return 1
  live="${live} ${others}"
  while read -r image snaps; do
    [[ -n "$image" ]] || continue
    if ! in_region "$r" ec2 deregister-image --image-id "$image" >/dev/null; then
      echo "deploy: WARNING: could not delete image ${image} in ${r} (needs ec2:DeregisterImage)" >&2
      continue
    fi
    for s in $snaps; do
      in_region "$r" ec2 delete-snapshot --snapshot-id "$s" >/dev/null \
        || echo "deploy: WARNING: image ${image} deleted in ${r}, its snapshot ${s} not (needs ec2:DeleteSnapshot)" >&2
    done
    echo "deploy: ${r}: deleted old image ${image} (${snaps:-no snapshot})"
  done < <(node "$here/prune-images.mjs" "$work/images-${r}.json" "$work/versions-${r}.json" "$live")
}
if [[ "${PRUNE_IMAGES:-1}" == 1 ]]; then
  IFS=, read -ra pruned <<< "$live_regions"
  for r in "${pruned[@]}"; do
    prune_region "$r" || echo "deploy: WARNING: could not list the old images in ${r}; none deleted there" >&2
  done
fi

reads="the token in ${param}"
[[ -z "$app_id" ]] || reads="GitHub App ${app_id} (key in ${app_key_param}; it needs Actions: Read and write and Administration: Read)"
secret_where="the contents of ${secret_file}"
[[ -z "$secret_param" ]] || secret_where="the value of the SSM parameter ${secret_param} (the one the webhook already has)"
cat <<DONE
deploy: fleet ready. AMI ${AMI_ID}, template ${template} in ${live_regions} (tried in that order,
then by spot placement score), up to ${max_hosts} hosts × ${slots} slots,
the first ${pool_size} started from the warm pool.
Scaler: ${url}

Webhook on ${repo}: ${hook}. To add it by hand instead (CREATE_WEBHOOK=0), use Settings → Webhooks:
  Payload URL   ${url}
  Content type  application/json
  Secret        ${secret_where}
  Events        "Workflow jobs" and "Workflow runs"
The scaler reads GitHub with ${reads}.
The token in ${param} needs Actions: Read and write (count the queue, re-run jobs lost to a
reclaimed host) unless an App reads for it and, for the webhook step, Webhooks: Read and write.
DONE
