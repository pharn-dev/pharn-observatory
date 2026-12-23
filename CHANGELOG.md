# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Project scaffold: TypeScript on Node 24 with pnpm, the build, lint, format, typecheck and test commands, the source layout with its module boundary, and the decision log (CORE-1335).
- CI on every pull request and on `main`: format check, lint, typecheck, build, tests with coverage, and Pharn Guard with an 80% diff coverage threshold (CORE-1336).
- Weekly Dependabot updates for the npm packages (CORE-1336).
- The service's own Postgres 17 on Supabase: a local and CI database, migrations with `db:generate`, `db:migrate` and `db:status`, and the extensions pg_trgm, pg_stat_statements, pg_cron and pg_partman (CORE-1337).
- The tenant base: the `organizations` table, `tenantTable`, and queries that cannot be written without an organization id (CORE-1337).
- The HTTP server with `/health` and `/health/ready`, settings checked at start, JSON logs with a request id, and a clean stop. `pnpm dev` runs all of it with one command (CORE-1338).
- The `projects` table, and `pnpm db:seed` for a test organization with a test project (CORE-1338).
- CI applies the migrations to the hosted development database after each merge to `main`, once that project exists. `pnpm dev` and the `db:*` commands refuse any other database that is not on this machine (CORE-1339).
- Supabase's API roles can call no new function, and the record of migrations has row level security too. A test reads every table as `anon` and `authenticated` (CORE-1339).
