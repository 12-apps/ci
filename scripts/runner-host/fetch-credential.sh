#!/usr/bin/env bash
# Write this host's GitHub credential from SSM, 0600, at every boot, to memory:
# /run/ci-runner-credential, which no image of the disk can carry.
#
#   CI_RUNNER_APP_KEY_PARAMETER  the GitHub App's private key, written to
#                                CI_RUNNER_APP_KEY_FILE (app.pem there).
#                                It wins: the personal token is then not read.
#   CI_RUNNER_TOKEN_PARAMETER    a personal token, written to
#                                token.env there, for the slot units.
#
# A no-op when neither is configured (the credential is then on the disk).
# Needs the instance role to allow ssm:GetParameter on that one parameter.
set -euo pipefail
dir="${CI_RUNNER_CREDENTIAL_DIR:-/run/ci-runner-credential}" # a test seam
umask 077
mkdir -p "$dir"

read_parameter() {
  aws ssm get-parameter --region "${CI_RUNNER_REGION:?}" --with-decryption \
    --name "$1" --query Parameter.Value --output text
}

if [[ -n "${CI_RUNNER_APP_KEY_PARAMETER:-}" ]]; then
  out="${CI_RUNNER_APP_KEY_FILE:-${dir}/app.pem}"
  trap 'rm -f "${out}.tmp"' EXIT
  # Through a pipe, never `aws > file`: on a clean Ubuntu aws is a snap, and a
  # snap that writes to a file under /run writes nothing and exits 0.
  value=$(read_parameter "$CI_RUNNER_APP_KEY_PARAMETER")
  printf '%s\n' "$value" > "${out}.tmp"
  # openssl's own message is dropped: nothing about the value reaches a log.
  openssl pkey -in "${out}.tmp" -noout 2>/dev/null \
    || { echo "fetch-credential: ${CI_RUNNER_APP_KEY_PARAMETER} does not hold a private key" >&2; exit 1; }
  mv "${out}.tmp" "$out"
  rm -f "${dir}/token.env"
  exit 0
fi

[[ -n "${CI_RUNNER_TOKEN_PARAMETER:-}" ]] || exit 0
out="${dir}/token.env"
value=$(read_parameter "$CI_RUNNER_TOKEN_PARAMETER")
[[ -n "$value" ]] || { echo "fetch-credential: ${CI_RUNNER_TOKEN_PARAMETER} is empty" >&2; exit 1; }
printf 'CI_RUNNER_TOKEN=%s\n' "$value" > "${out}.tmp"
mv "${out}.tmp" "$out"
