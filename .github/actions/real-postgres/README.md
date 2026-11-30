# real-postgres

The integration tests that need a **real PostgreSQL** — several connections
racing for one lock — cannot run on PGlite, an in-process database with one
connection: there they only skip, green. This action gives them a job of their
own, planned by the integration lane's own selection (FUT-5902).

It is wired into `monorepo-tests.yml` behind `integration-postgres-tests`
(off by default); a caller normally never uses it directly.

## `split` — in the integration plan job

Right after the selection (`affected-plan`), before skip-green and the timing
ledger: moves the selected tests whose name ends in one of `suffixes` (e.g.
`.postgres.integration.test.ts`) out of the plan and writes them to `out`. Reasons and skip-green input hashes follow their test.

- The PGlite legs never receive a file that would only skip there (a skip
  recorded as green would later filter it out of the selection, and a one-leg
  lane whose only file skips trips the zero-test guard).
- The real-PostgreSQL job runs exactly what the lane chose: the
  whole-inventory refusal already judged the full list, so a change that
  reaches every race contract is fine as long as it does not reach the whole
  integration inventory.
- An empty or too-broad suffix (fewer than two dots) fails the plan job. No
  regular expression is ever built from an input.

Outputs: `count`, `rest-count`, `rest-shard-total`.

## `start` — in the real-PostgreSQL job

1. PostgreSQL from the runner's binaries (`/usr/lib/postgresql/<major>/bin`):
   `initdb` + `pg_ctl start`, ~1 s, no container. ubuntu-latest carries it; the
   fleet image bakes `postgresql-16` in. A runner without it installs it, with
   a warning — the slow path.
2. `fsync`, `synchronous_commit` and `full_page_writes` off: a test database.
3. With `log-env`, every statement is logged with `%a|%p|` as the line prefix,
   and the file's path is exported under that name.
4. The schema: a `pg_dump` of the migrated database, cached under the
   PostgreSQL major, `hashFiles(migrations-glob)` and the migrate command. A hit restores it (~1 s);
   a miss runs `migrate-command` with `DATABASE_URL` (and `url-env`) set, dumps, and saves.
5. The URL is exported under `url-env` (default `DATABASE_URL`).

The server is never stopped: on hosted runners and on the fleet, every job
gets a fresh machine or container. A long-lived self-hosted runner that reuses
the machine would find the port (`55433` by default) still taken; pass `port`.

The job summary carries the start and schema seconds and whether the dump came
from the cache.

Measured 2026-11-30 on a local PostgreSQL 16 with future-pay's 855 migrations:
start 0.7 s; `prisma:deploy` 8.5 s; dump 0.5 s; restore 1.0 s.
