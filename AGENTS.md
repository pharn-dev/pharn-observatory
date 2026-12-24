# pharn-observatory

The observatory service: it takes production errors as metadata and matches them to the pull request that shipped them. pharn-api is its caller. Decisions are in [docs/decisions](docs/decisions/README.md); read them before you change the stack, the contract or a data rule.

## Commands

Without a global pnpm, write `corepack pnpm` in place of `pnpm`.

| Command                              | What it does                                                          |
| ------------------------------------ | --------------------------------------------------------------------- |
| `pnpm install`                       | Install the locked dependencies                                       |
| `pnpm dev`                           | Start the database, migrate, seed and start the server (needs Docker) |
| `pnpm start`                         | Build and start the server; the database must be up                   |
| `pnpm build`                         | Compile `src` to `dist`                                               |
| `pnpm lint`                          | ESLint, the module boundary included; a warning fails                 |
| `pnpm format`                        | Rewrite files with Prettier                                           |
| `pnpm format:check`                  | Fail on a file Prettier would change                                  |
| `pnpm typecheck`                     | Check the types of `src`, `test` and the Vitest config                |
| `pnpm test`                          | Run the tests once                                                    |
| `pnpm test:coverage`                 | Run the tests and write `coverage/lcov.info`                          |
| `pnpm db:start`                      | Start the local database (needs Docker)                               |
| `pnpm db:stop`                       | Stop it and keep its data; add `--no-backup` to delete the data       |
| `pnpm db:generate --name <name>`     | Write a migration for what changed in `src/storage/schema`            |
| `pnpm db:migrate`                    | Apply every pending migration to `DATABASE_URL`                       |
| `pnpm db:seed [file]`                | Add the test organization and project, and landed changes of a file   |
| `pnpm db:status`                     | List each migration and its state; fail unless all are applied        |
| `pnpm dev:token`                     | Print a token of the issuer that `pnpm dev` started                   |
| `pnpm log:check`                     | Send one line to the hosted log service; needs `LOG_TOKEN`            |
| `node scripts/check-action-pins.mjs` | Fail on a GitHub Action that is not pinned to a commit SHA            |

Before you open a pull request, run build, lint, format:check, typecheck and test.

## CI

`.github/workflows/ci.yml` runs these two jobs on every pull request and on every push to `main`:

- **Check and build:** `format:check`, `lint`, `typecheck` and `build`
- **Test and Pharn Guard:** `pnpm dev` until `/health/ready` answers 200, at most 60 seconds, then `db:status`, `test:coverage` and Pharn Guard

The database tests run in CI on every pull request: the run fails when `DATABASE_URL` is missing. On your machine they are skipped without it, and Pharn Guard then sees `src/storage` as uncovered.

Pharn Guard fails a pull request that weakens a test, or whose changed lines in `src` are less than 80% covered (`.pharn/ci.yml`). On `main` it only reports.

To reproduce it, commit your work (Pharn Guard reads commits, not uncommitted edits), run the commands of both jobs, then:

```bash
git fetch origin main
npx pharn-guard@<version> check --base origin/main --test-integrity block
```

`<version>` is the one beside the `pharn-dev/pharn-guard` pin in `ci.yml`.

The names of the first two jobs of `ci.yml` are required checks: rename one only together with `.github/rulesets/main.json`.

A third job, **Migrate the hosted development database**, runs only on `main`, after the other two. It is not a required check.

`.github/workflows/hosted-logs.yml` sends one log line to the hosted service on every push to `main`. It gets a secret, so it never runs on a pull request.

## Module boundary

| Layer         | Holds                                                  | May import                  |
| ------------- | ------------------------------------------------------ | --------------------------- |
| `src/api`     | HTTP routes, caller verification, request validation   | `src/domain`, `src/storage` |
| `src/domain`  | The product's rules and types, with no input or output | itself only                 |
| `src/storage` | The database client, the migration runner and queries  | `src/domain`                |

