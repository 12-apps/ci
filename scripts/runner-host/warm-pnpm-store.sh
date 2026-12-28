#!/usr/bin/env bash
# Fill the host's shared pnpm store before the host is imaged.
#
#   sudo ./warm-pnpm-store.sh packages.txt [store-dir]
#
# packages.txt is pnpm-store-packages.mjs's output for the lockfile(s) the
# fleet's jobs install. The store is written from inside the job image, so it
# holds exactly what that image's pnpm reads, and handed to the image's
# `runner` user. supervisor.sh mounts it into every job container at
# /opt/pnpm-store (CI_RUNNER_PNPM_STORE); a job's `pnpm install` then links
# from local disk and fetches only what changed since the image was made.
#
# Two pnpm majors read it, each in its own folder (FUT-9348): PNPM_VERSION
# (default 10) fills v10, then PNPM_12_VERSION fills v11 from the same list. A
# file has the same name and bytes in both, so v11 starts as hard links to v10's
# files: pnpm 12 finds them there, and writes only its index and what v10 lacks.
# It downloads the packages again to do so.
#
# PNPM_12_VERSION is exact: the `packageManager` pin future-pay moves to pnpm 12
# with (FUT-9328). Nothing moves it here after that: a later pnpm that keeps its
# store in v11 reads what this one writes, so it changes only when the pin moves
# to a pnpm with another store folder.
set -euo pipefail
list="${1:?usage: warm-pnpm-store.sh packages.txt [store-dir]}"
store="${2:-/var/lib/ci-runner/pnpm-store}"
image="${CI_RUNNER_IMAGE:-ci-runner:latest}"
pnpm_version="${PNPM_VERSION:-10}"
pnpm_12_version="${PNPM_12_VERSION:-12.31.0}"

mkdir -p "$store"
started=$(date +%s)
fill() { # <pnpm version>
  docker run --rm --entrypoint bash \
    --volume "$(realpath "$list"):/tmp/packages.txt:ro" --volume "${store}:/opt/pnpm-store" \
    "$image" -c "xargs -a /tmp/packages.txt -n 100 npx -y pnpm@${1} store add --store-dir /opt/pnpm-store >/dev/null"
}
fill "$pnpm_version"
if [[ -d "$store/v10/files" ]]; then
  mkdir -p "$store/v11/files"
  # -f: on a store an earlier image filled, a file v11 has of its own becomes
  # v10's too.
  cp -alf "$store/v10/files/." "$store/v11/files/"
fi
# Without v11 every pnpm 12 job downloads every package, in silence. So this
# stops prepare-golden.sh, and with it the refresh, before an image is made.
if ! fill "$pnpm_12_version" || [[ ! -s "$store/v11/index.db" ]]; then
  echo "warm-pnpm-store: pnpm ${pnpm_12_version} did not fill ${store}/v11; stopping, so no image is made without it" >&2
  exit 1
fi
owner=$(docker run --rm --entrypoint id "$image" -u runner):$(docker run --rm --entrypoint id "$image" -g runner)
chown -R "$owner" "$store"
# What v11 adds is the proof that it was linked: a second set of files is GBs.
v10_mb=$(du -sm "$store/v10" 2>/dev/null | cut -f1) || true
all_mb=$(du -sm "$store" | cut -f1)
echo "warm-pnpm-store: $(wc -l < "$list") packages in $(( $(date +%s) - started ))s, ${all_mb} MB at ${store}: v10 ${v10_mb:-0} MB, v11 adds $(( all_mb - ${v10_mb:-0} )) MB"
