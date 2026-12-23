# pharn-observatory

The Pharn observatory service. It takes production errors as metadata and matches each one to the pull request that shipped the failing line, with the Pharn Guard verdict that pull request had.

It is a service of its own, with its own database. Its caller is pharn-api, which owns users, permissions and billing; the observatory has no user login.

**Status:** early. The repository holds the project scaffold and the database, and no feature yet.

## Setup

You need the Node version in [.nvmrc](.nvmrc). pnpm comes through corepack, at the version pinned in `package.json`:

```bash
corepack enable
pnpm install
```

To leave your global commands alone, skip `corepack enable` and write `corepack pnpm` in place of `pnpm`.

## Database

You need Docker, running. The Supabase CLI comes with `pnpm install`.

```bash
cp .env.example .env
pnpm db:start
pnpm db:migrate
```

`pnpm db:start` starts Postgres 17 in the image Supabase uses, on port 54322. `pnpm db:migrate` applies every migration in `drizzle/`; a second run changes nothing. `pnpm db:status` shows what is applied, and `pnpm db:stop` stops the database and keeps its data.

[AGENTS.md](AGENTS.md#database) has the rules for tables and migrations. A destructive migration ships the code first, then migrates.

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