- `pnpm lint` enforces the table for relative imports of every kind, and `test/layer-boundary.test.ts` tests that rule. An import in a layer is a package name or a relative path with `..` only at its start; the rule refuses any other spelling.
- The database library is used only in `src/storage`, and only `database.ts` and `migrations.ts` there open a connection. The same rule enforces both.
- The HTTP framework is used only in `src/api`. The same rule enforces it.
- The token library `jose` is used only in `src/api/caller-token.ts`, and Hono's own token modules (`hono/jwt`, `hono/jwk`, `hono/bearer-auth`, `hono/utils/jwt`) nowhere. The same rule enforces both.
- The files directly under `src` put the layers together: `config.ts` reads the environment, `server.ts` starts and stops the service, `main.ts` is the process.
- No layer imports a file directly under `src`, or one outside it. The same rule refuses both.
- `dev/` holds the local token issuer, for `pnpm dev` and the tests. It is not part of the build, and `src` never imports it.

## Server

- **Routes:** register every route in `createApp` (`src/api/app.ts`) and nowhere else.
- **Auth:** every route starts with exactly one declaration of `src/api/auth.ts`. `createApp` throws on a route without one, so neither the tests nor the server start. A nested app with its own `onError` is refused too: its handler would answer in place of the fixed refusals.
  - `callerToken`: needs a verified token ([decision 0004](docs/decisions/0004-caller-token.md)). Use this one.
  - `publicRoute`: open to anyone. Only `/health` and `/health/ready`, and a test keeps it so.
  - `ingestKey`: needs an SDK's ingest key, within its limits ([decision 0006](docs/decisions/0006-production-errors.md)). Only for the intake. Its handler takes the organization, the repository and the environment from `c.var.ingestKey`, never from the request.
  - `internal`: needs a verified internal token, for a call that pharn-api makes on its own and for no user ([decision 0007](docs/decisions/0007-landed-changes.md)). It has no permissions.
- **Organization:** a handler takes it from `c.var.caller.organizationId`, after `ingestKey` from `c.var.ingestKey.organizationId`, or after `internal` from `c.var.internal.organizationId`, and nowhere else. In `src/api` outside `caller-token.ts`, lint refuses every import of `src/domain/organization-id.ts` (a parameter has the type `Caller["organizationId"]`) and every assertion or type argument that names `Caller` or `InternalCaller`. It goes by names, so `as never`, an alias of the type or a helper in another layer gets past it: write none. When the URL or the body names one too, pass it to `requireOwnOrganization`, which answers 403 for another. `requirePermission(name)` goes after `callerToken`.
- **Refusals:** throw a `Refusal`. Its body is fixed, and its `code` goes to the log, so it never holds text of the token. The intake throws an `IntakeRefusal`: released SDKs know its bodies, so never change one. `src/api/production-errors.v1.json` is Phargus's file: change it there first.
- **After the answer:** work that a request leaves behind goes through `Background` (`src/api/background.ts`), which runs one match at a time and ends at a stop. Start no other promise that outlives its request.
- **Variables:** add a new one to `VARIABLES` (`src/config.ts`), `.env.example` and the table in `README.md`. A message about it names the variable, never its value.
- **Crashes:** `src/crash.ts` logs an error that nothing caught as one `crashed` line on stderr, sends it to the hosted service and exits with 1. Add no other `uncaughtException` handler.
- **Logs:** log only through the `Logger` of `src/domain/log.ts`. A line holds only the fields listed there, and none may carry what the list below names. Never log or print an error itself: use `describeError`.
- **Redaction:** `src/domain/redact.ts` decides what a line may hold, on stdout and in the hosted service. A new event or field goes there, a field with a check of its value. Nothing is logged outside the `Logger`: no `console`, no other use of `src/log-transport.ts`, and no write to stdout or stderr, except the settings to fix when the server cannot start.
- **Tests:** `testApi(url)` and `createTestApi()` (`test/api/support/test-api.ts`) call the API inside the test process, without a port or a server; the second also makes a new, migrated database. Both accept the tokens of the `startIssuer()` (`dev/issuer.ts`) they are given. `test/main.test.ts` covers the real process.

```ts
app.get("/things", callerToken, requirePermission("things:read"), async (c) =>
  c.json(await database.forOrganization(c.var.caller.organizationId).select(things)),
);
```

## Database

The service has its own Postgres 17 on Supabase. [Decision 0002](docs/decisions/0002-postgres-on-supabase.md) has the version, the extensions and the reasons.

**Tables and queries**

