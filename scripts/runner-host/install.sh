#!/usr/bin/env bash
# Turn a fresh Ubuntu 24.04 machine into a pool of single-use GitHub runners.
#
#   GitHub App (preferred):
#   sudo CI_RUNNER_APP_ID=123456 CI_RUNNER_APP_KEY_FILE=./app.pem \
#        CI_RUNNER_SCOPE=repos/<owner>/<repo> CI_RUNNER_LABELS=<label> \
#        ./install.sh [slots]
#
#   or a fine-grained PAT: CI_RUNNER_TOKEN=github_pat_... instead of the App.
#
# Optional limits: CI_RUNNER_PIN_CPUS (default 1: each slot owns cores/slots
# cores), CI_RUNNER_CPUS (a quota instead, unset by default), CI_RUNNER_MEMORY
# (default `auto`, 90% of RAM / slots at each job start), CI_RUNNER_DISK (per job, e.g.
# 40G), CI_RUNNER_JOB_TIMEOUT_MINUTES (default 360).
#
# CI_RUNNER_LOG_GROUP: the CloudWatch Logs group the host's own logs are
# shipped to while it runs (default /ci-runner/hosts; `off` ships nothing).
# Only on EC2, in the host's region, one stream per instance (host-logs.py).
#
# CI_RUNNER_IDLE_MINUTES: power the host off after this long with no job
# (default 0, never). Set it only once something starts the host again when a
# job is queued — wake/README.md — or queued jobs wait for a person.
#
# Idempotent: re-run it to change the slot count or limits, rotate the
# credential, or pick up a new version of these scripts. Values not passed are
# kept from /etc/ci-runner/env. See README.md for sizing and the switch.
set -euo pipefail

die() { echo "install: $*" >&2; exit 1; }
[[ ${EUID} -eq 0 ]] || die "run as root (sudo)"
here="$(cd "$(dirname "$0")" && pwd)"
prefix=/opt/ci-runner
envfile=/etc/ci-runner/env

# ── configuration ────────────────────────────────────────────────────────────
# The memory cap follows the slot count, so only an explicit one survives a
# re-run; the value in the env file was computed for the previous count.
explicit_memory="${CI_RUNNER_MEMORY:-}"
explicit_cpus="${CI_RUNNER_CPUS:-}"
# What the caller passes wins; the previous install only fills the gaps. That
# order is what makes `CI_RUNNER_TOKEN=<new> ./install.sh` a token rotation.
# A credential is one gap, not six: when the caller passes one, the previous
# one's lines are not read, or they would win over it in silence. The App's id
# alone is no new credential: the key it had is kept.
[[ -z "${CI_RUNNER_APP_KEY_FILE:-}" || -z "${CI_RUNNER_APP_KEY_PARAMETER:-}" ]] \
  || die "pass CI_RUNNER_APP_KEY_FILE or CI_RUNNER_APP_KEY_PARAMETER, not both"
replaced=""
if [[ -n "${CI_RUNNER_APP_KEY_FILE:-}${CI_RUNNER_APP_KEY_PARAMETER:-}" ]]; then
  replaced=" CI_RUNNER_TOKEN CI_RUNNER_TOKEN_PARAMETER CI_RUNNER_APP_KEY_FILE CI_RUNNER_APP_KEY_PARAMETER "
  # Another App has another installation; without one it is looked up.
  [[ -z "${CI_RUNNER_APP_ID:-}" ]] || replaced+="CI_RUNNER_APP_INSTALLATION_ID "
elif [[ -z "${CI_RUNNER_APP_ID:-}" && -n "${CI_RUNNER_TOKEN:-}${CI_RUNNER_TOKEN_PARAMETER:-}" ]]; then
  replaced=" CI_RUNNER_TOKEN CI_RUNNER_TOKEN_PARAMETER CI_RUNNER_APP_ID CI_RUNNER_APP_KEY_FILE CI_RUNNER_APP_KEY_PARAMETER CI_RUNNER_APP_INSTALLATION_ID "
fi
if [[ -f "$envfile" ]]; then
  while IFS='=' read -r key value; do
    [[ "$replaced" != *" $key "* ]] || continue
    [[ "$key" =~ ^CI_RUNNER_[A-Z_]+$ && -z "${!key:-}" ]] && export "$key=$value"
  done < "$envfile"
