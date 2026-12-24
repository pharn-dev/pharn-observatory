# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Project scaffold: TypeScript on Node 24 with pnpm, the build, lint, format, typecheck and test commands, the source layout with its module boundary, and the decision log (CORE-1335).
- CI on every pull request and on `main`: format check, lint, typecheck, build, tests with coverage, and Pharn Guard with an 80% diff coverage threshold (CORE-1336).
- Weekly Dependabot updates for the npm packages (CORE-1336).
- The service's own Postgres 17 on Supabase: a local and CI database, migrations with `db:generate`, `db:migrate` and `db:status`, and the extensions pg_trgm, pg_stat_statements, pg_cron and pg_partman (CORE-1337).
- The tenant base: the `organizations` table, `tenantTable`, and queries that cannot be written without an organization id (CORE-1337).
- The HTTP server with `/health` and `/health/ready`, settings checked at start, JSON logs with a request id, and a clean stop. An error outside a request ends it with one log line and exit code 1. `pnpm dev` runs all of it with one command (CORE-1338).
- `pnpm dev`, `db:migrate`, `db:seed` and `db:status` refuse a database that is not on this machine (CORE-1338).
- The `projects` table, and `pnpm db:seed` for a test organization with a test project (CORE-1338).
- CI applies the migrations to the hosted development database after each merge to `main`, once that project exists. It is the one database not on this machine that the `db:*` commands accept, and only with the refs that tell it from pharn-app's projects (CORE-1339).
- Row level security on the record of migrations too, and a test that reads every table as `anon` and `authenticated` (CORE-1339).
- Every route declares who may call it, and the service does not start with one that does not. A caller token of pharn-api is verified against its key set, and decides the organization that a route reads. `pnpm dev` runs a local token issuer, and `pnpm dev:token` prints a token. An existing `.env` needs `NODE_ENV`, `CALLER_ISSUER` and `CALLER_JWKS_URL` from `.env.example` (CORE-1340).
- The service's logs also go to a hosted log service in the EU once `LOG_TOKEN` is set: Axiom, or Better Stack by settings alone. Every line is redacted first, and an error that nothing catches is logged without its message or stack before the service exits (CORE-1341).
- Production errors, moved from pharn-app: `POST /api/v1/errors` takes what Phargus sends, with the same ingest keys, body and answers as before, and with limits for each key and each organization. pharn-api reads the errors at `/v1/error-groups` and manages the keys at `/v1/ingest-keys`. An hourly job deletes errors that are older than the history of the organization's plan. The match with a pull request stays `pending` until landed changes arrive (CORE-1295).
- Landed changes: pharn-api sends each push to a default branch to `POST /v1/landed-changes`, and each open pull request that names an incident to `POST /v1/fix-pull-requests`, with a token for its own calls. Errors are now matched with the pull request that added their line, after each report and again when a change arrives late. `pnpm db:seed <file>` loads landed changes from a JSON file (CORE-1307).
