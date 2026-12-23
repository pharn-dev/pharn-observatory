# 0003: The hosted development database

- **Status:** accepted
- **Date:** 2026-12-23
- **Decided by:** the owner's delegate. The owner can overrule any point.
- **Issue:** CORE-1339

## Context

[0001](0001-service-stack-and-contract.md) gives the service a Supabase project of its own, and [0002](0002-postgres-on-supabase.md) fixes its version, extensions and migrations. This entry covers the first hosted project, for development. The owner creates it: [README.md](../../README.md#hosted-development-database) has the steps.

## Decision

1. **Project:** `pharn-observatory-dev`, in eu-west-1 on Postgres 17, in the Pharn organization. It holds synthetic or fixture data only.
2. **Isolation from pharn-app:** the commands that migrate or seed refuse every database that is not on this machine. The exception is the one project that `DEV_PROJECT_REF` names, and only when `PHARN_APP_PROJECT_REFS` is set and does not list it.
3. **The driver decides what a URL means:** the check reads the host, port and user from the Postgres driver itself, not from a URL parser.
4. **Supabase's API roles get nothing:** row level security on every table, no policy, no grant, and no right to call a new function. The Data API stays off.
5. **CI applies the migrations:** a job in `ci.yml` runs on a push to `main`, after the checks, one run at a time and never cancelled. It ends with the state of every migration, and fails unless the database has exactly those of the commit.
6. **Connection:** the session pooler, on port 5432, with TLS.
7. **Secrets:** the URL and both lists of refs are secrets of the GitHub environment `dev`, which only `main` may use. Only the step that migrates gets them.
8. **Until the project exists,** the job passes with a notice.

## Reasons

- **An expected ref and a deny list:** the ref alone would not help when both it and the URL were copied from the wrong project.
- **The driver, not `new URL`:** the two disagree on some URLs. With `?host=`, `new URL` reports this machine while the driver connects to the host in the query.
- **Session pooler:** GitHub's runners have no IPv6, which a direct connection needs. The transaction pooler does not hold the lock that keeps two runs apart.
- **Refs as secrets:** this repository and its logs are public, and a log shows the value of a variable.
- **Functions too:** the Data API offers a function in `public` as an endpoint, and one with `SECURITY DEFINER` reads past row level security.

## Consequences

- When the job of an older commit runs after a newer one, its last step fails with "applied but not in this checkout". Nothing is damaged: look at the newest run.
- A function that a role other than its owner must call needs an explicit grant.
- `sslmode=require` encrypts the connection but does not check the server's certificate. `verify-full` needs Supabase's certificate file, and is open.
- The production project, its backups and point-in-time restore come with CORE-927.