fi
if [[ -z "${CI_RUNNER_APP_KEY_PARAMETER:-}" && -n "${CI_RUNNER_APP_KEY_FILE:-}" && "$CI_RUNNER_APP_KEY_FILE" != /etc/ci-runner/app.pem ]]; then
  [[ -r "$CI_RUNNER_APP_KEY_FILE" ]] || die "CI_RUNNER_APP_KEY_FILE is not readable: $CI_RUNNER_APP_KEY_FILE"
  install -d -m 0700 /etc/ci-runner
  install -m 0600 "$CI_RUNNER_APP_KEY_FILE" /etc/ci-runner/app.pem
  CI_RUNNER_APP_KEY_FILE=/etc/ci-runner/app.pem
fi
# CI_RUNNER_TOKEN_PARAMETER: an SSM SecureString holding the PAT, fetched on
# every boot by ci-runner-credential.service instead of stored in the env
# file. A host baked into an AMI then carries no secret, and every host
# launched from it reads the current token.
# CI_RUNNER_APP_KEY_PARAMETER (with CI_RUNNER_APP_ID): the same for a GitHub
# App's private key. It wins over a token, so the host never reads a person's.
# What is fetched lives in memory (/run): deleting a file leaves its bytes in
# the disk's free blocks, which an image of the disk would carry.
credential_dir=/run/ci-runner-credential
token_file="$credential_dir/token.env"
if [[ -n "${CI_RUNNER_APP_KEY_PARAMETER:-}" ]]; then
  [[ -n "${CI_RUNNER_APP_ID:-}" ]] || die "CI_RUNNER_APP_KEY_PARAMETER is set but no CI_RUNNER_APP_ID"
  export CI_RUNNER_APP_KEY_PARAMETER CI_RUNNER_APP_KEY_FILE="$credential_dir/app.pem"
  CI_RUNNER_TOKEN="" CI_RUNNER_TOKEN_PARAMETER=""
fi
if [[ -n "${CI_RUNNER_TOKEN_PARAMETER:-}${CI_RUNNER_APP_KEY_PARAMETER:-}" ]]; then
  : "${CI_RUNNER_REGION:=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' \
    | xargs -I{} curl -fsS -H 'X-aws-ec2-metadata-token: {}' http://169.254.169.254/latest/meta-data/placement/region)}"
  export CI_RUNNER_REGION
  CI_RUNNER_TOKEN=""
fi
[[ -n "${CI_RUNNER_APP_ID:-}" || -n "${CI_RUNNER_TOKEN:-}" || -n "${CI_RUNNER_TOKEN_PARAMETER:-}" ]] \
  || die "a credential is required on the first install: CI_RUNNER_APP_ID + CI_RUNNER_APP_KEY_FILE, CI_RUNNER_TOKEN, or CI_RUNNER_TOKEN_PARAMETER"
[[ -z "${CI_RUNNER_APP_ID:-}" || -n "${CI_RUNNER_APP_KEY_PARAMETER:-}" || -r "${CI_RUNNER_APP_KEY_FILE:-}" ]] \
  || die "CI_RUNNER_APP_ID is set but no private key: pass CI_RUNNER_APP_KEY_FILE or CI_RUNNER_APP_KEY_PARAMETER"
: "${CI_RUNNER_SCOPE:?CI_RUNNER_SCOPE is required (repos/<owner>/<repo> or orgs/<org>)}"
: "${CI_RUNNER_LABELS:?CI_RUNNER_LABELS is required (the value the repo sets as CI_RUNNER)}"
[[ "$CI_RUNNER_SCOPE" =~ ^(repos/[^/]+/[^/]+|orgs/[^/]+)$ ]] \
  || die "CI_RUNNER_SCOPE must be repos/<owner>/<repo> or orgs/<org>, got '$CI_RUNNER_SCOPE'"

cpus=$(nproc)
slots="${1:-${CI_RUNNER_SLOTS:-$(( cpus / 2 > 0 ? cpus / 2 : 1 ))}}"
[[ "$slots" =~ ^[1-9][0-9]*$ ]] || die "slots must be a positive integer, got '$slots'"
# A cap per slot, so one runaway job is OOM-killed alone instead of taking the
# host — and every other slot's job — down with it. `auto` is 90% of RAM split
# evenly, computed by the supervisor when each job starts, so an image baked on
# one instance size is right on another.
CI_RUNNER_MEMORY="${explicit_memory:-auto}"
# CPU is partitioned, not shared: each slot owns cores / slots cores
# (supervisor.sh, CI_RUNNER_PIN_CPUS), so what a job sees is what it gets and
# its tools size their worker pools to it. A quota is only set when asked for.
CI_RUNNER_CPUS="${explicit_cpus:-}"