- Define a table that holds an organization's rows with `tenantTable` (`src/storage/schema/tenant-table.ts`). It adds the non-null, indexed `organization_id` and row level security. Export the table from `src/storage/schema/index.ts`.
- `test/storage/table-conventions.test.ts` fails on any other table that is not in its allow-list.
- Query through `Database.forOrganization(organizationId)`. When a query needs more than it offers, such as a join, add a method there that applies the organization filter. Its SQL can be in a file of its own beside `database.ts`, which then calls it with the organization id.
- Two things run without an organization, and nothing else may: `Database.admitIngestKey`, which finds the organization of an ingest key, and the hourly job `purge_expired_errors` in the database.
- What makes a match, takes one back or decides from its answer whether to make another runs in a transaction that starts with `lockOrganization`, as `matchError`, `recordLandedChange` and `findErrorsToMatch` do. What deletes landed changes locks the same row before its first delete, as `purge_expired_errors` does. Without the lock, a match can miss a landed change, a report or a deletion that comes meanwhile.
- Do not log a Drizzle error as it is: its message holds the query's parameters. Nor a connection error: it names the host. `failureReason` in `src/storage/migrations.ts` returns what may be printed.

**Migrations**

- Migrations are the SQL files in `drizzle/`. Change the schema in code, run `pnpm db:generate --name <name>`, and commit the SQL with `drizzle/meta`. For SQL that Drizzle does not model, add `--custom`.
- Never edit a migration that is on `main`: `db:migrate` refuses one that changed after it was applied.
- `db:migrate` also refuses a migration older than the newest applied one. If `main` gained a migration while yours was open, delete yours (its SQL, snapshot and journal entry) and generate it again.
- **A destructive migration (a drop, a rename, a narrower type) ships the code first, then migrates.** First release code that no longer uses the object, then migrate in a later pull request. An additive migration goes the other way: migrate, then release the code that needs it.
- `pnpm dev` and the `db:*` commands refuse a database that is not on this machine (`src/storage/target.ts`). [README.md](README.md#hosted-development-database) has the exception for the hosted development project, which holds synthetic or fixture data only.
- `db:migrate` prints what Postgres said only for SQLSTATE class 42, and a code for the rest. Give a `RAISE EXCEPTION` a code of that class with `USING ERRCODE`, and put no value in its text.
- pg_cron exists only in the database `postgres`, not in the test databases. A migration that schedules a job must first check that the extension is there.

**Tests**

- `createTestDatabase()` (`test/storage/support/test-database.ts`) gives a test file a new, migrated database. Drop it in `afterAll`. It refuses a server on another machine, and a `DATABASE_URL` with a query or a fragment.
- Supabase's API roles `anon`, `authenticated` and `service_role` get nothing: every table has row level security and no grant to them. For a new table, add a row in `beforeAll` of `test/storage/api-roles.test.ts`, which reads every table as `anon` and `authenticated`.

## Data rules

**Metadata only.** The service stores where an error happened and how often, never the content around it.

### Never stored

The service never stores and never logs, from any source:

- error message
- raw stack text
- variable values
- request path
- request query
- headers
- bodies
- cookies
- user ids
- session ids
- IP addresses
- host names
- environment values
- absolute paths
- source code
- source maps

This is the list of the product decision of 2026-12-06, upheld by decision D6 of 2026-12-14. `src/domain/never-stored.ts` holds the same list, and a test keeps the two equal. Storing any content, even as an opt-in, needs its own entry in `docs/decisions/` first.

### Organization

Every query filters by organization id. A storage function takes the organization id as an argument, and there is no read across organizations. [Database](#database) names the two exceptions.

### pharn-app

This repository imports no pharn-app code and reads no pharn-app table. It has its own database, and what it needs from outside arrives through its own API. Code that moves here from pharn-app becomes this repository's own.

## Dependencies

- Every version is exact, with no `^` or `~`. `pnpm add` saves it that way (`pnpm-workspace.yaml`).
- After a Supabase CLI update, check that `major_version` in `supabase/config.toml` is still that of the hosted project.
- TypeScript stays on 6.0.x until typescript-eslint supports a newer one. Then also remove its `ignore` entry in `.github/dependabot.yml`.
- pnpm fails the install when a dependency has an install script nobody reviewed. Read the script before you allow it.

## Repository rules

- All text is in English.
- Formatting belongs to Prettier. Add no formatting rule to ESLint.
- Add a line under Unreleased in `CHANGELOG.md` for a change a reader of the project would notice.
- Do not edit `scripts/check-action-pins.mjs` here: it stays identical to the copy in pharn-loop. The rulesets and security workflows in `.github` change only in a pull request about them.
