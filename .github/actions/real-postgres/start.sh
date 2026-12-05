#!/usr/bin/env bash
# Start a throwaway PostgreSQL from the runner's OWN binaries — no container,
# no image pull: `initdb` plus `pg_ctl start` measured at ~1 s on PostgreSQL 16.
#
# Env (set by action.yml):
#   PG_ROOT       data, socket and log directory (created; must not exist yet)
#   PG_PORT       TCP port on 127.0.0.1
#   PG_DATABASE   database to create
#   PG_LOG_ALL    "true" to log every statement with `%a|%p|` as the line prefix
#                 (suites that count a connection's statements read that file)
#   PG_VERSION    major version to install when the runner has none
#
# Writes to GITHUB_OUTPUT: url, log, bin, version, start-seconds.
set -euo pipefail

started=$(date +%s%N)

# The newest installed major wins; ubuntu-latest ships one, the fleet image
# bakes postgresql-16 in. Installing on the fly is the slow fallback, said out
# loud so a runner image that lost it is noticed rather than quietly paid for.
bin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n 1 || true)
if [ -z "$bin" ] || [ ! -x "$bin/initdb" ]; then
  echo "::warning title=real-postgres::no PostgreSQL on this runner; installing postgresql-${PG_VERSION} (the runner image should carry it)."
  sudo apt-get update -q >/dev/null
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends "postgresql-${PG_VERSION}" >/dev/null
  bin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n 1)
fi
version=$(basename "$(dirname "$bin")")

if [ -e "$PG_ROOT" ]; then
  echo "::error title=real-postgres::$PG_ROOT already exists; refusing to reuse a data directory."
  exit 1
fi
mkdir -p "$PG_ROOT"
data="$PG_ROOT/data"
sock="$PG_ROOT/sock"
log="$PG_ROOT/postgres.log"
mkdir -p "$sock"

# initdb refuses to run as root. GitHub's runners and the fleet image run jobs
# as an unprivileged user; a root job hands the directory to `postgres`.
as_owner=()
if [ "$(id -u)" = 0 ]; then
  chown -R postgres "$PG_ROOT"
  as_owner=(runuser -u postgres --)
fi

"${as_owner[@]}" "$bin/initdb" -D "$data" -U app --auth=trust --encoding=UTF8 --locale=C.UTF-8 >/dev/null

# A test database: durability buys nothing here, and the three switches below
# are what keep a migration replay or a restore off the disk's critical path.
# pg_ctl hands `-o` to a shell, so the prefix's `|` is single-quoted inside it.
opts="-p $PG_PORT -k $sock -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c full_page_writes=off"
if [ "${PG_LOG_ALL:-false}" = "true" ]; then
  opts="$opts -c log_statement=all -c 'log_line_prefix=%a|%p|'"
fi
if ! "${as_owner[@]}" "$bin/pg_ctl" -D "$data" -o "$opts" -l "$log" -w start >/dev/null; then
  echo "::error title=real-postgres::PostgreSQL did not start; its log follows."
  cat "$log" >&2 || true
  exit 1
fi
"$bin/createdb" -h 127.0.0.1 -p "$PG_PORT" -U app "$PG_DATABASE"

seconds=$(awk -v ns="$(( $(date +%s%N) - started ))" 'BEGIN { printf "%.1f", ns / 1e9 }')
url="postgresql://app@127.0.0.1:${PG_PORT}/${PG_DATABASE}"
{
  echo "url=$url"
  echo "log=$log"
  echo "bin=$bin"
  echo "version=$version"
  echo "start-seconds=$seconds"
} >> "$GITHUB_OUTPUT"
echo "[real-postgres] PostgreSQL $version up on 127.0.0.1:$PG_PORT in ${seconds}s (log: $log)"
