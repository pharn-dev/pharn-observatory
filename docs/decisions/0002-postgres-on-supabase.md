# 0002: Postgres 17 on Supabase, its extensions and migrations

- **Status:** accepted
- **Date:** 2026-12-23
- **Decided by:** the owner's delegate. The owner can overrule any point.
- **Issue:** CORE-1337

## Context

[0001](0001-service-stack-and-contract.md) chose Drizzle and the service's own Postgres on Supabase. The hosted project does not exist yet (CORE-1339), so this entry fixes what the local database, CI and that project have in common.

## Decision

1. **Version:** Postgres 17, the major version a new Supabase project gets today. `supabase/config.toml` pins it, and a test checks it.
2. **Local and CI database:** `supabase db start`, which runs Supabase's own Postgres image. The CLI is a dev dependency at an exact version, and that version decides the image.
3. **Extensions**, all created by the first migration:

   | Extension          | Schema       | For                                      |
   | ------------------ | ------------ | ---------------------------------------- |
   | pg_trgm            | `extensions` | Similarity search on text                |
   | pg_stat_statements | `extensions` | Which queries cost the most              |
   | pg_cron            | `pg_catalog` | Scheduled jobs; its tables are in `cron` |
   | pg_partman         | `partman`    | Time partitions                          |

4. **pg_cron in one database only:** Postgres allows it only in the database that `cron.database_name` names, which is `postgres` on Supabase. The migration skips it in a test database, known by its name prefix, and fails in any other.
5. **pg_partman, not partitions by hand:** Supabase offers it. Its background worker is not loaded there, so pg_cron has to call `partman.run_maintenance_proc()`. That job comes with the first partitioned table.
6. **Migrations:** Drizzle writes and applies the files in `drizzle/` and records them in `drizzle.__drizzle_migrations`. Our runner adds one check first: it refuses a migration that is older than the newest applied one, or that was edited after it was applied.
7. **Tenancy:** each tenant table has a non-null, indexed `organization_id`. Storage code reaches the database only through `Database.forOrganization`, which sets the filter on every query.
8. **Supabase's API roles get nothing:** the first migration takes back the default grants on tables, sequences and functions to `anon`, `authenticated` and `service_role`, and the right of every role to execute a new function. Each table has row level security with no policy.

## Reasons

- **The runner's check:** Drizzle compares only the time of the newest applied migration. It skips an older one without a word, and it never notices an edit.
- **pg_cron fails instead of skipping:** without it no scheduled job would run, and nothing would say so.
- **Grants as well as row level security:** for a table, either one alone stops `anon` and `authenticated`, so one mistake in a later migration opens nothing. `service_role` bypasses row level security, and a function has none, so there only the grants count.
- **Tenancy in code, not in policies:** the service connects as `postgres`, which bypasses row level security. The type of `forOrganization`, the lint rule and the tests carry the rule instead.

## Consequences

- The database tests need Docker. Without `DATABASE_URL` they are skipped on a developer's machine, and CI fails.
- Each test file gets a database of its own, without pg_cron. The test of the extensions reads `postgres` itself.
- `db:migrate` holds a session lock, so it needs a direct or session-mode connection, not the transaction pooler.
- For CORE-1339: check the hosted Postgres version and extensions against this entry. If the service connects through the transaction pooler, the client needs `prepare: false`.
- A role other than the one that migrates needs a `GRANT EXECUTE` for each function it calls.
- A role that does not bypass row level security would make the policies a second line of defence. That is open.
