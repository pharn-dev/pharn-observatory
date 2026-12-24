# pharn-observatory

The Pharn observatory service. It takes production errors as metadata and matches each one to the pull request that shipped the failing line, with the Pharn Guard verdict that pull request had.

It is a service of its own, with its own database. Its caller is pharn-api, which owns users, permissions and billing; the observatory has no user login.

**Status:** early. The server has its health endpoints and the database, and no feature yet.

## Run

You need Docker, running, and the Node version in [.nvmrc](.nvmrc). pnpm comes through corepack, at the version pinned in `package.json`:

```bash
corepack enable
pnpm install
pnpm dev
```

`pnpm dev` starts the database, applies the migrations, adds a test organization with a test project, and starts the server on port 4100. The first run also downloads the database image, and copies `.env.example` to `.env` when there is no `.env`. Then:

```bash
curl http://127.0.0.1:4100/health/ready
```

- `GET /health` answers 200 while the process runs.
- `GET /health/ready` answers 200 when the database answers within 2 seconds, and 503 when it does not.

Ctrl+C stops the server: open requests get 10 seconds to finish. The database keeps running until `pnpm db:stop`. With the database already up, `pnpm start` starts the server alone.

To leave your global commands alone, skip `corepack enable` and write `corepack pnpm` in place of `pnpm`.

### Call it with a token

Every route except the two health endpoints needs a caller token. In production pharn-api signs it; locally, `pnpm dev` runs a token issuer on port 4101 with a new key at every start. While it runs, print a token for the test organization, or for another one with permissions:

```bash
pnpm --silent dev:token
pnpm --silent dev:token org_test some:permission
```

A token is valid for 5 minutes. Send it as `Authorization: Bearer <token>`. No route needs one yet: the first arrives with the first feature. `pnpm start` runs no issuer, so with the local settings such a route answers 503 there. [Decision 0004](docs/decisions/0004-caller-token.md) describes the token.

### Variables

The server checks them when it starts. It stops with exit code 1 and names each one that is missing or not valid.

| Variable          | Required | What it is                                                                                      |
| ----------------- | -------- | ----------------------------------------------------------------------------------------------- |
| `DATABASE_URL`    | yes      | The Postgres database, as a `postgresql://` URL. `pnpm dev` migrates and seeds this one         |
| `PORT`            | no       | The port on this machine that the server listens on; 4100 by default                            |
| `NODE_ENV`        | no       | `production` (the default) or `development`, which allows local `http://` URLs in the two below |
| `CALLER_ISSUER`   | yes      | Who signs the caller tokens, as an `https://` URL equal to their `iss`                          |
| `CALLER_JWKS_URL` | yes      | The `https://` URL of the issuer's public keys                                                  |

## Database

`pnpm db:start` starts Postgres 17 in the image Supabase uses, on port 54322. `pnpm db:migrate` applies every migration in `drizzle/`, and `pnpm db:seed` adds the test organization and project; a second run of either changes nothing. `pnpm db:status` shows what is applied, and `pnpm db:stop` stops the database and keeps its data.

`pnpm dev`, `db:migrate`, `db:seed` and `db:status` refuse a database that is not on this machine, except the [hosted development database](#hosted-development-database) with the settings described there. A `DATABASE_URL` exported in your shell wins over the one in `.env`. `pnpm start` also takes a database elsewhere.

[AGENTS.md](AGENTS.md#database) has the rules for tables and migrations. A destructive migration ships the code first, then migrates.

### Hosted development database

The Supabase project `pharn-observatory-dev` in eu-west-1. It is not pharn-app's project. **It holds synthetic or fixture data only:** never a customer's data, nor a copy of another database.

CI applies the migrations after each merge to `main`, in the job "Migrate the hosted development database". The last lines of its log list every migration with its state. Until the owner steps below are done, the job only says that they are pending.

**To connect from your machine,** put the project's URL in `.env` as the commented line in `.env.example` shows, and run `pnpm start`. `pnpm dev` and the `db:*` commands refuse a hosted database, so that they cannot migrate or seed it by mistake. They run there only when these are set for that one command. Do not keep them in `.env`:

| Variable                 | What it is                                                                |
| ------------------------ | ------------------------------------------------------------------------- |
| `DEV_PROJECT_REF`        | The ref of the one project the command may use: the 20 letters in its URL |
| `PHARN_APP_PROJECT_REFS` | The refs of pharn-app's projects, one per line. The command refuses them  |

**Owner steps, once:**

1. In the Pharn organization on Supabase, create the project `pharn-observatory-dev`: region eu-west-1, Postgres 17, separate from pharn-app's project. Use letters and digits only in the password, because other characters can break the URL.
2. Switch the Data API off, leave Auth unused, and enforce SSL in the database settings. Enable no extension by hand: the first migration creates them, each in its own schema.
3. On GitHub, open the environment `dev` in the repository settings, or create it, and allow only the branch `main` to use it.
4. Add three secrets to that environment, not to the repository:
   - `DEV_DATABASE_URL`: the **session pooler** URL, port 5432, with `?sslmode=require` at the end. The direct connection needs IPv6, which GitHub's runners do not have, and the transaction pooler (6543) does not hold the migration lock.
   - `DEV_PROJECT_REF` and `PHARN_APP_PROJECT_REFS`, as in the table above.
5. Re-run the job in the newest `ci` run on `main`. Its log must show `applied` for every migration.
6. Delete the `if` block in the job's last step (`.github/workflows/ci.yml`). From then on a missing secret fails the job.

## Test

```bash
pnpm test
```

The database tests need the database above and are skipped when `DATABASE_URL` is not set. They create databases of their own on the same server and drop them.

`pnpm test:coverage` also writes `coverage/lcov.info`. [AGENTS.md](AGENTS.md) lists every command.

CI runs the checks and Pharn Guard on every pull request. [AGENTS.md](AGENTS.md#ci) says how to reproduce it.

## More

- [AGENTS.md](AGENTS.md): commands, source layout, module boundary and data rules, for people and agents
- [docs/decisions](docs/decisions/README.md): the decision log
- [CHANGELOG.md](CHANGELOG.md)
- [SECURITY.md](SECURITY.md): how to report a vulnerability

Licensed under [Apache 2.0](LICENSE).
