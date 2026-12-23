# pharn-observatory

The observatory service: it takes production errors as metadata and matches them to the pull request that shipped them. pharn-api is its caller. Decisions are in [docs/decisions](docs/decisions/README.md); read them before you change the stack, the contract or a data rule.

## Commands

Without a global pnpm, write `corepack pnpm` in place of `pnpm`.

| Command                              | What it does                                                    |
| ------------------------------------ | --------------------------------------------------------------- |
| `pnpm install`                       | Install the locked dependencies                                 |
| `pnpm build`                         | Compile `src` to `dist`                                         |
| `pnpm lint`                          | ESLint, the module boundary included; a warning fails           |
| `pnpm format`                        | Rewrite files with Prettier                                     |
| `pnpm format:check`                  | Fail on a file Prettier would change                            |
| `pnpm typecheck`                     | Check the types of `src`, `test` and the Vitest config          |
| `pnpm test`                          | Run the tests once                                              |
| `pnpm test:coverage`                 | Run the tests and write `coverage/lcov.info`                    |
| `pnpm db:start`                      | Start the local database (needs Docker)                         |
| `pnpm db:stop`                       | Stop it and keep its data; add `--no-backup` to delete the data |
| `pnpm db:generate --name <name>`     | Write a migration for what changed in `src/storage/schema`      |
| `pnpm db:migrate`                    | Apply every pending migration to `DATABASE_URL`                 |
| `pnpm db:status`                     | List each migration and its state; fail unless all are applied  |
| `node scripts/check-action-pins.mjs` | Fail on a GitHub Action that is not pinned to a commit SHA      |

Before you open a pull request, run build, lint, format:check, typecheck and test.

## CI

`.github/workflows/ci.yml` runs on every pull request and on every push to `main`, as two jobs:

- **Check and build:** `format:check`, `lint`, `typecheck` and `build`
- **Test and Pharn Guard:** `db:start`, `db:migrate`, `db:status` and `test:coverage`, then Pharn Guard

The database tests run in CI on every pull request: the run fails when `DATABASE_URL` is missing. On your machine they are skipped without it, and Pharn Guard then sees `src/storage` as uncovered.

Pharn Guard fails a pull request that weakens a test, or whose changed lines in `src` are less than 80% covered (`.pharn/ci.yml`). On `main` it only reports.

To reproduce it, commit your work (Pharn Guard reads commits, not uncommitted edits), run the commands of both jobs, then:

```bash
git fetch origin main
npx pharn-guard@<version> check --base origin/main --test-integrity block
```

`<version>` is the one beside the `pharn-dev/pharn-guard` pin in `ci.yml`.

The job names are required checks: rename one only together with `.github/rulesets/main.json`.

## Module boundary

| Layer         | Holds                                                  | May import                  |
| ------------- | ------------------------------------------------------ | --------------------------- |
| `src/api`     | HTTP routes, caller verification, request validation   | `src/domain`, `src/storage` |
| `src/domain`  | The product's rules and types, with no input or output | itself only                 |
| `src/storage` | The database client, the migration runner and queries  | `src/domain`                |

- `pnpm lint` enforces the table for relative imports of every kind, and `test/layer-boundary.test.ts` tests that rule. An import in a layer is a package name or a relative path with `..` only at its start; the rule refuses any other spelling.
- The database library is used only in `src/storage`, and only `database.ts` and `migrations.ts` there open a connection. The same rule enforces both.
- The HTTP framework is used only in `src/api`. Add it to `PACKAGE_RULES` in `eslint.config.js` with the package.
- No layer imports a file directly under `src`, or one outside it. The same rule refuses both.

## Database

The service has its own Postgres 17 on Supabase. [Decision 0002](docs/decisions/0002-postgres-on-supabase.md) has the version, the extensions and the reasons.

**Tables and queries**

- Define a table that holds an organization's rows with `tenantTable` (`src/storage/schema/tenant-table.ts`). It adds the non-null, indexed `organization_id` and row level security. Export the table from `src/storage/schema/index.ts`.
- `test/storage/table-conventions.test.ts` fails on any other table that is not in its allow-list.
- Query through `Database.forOrganization(organizationId)`. When a query needs more than it offers, such as a join, add a method there that applies the organization filter.
- Do not log a Drizzle error as it is: its message holds the query's parameters. Nor a connection error: it names the host. `failureReason` in `src/storage/migrations.ts` returns what may be printed.

**Migrations**

- Migrations are the SQL files in `drizzle/`. Change the schema in code, run `pnpm db:generate --name <name>`, and commit the SQL with `drizzle/meta`. For SQL that Drizzle does not model, add `--custom`.
- Never edit a migration that is on `main`: `db:migrate` refuses one that changed after it was applied.
- `db:migrate` also refuses a migration older than the newest applied one. If `main` gained a migration while yours was open, delete yours (its SQL, snapshot and journal entry) and generate it again.
- **A destructive migration (a drop, a rename, a narrower type) ships the code first, then migrates.** First release code that no longer uses the object, then migrate in a later pull request. An additive migration goes the other way: migrate, then release the code that needs it.
- `db:migrate` prints what Postgres said only for SQLSTATE class 42, and a code for the rest. Give a `RAISE EXCEPTION` a code of that class with `USING ERRCODE`, and put no value in its text.
- pg_cron exists only in the database `postgres`, not in the test databases. A migration that schedules a job must first check that the extension is there.

**Tests**

- `createTestDatabase()` (`test/storage/support/test-database.ts`) gives a test file a new, migrated database. Drop it in `afterAll`. It refuses a server on another machine, and a `DATABASE_URL` with a query or a fragment.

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

Every query filters by organization id. A storage function takes the organization id as an argument, and there is no read across organizations.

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