# ── packages ─────────────────────────────────────────────────────────────────
apt-get update -q
apt-get install -y -q ca-certificates curl git jq openssl e2fsprogs
command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh
# live-restore: a dockerd or containerd restart leaves running containers
# running, so a daemon restart does not take a job with it (FUT-5281: a package
# upgrade's service restart did, and both slots of a host lost their jobs).
# Merged into any daemon.json already there, so its other settings stand.
install -d /etc/docker
daemon_json=/etc/docker/daemon.json
[[ -s "$daemon_json" ]] || echo '{}' > "$daemon_json"
jq '. + {"live-restore": true}' "$daemon_json" > "${daemon_json}.new"
mv "${daemon_json}.new" "$daemon_json"
# Reloaded, never restarted: live-restore is a reloadable setting, and a
# restart on a host re-running this kit would stop the running jobs (before
# live-restore is on, and through the old unit's Requires=docker.service).
systemctl enable --now docker
[[ "$(docker info -f '{{.LiveRestoreEnabled}}' 2>/dev/null)" == true ]] || systemctl reload docker

# Kernel limits are the HOST's, shared by every job container: vite and vitest
# watchers exhaust the stock inotify limits long before CPU or memory run out.
cat > /etc/sysctl.d/90-ci-runner.conf <<'SYSCTL'
fs.inotify.max_user_watches = 1048576
fs.inotify.max_user_instances = 8192
vm.max_map_count = 262144
SYSCTL
sysctl --quiet --system

# ── files ────────────────────────────────────────────────────────────────────
install -d "$prefix"
install -m 0644 "$here/Dockerfile" "$prefix/Dockerfile"
install -m 0755 "$here/entrypoint.sh" "$here/localhost.sh" "$here/cgroup-nest.sh" "$here/supervisor.sh" "$here/build-image.sh" \
  "$here/status.sh" "$here/uninstall.sh" "$here/idle-stop.sh" "$here/fetch-credential.sh" "$here/job-usage.sh" "$here/host-logs.py" "$prefix/"
ln -sf "$prefix/status.sh" /usr/local/bin/ci-runner-status

# Runner and supervisor logs go to journald; cap what they can take.
install -d /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/ci-runner.conf <<'JOURNAL'
[Journal]
SystemMaxUse=2G
SystemMaxFileSize=128M
MaxRetentionSec=30day
JOURNAL
systemctl restart systemd-journald

install -d -m 0700 /etc/ci-runner
umask 077
cat > "$envfile" <<ENV
CI_RUNNER_TOKEN=${CI_RUNNER_TOKEN:-}
CI_RUNNER_APP_ID=${CI_RUNNER_APP_ID:-}
CI_RUNNER_APP_KEY_FILE=${CI_RUNNER_APP_KEY_FILE:-}
CI_RUNNER_APP_KEY_PARAMETER=${CI_RUNNER_APP_KEY_PARAMETER:-}
CI_RUNNER_APP_INSTALLATION_ID=${CI_RUNNER_APP_INSTALLATION_ID:-}
CI_RUNNER_SCOPE=${CI_RUNNER_SCOPE}
CI_RUNNER_LABELS=${CI_RUNNER_LABELS}
CI_RUNNER_SLOTS=${slots}
CI_RUNNER_MEMORY=${CI_RUNNER_MEMORY}
CI_RUNNER_CPUS=${CI_RUNNER_CPUS}
CI_RUNNER_PIN_CPUS=${CI_RUNNER_PIN_CPUS:-1}
CI_RUNNER_DISK=${CI_RUNNER_DISK:-}
CI_RUNNER_JOB_TIMEOUT_MINUTES=${CI_RUNNER_JOB_TIMEOUT_MINUTES:-360}
CI_RUNNER_IDLE_MINUTES=${CI_RUNNER_IDLE_MINUTES:-0}
CI_RUNNER_PNPM_STORE=${CI_RUNNER_PNPM_STORE:-}
CI_RUNNER_TOKEN_PARAMETER=${CI_RUNNER_TOKEN_PARAMETER:-}
CI_RUNNER_REGION=${CI_RUNNER_REGION:-}
CI_RUNNER_IMAGE=${CI_RUNNER_IMAGE:-ci-runner:latest}
CI_RUNNER_BASE_IMAGE=${CI_RUNNER_BASE_IMAGE:-ubuntu:24.04}
CI_RUNNER_LOG_GROUP=${CI_RUNNER_LOG_GROUP:-/ci-runner/hosts}
ENV
umask 022

