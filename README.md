# pharn-observatory

The Pharn observatory service. It takes production errors as metadata and matches each one to the pull request that shipped the failing line, with the Pharn Guard verdict that pull request had.

It is a service of its own, with its own database. Its caller is pharn-api, which owns users, permissions and billing; the observatory has no user login.

**Status:** early. The service stores production errors and serves them to pharn-api. It matches each one to the pull request that added its line, from the landed changes that pharn-api will send (CORE-1319).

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

Every route except the two health endpoints and the intake of errors needs a caller token. In production pharn-api signs it; locally, `pnpm dev` runs a token issuer on port 4101 with a new key at every start. While it runs, print a token for the test organization, or for another one with permissions:

```bash
pnpm --silent dev:token
pnpm --silent dev:token org_test some:permission
```

A token is valid for 5 minutes. Send it as `Authorization: Bearer <token>`. `pnpm start` runs no issuer, so with the local settings such a route answers 503 there. [Decision 0004](docs/decisions/0004-caller-token.md) describes the token.

pharn-api's own calls, such as `POST /v1/landed-changes`, need an internal token instead: `pnpm --silent dev:token --internal org_test`. [Decision 0007](docs/decisions/0007-landed-changes.md) describes it and the bodies.

### Send an error and read it back

An SDK sends errors with an ingest key, which belongs to one repository and one environment. While `pnpm dev` runs, make a key, send the fixture with it, and list what is stored:

```bash
TOKEN=$(pnpm --silent dev:token org_test ingest:manage errors:read)
INGEST=$(curl -s http://127.0.0.1:4100/v1/ingest-keys -H "Authorization: Bearer $TOKEN" \
  --json '{ "githubRepoId": 1, "environment": "other" }' | node -p 'JSON.parse(fs.readFileSync(0)).key')
curl http://127.0.0.1:4100/api/v1/errors -H "Authorization: Bearer $INGEST" --json @test/fixtures/phargus-0.4.0.json
curl "http://127.0.0.1:4100/v1/error-groups?sort=count" -H "Authorization: Bearer $TOKEN"
```

Its first error is `cannot-tell`, because the service does not know the commit yet. Load the landed changes of that repository from a file, and list the errors again: it is matched with pull request 41, which added the line before the file was renamed.

```bash
pnpm db:seed test/fixtures/landed-changes.json
```

The list has only errors seen in the last 30 days, and the fixture's are of 2026-12-06: when that is longer ago, send a copy with a newer `firstSeen` and `lastSeen`. [Decision 0006](docs/decisions/0006-production-errors.md) has every route, the limits and how long errors are kept.

### Variables

The server checks them when it starts. It stops with exit code 1 and names each one that is missing or not valid.

| Variable          | Required | What it is                                                                                      |
| ----------------- | -------- | ----------------------------------------------------------------------------------------------- |
| `DATABASE_URL`    | yes      | The Postgres database, as a `postgresql://` URL. `pnpm dev` migrates and seeds this one         |
| `PORT`            | no       | The port on this machine that the server listens on; 4100 by default                            |
| `NODE_ENV`        | no       | `production` (the default) or `development`, which allows local `http://` URLs in the two below |
| `CALLER_ISSUER`   | yes      | Who signs the caller tokens, as an `https://` URL equal to their `iss`                          |
| `CALLER_JWKS_URL` | yes      | The `https://` URL of the issuer's public keys                                                  |
| `LOG_TOKEN`       | no       | The token of the hosted log service. Without it no log line is sent                             |
| `LOG_SERVICE`     | no       | `axiom` (the default) or `better-stack`                                                         |
| `LOG_DATASET`     | no       | The Axiom dataset; `pharn-observatory` by default                                               |
| `LOG_ENDPOINT`    | no       | The host that takes the lines. Axiom's EU host by default; required for Better Stack            |
| `LOG_REGION`      | no       | `eu` states that `LOG_ENDPOINT` stores its data in the EU                                       |

## Hosted logs

The service writes its log to stdout. With a `LOG_TOKEN` it also sends each line to a hosted service in the EU: **Axiom**, in its edge deployment **EU Central 1 (AWS)**. Both get the same line, after everything on the [never-stored list](AGENTS.md#never-stored) is removed. When the hosted service is down, lines are lost and counted on stdout (`hosted logs failed`); requests do not wait. [Decision 0005](docs/decisions/0005-hosted-logs.md) has the reasons.

The setting that decides the region is **Settings > General > Edge deployment** of the Axiom organization. It is fixed when the organization is created. With a token, the service does not start with any other host of Axiom, whatever `LOG_REGION` says. For a host that is not one of Axiom, `LOG_REGION=eu` states that it is in the EU. That is a statement: the service cannot check it.

### Set it up

Only the owner can do these steps. Until then nothing is sent.

1. Create an Axiom organization with EU Central 1 as its default edge deployment, and confirm it in Settings > General > Edge deployment. On 2026-12-23 Axiom's [limits page](https://axiom.co/docs/reference/limits) listed only the US for the free Personal plan. If EU Central 1 needs a paid plan, use Better Stack (step 3) and note that here.
2. **Axiom:** create the dataset `pharn-observatory` with the shortest retention that the plan allows, at most 30 days. Then create an API token (Settings > API tokens) with Basic permissions, which can only ingest, for that dataset alone.
3. **Better Stack instead:** create a log source with the data region Europe, which cannot be changed later, and the shortest retention. Its page has the source token and the ingesting host.
4. In this repository, open Settings > Environments > `dev`, and create it if it is missing. Allow only the branch `main`. Add the secret `LOG_TOKEN`. For Better Stack also add the secret `LOG_ENDPOINT` (`https://` and the ingesting host) and the variables `LOG_SERVICE` = `better-stack` and `LOG_REGION` = `eu`.
5. Give the dev environment of the service the same variables, once it is deployed.

### Check that a line arrives

Each push to `main` sends one line, `log check` (the workflow `hosted-logs`; run it again from the Actions tab). Its step prints the line. Search the hosted service for its `requestId`: it must be there within 1 minute. From your machine, with the settings in `.env`:

```bash
pnpm log:check
```

### Volume

**Not measured yet:** the hosted service does not exist. Once the dev environment has sent logs for a week, read the ingested volume of the last 7 days from the usage page of the service, and write it here with the date. A month is about 4.3 times that. It must stay inside the free plan: on 2026-12-20 that was 500 GB loaded a month and 25 GB stored for Axiom, and 3 GB kept for 3 days for Better Stack.

| Week           | Lines | Volume | Per month |
| -------------- | ----- | ------ | --------- |
| to be measured |       |        |           |

## Database

`pnpm db:start` starts Postgres 17 in the image Supabase uses, on port 54322. `pnpm db:migrate` applies every migration in `drizzle/`, and `pnpm db:seed` adds the test organization and project, with the landed changes of a JSON file when you name one; a second run of either changes nothing. `pnpm db:status` shows what is applied, and `pnpm db:stop` stops the database and keeps its data.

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