# Fail here, not in a restart loop: the credential must be able to manage
# runners on the scope. The same code path the slots use proves it.
if [[ -n "${CI_RUNNER_TOKEN_PARAMETER:-}${CI_RUNNER_APP_KEY_PARAMETER:-}" ]]; then
  "$prefix/fetch-credential.sh" || die "could not read ${CI_RUNNER_APP_KEY_PARAMETER:-$CI_RUNNER_TOKEN_PARAMETER} from SSM"
else
  rm -f "$token_file" /etc/ci-runner/token.env
fi
set -a
# shellcheck disable=SC1090  # the paths are ours, written above
. "$envfile"
[[ -r "$token_file" ]] && . "$token_file"
set +a
CI_RUNNER_CHECK_ONLY=1 "$prefix/supervisor.sh" 0 \
  || die "the credential cannot manage runners on ${CI_RUNNER_SCOPE}: a GitHub App needs Administration (repo) or Self-hosted runners (org) read/write and must be installed on it; a PAT needs the same permission"

# ── services ─────────────────────────────────────────────────────────────────
cat > /etc/systemd/system/ci-runner@.service <<UNIT
[Unit]
Description=GitHub Actions runner slot %i (one job per container)
After=docker.service network-online.target
Wants=network-online.target ci-runner-credential.service
After=ci-runner-credential.service
# After the log shipper, so at shutdown every slot stops (and logs why) BEFORE
# the shipper's final flush. Wants, not Requires: no log problem stops a job.
Wants=ci-runner-logs.service
After=ci-runner-logs.service
# Wants, not Requires: with Requires a docker restart STOPPED every slot, and
# the supervisor's stop removes its container with the job inside (FUT-5281).
# The supervisor waits out a daemon that does not answer (docker_grace), and
# live-restore keeps the job's container running meanwhile.
Wants=docker.service
# Never give up on a slot: a GitHub outage or a revoked credential shows as a
# failure in ci-runner-status and recovers by itself once it is fixed.
StartLimitIntervalSec=0

[Service]
EnvironmentFile=${envfile}
EnvironmentFile=-${token_file}
ExecStart=${prefix}/supervisor.sh %i
# Stop = SIGTERM to the supervisor alone; its trap removes the container, the
# per-job disk and the slot's own registration, then exits 143. No ExecStop:
# stopping the container first let the loop see a finished job and register a
# fresh runner in the moment before the SIGTERM arrived.
KillMode=mixed
TimeoutStopSec=60
# 66: a slot above CI_RUNNER_SLOTS (a medium pool's host, deploy.sh HOST_SLOTS)
# exits at start and stays down.
SuccessExitStatus=143 66
RestartPreventExitStatus=66
Restart=always
RestartSec=30

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/ci-runner-image.service <<UNIT
[Unit]
Description=Rebuild the GitHub Actions runner image
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
EnvironmentFile=${envfile}
ExecStart=${prefix}/build-image.sh
UNIT

cat > /etc/systemd/system/ci-runner-image.timer <<'UNIT'
[Unit]
Description=Rebuild the GitHub Actions runner image weekly

[Timer]
OnCalendar=Sun 04:00
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
UNIT

cat > /etc/systemd/system/ci-runner-idle.service <<UNIT
[Unit]
Description=Power the CI host off when no job has run for CI_RUNNER_IDLE_MINUTES

[Service]
Type=oneshot
EnvironmentFile=${envfile}
EnvironmentFile=-${token_file}
ExecStart=${prefix}/idle-stop.sh
UNIT

cat > /etc/systemd/system/ci-runner-idle.timer <<'UNIT'
[Unit]
Description=Check every minute whether the CI host has gone idle

[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
AccuracySec=10s

[Install]
WantedBy=timers.target
UNIT

cat > /etc/systemd/system/ci-runner-credential.service <<UNIT
[Unit]
Description=Fetch the runner credential from SSM (CI_RUNNER_APP_KEY_PARAMETER or CI_RUNNER_TOKEN_PARAMETER)
After=network-online.target
Wants=network-online.target
ConditionPathExists=${envfile}

[Service]
Type=oneshot
RemainAfterExit=yes
EnvironmentFile=${envfile}
ExecStart=${prefix}/fetch-credential.sh
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
UNIT

# The host's own logs, shipped while it runs, so the reason a host died is
# still readable once it is gone (FUT-5281, host-logs.py). Ordered so that
# systemd stops it LAST among the kit's units and before the network: the
# slots are After= it (above), and it is After=network-online.target.
cat > /etc/systemd/system/ci-runner-logs.service <<UNIT
[Unit]
Description=Ship this host's CI logs to CloudWatch Logs (CI_RUNNER_LOG_GROUP)
Wants=network-online.target
After=network-online.target systemd-journald.service
ConditionPathExists=${envfile}

[Service]
Type=simple
EnvironmentFile=${envfile}
ExecStart=/usr/bin/python3 -B ${prefix}/host-logs.py
# Light by construction, and capped so it can never take from a job.
Nice=10
CPUQuota=10%
MemoryMax=96M
# The final flush: one journal read and one PutLogEvents, 5 s each at most.
TimeoutStopSec=30
# Off EC2 or with CI_RUNNER_LOG_GROUP=off it exits 0 and stays down.
Restart=on-failure
RestartSec=30

[Install]
WantedBy=multi-user.target
UNIT

# A host launched from the image reads its disk lazily from the snapshot, at
# ~116 MiB/s the first time a block is touched (measured 2026-09-25). Reading
# the warm pnpm store once, while the runner connects and the first job checks
# out, keeps that first read off the job's `pnpm install`. It waits for the
# first job container (supervisor.sh touches container-started): before that it
# took the disk from the slots' own start (FUT-8910). Type=simple, because
# multi-user.target waits for a oneshot to end, and this one may wait long.
cat > /etc/systemd/system/ci-runner-prewarm.service <<UNIT
[Unit]
Description=Read the warm pnpm store once, off the first job's critical path
ConditionPathExists=${envfile}

[Service]
Type=simple
EnvironmentFile=${envfile}
Nice=10
ExecStart=/bin/bash -c 'store="\$\${CI_RUNNER_PNPM_STORE:-/var/lib/ci-runner/pnpm-store}"; [[ -d "\$\$store" ]] || exit 0; until [[ -e "\$\${CI_RUNNER_STATE_DIR:-/run/ci-runner}/container-started" ]]; do sleep 1; done; find "\$\$store" -type f -print0 | xargs -0 -r -P 32 -n 200 cat > /dev/null'

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
# The token an earlier kit fetched to the disk. Not before this line: until the
# units above are loaded, the slots and the idle check still read it there.
[[ ! -f /etc/ci-runner/token.env ]] || shred -u /etc/ci-runner/token.env

# ── image ────────────────────────────────────────────────────────────────────
# After the reload: it takes minutes and can fail, and until the units above are
# loaded a live host's slots and idle check do not read the credential in /run.
CI_RUNNER_IMAGE="${CI_RUNNER_IMAGE:-ci-runner:latest}" \
CI_RUNNER_BASE_IMAGE="${CI_RUNNER_BASE_IMAGE:-ubuntu:24.04}" \
  "$prefix/build-image.sh"

systemctl enable ci-runner-credential.service ci-runner-prewarm.service ci-runner-logs.service
# Restarting the shipper touches no job; it resumes from its saved cursor.
systemctl restart ci-runner-logs.service
systemctl enable --now ci-runner-image.timer ci-runner-idle.timer
# Running slots are DRAINED, never restarted: a restart removes the job a slot
# is running. Each finishes its job (or releases its waiting runner at once),
# exits, and systemd starts it again on the scripts just installed. The
# request is touched before new slots start, so they do not answer it.
install -d /run/ci-runner
touch /run/ci-runner/drain
for i in $(seq 1 "$slots"); do
  systemctl enable "ci-runner@${i}.service"
  systemctl is-active --quiet "ci-runner@${i}.service" || systemctl start "ci-runner@${i}.service"
done
# Shrinking: stop the slots above the new count.
for unit in $(systemctl list-units --all --plain --no-legend 'ci-runner@*.service' | awk '{print $1}'); do
  n="${unit#ci-runner@}"; n="${n%.service}"
  if (( n > slots )); then systemctl disable --now "$unit"; fi
done

echo "install: ${slots} slot(s), $( [[ "${CI_RUNNER_PIN_CPUS:-1}" != 0 ]] && echo "$(( cpus / slots )) pinned cores" || echo "${CI_RUNNER_CPUS:-shared} CPU" ) / ${CI_RUNNER_MEMORY} memory / ${CI_RUNNER_DISK:-unbounded} disk each, labels '${CI_RUNNER_LABELS}' on ${CI_RUNNER_SCOPE}"
echo "install: now set the repository variable CI_RUNNER=${CI_RUNNER_LABELS%%,*}"
