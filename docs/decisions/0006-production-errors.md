# 0006: Production errors, ingest keys and their limits

- **Status:** accepted
- **Date:** 2026-12-24
- **Decided by:** the owner's delegate. The owner can overrule any point.
- **Issue:** CORE-1295. pharn-api's side is CORE-1296, and the data for the match is CORE-1307.

## Context

[0001](0001-service-stack-and-contract.md) has the answers of CORE-1302: the stack, that this service owns the ingest keys, and that pharn-api pushes landed changes, plans and erasure. With CORE-1295 the production errors move here from pharn-app, as a copy that becomes this repository's own. This entry records what 0001 left open.

## Decision: the intake

1. `POST /api/v1/errors` keeps pharn-app's path, body, statuses and `{ "code": ... }` bodies, so that a released Phargus works without an update. pharn-api keeps the public address and forwards the call. Every other route answers `{ "error": ... }`.
2. The body is checked with Phargus's own schema file, byte for byte (`src/api/production-errors.v1.json`). A body with a field outside it is refused with 422: nothing is stripped and nothing of it is stored. Request counts (`traffic`) are checked and not stored.
3. The organization, the repository and the environment come from the key. The body has no field for them.
4. Phargus gives up after 10 seconds and sends again, so a later success would count twice. The check of the key and the limits therefore takes at most 2 seconds. The write takes at most 5. Its commit must begin within about 4, the wait for a database connection included, and a statement may take 3. The last second is for the answer. Then the call gets 503.
5. The time in which the body arrives has no limit here. A caller that gives up while it sends closes the connection, so its body never ends and nothing is written.

| Status | `code`                                   | When                                                         |
| ------ | ---------------------------------------- | ------------------------------------------------------------ |
| 200    | none: `{ errors, commits }`              | Stored                                                       |
| 400    | `body_invalid`                           | Not JSON                                                     |
| 401    | `key_invalid`                            | No key, or one that is unknown or revoked                    |
| 413    | `too_large`                              | Over 1 MiB                                                   |
| 422    | `payload_invalid`, `field` and `problem` | Not what the schema allows                                   |
| 429    | `rate_limited`, `workspace_rate_limited` | Over the limit of the key or the organization: `Retry-After` |
| 503    | `unavailable`, `write_failed`            | The key and limits could not be checked, or the write failed |

## Decision: ingest keys

1. **Format:** pharn-app's, unchanged: `pharn_ik_` and 32 random bytes in base64url. Only the SHA-256 in lower-case hex and the first 8 random characters are stored, so a row can be copied from pharn-app and its key keeps working.
2. **Routes:** pharn-api lists, creates and revokes keys through this service, with the permission `ingest:manage`. pharn-api checks that the repository belongs to the organization, asks the person to confirm, and writes the activity log. The user who made a key is not stored here.
3. **At most 50 live keys** in an organization. A creation locks the organization's row before it counts.
4. **The lookup:** a key is found by its hash before any organization is known. `Database.admitIngestKey` is the only query like that. It takes a hash that only `hashIngestKey` makes, returns one key's owner, and writes only rows of that organization.

## Decision: limits

1. 300 requests a minute for a key and 600 for an organization, both checked before the body is read. When the database does not answer within 2 seconds, the call gets 503.
2. The counters are rows in Postgres, one for each key and each organization. The window slides: this minute's count plus the part of the last minute's that is less than 60 seconds ago. A request that either limit refuses is counted for neither.
3. The key lookup and both limits are one statement. The requests that are under way during the very first one of an organization are not held to its limit, because there is no counter to lock yet.

## Decision: retention

1. `organizations.plan_id` holds the plan, `free` by default. An error is kept for 30 days after it was last seen on Free and Starter, 90 on Team, 180 on Growth and 365 on Scale. An error that is still seen loses only the commits it was not seen on for that long.
2. pg_cron calls the procedure `purge_expired_errors` every hour, at 20 minutes past. The days are in its migration and nowhere else.
3. A run has a budget of one minute and looks at the clock only after each batch. A statement that is slow or waits for a lock can take it further, and so can the deletion of old counters before the first batch. The next run goes on. A run deletes one batch of each organization that has something to delete, in a random order, and starts again until nothing is left. So an error is normally gone within about an hour after it expires, and a large organization holds up no other.

## Decision: the API for pharn-api

Every route takes a caller token ([0004](0004-caller-token.md)). An id of another organization gets the same 404 as one that does not exist.

| Route                                 | Permission      | Answer                                                      |
| ------------------------------------- | --------------- | ----------------------------------------------------------- |
| `GET /v1/error-groups`                | `errors:read`   | One page of the errors seen in the last 30 days             |
| `GET /v1/error-groups/:groupId`       | `errors:read`   | One error, with at most 100 of its commits                  |
| `GET /v1/error-groups/:groupId/match` | `errors:read`   | The `match` of that error alone                             |
| `GET /v1/ingest-keys`                 | `ingest:manage` | At most 200 keys: the live ones, then the newest revoked    |
| `POST /v1/ingest-keys`                | `ingest:manage` | 201 with the key, this once. 409 at 50 live keys            |
| `POST /v1/ingest-keys/:keyId/revoke`  | `ingest:manage` | 204. 404 when the organization has no live key with this id |

- **The list** takes `githubRepoId`, `environment` (`production`, `staging`, `other`), `match` (`matched`, `cannot-tell`, `pending`), `sort` (`newest`, `count`) and `page` (1 to 200, of 50 errors). Any other parameter gets 400. It answers `items`, `total` (which stops at 10,000: `totalCapped`), `page`, `pageSize`, `repositories` and `anyStored`.
- **A new key** takes `{ githubRepoId, environment }`.
- **A match** is `pending`, `cannot-tell` with an `outcome`, or `matched` with the line, the landed commit, the pull request, its author kind, when it merged and whether the line was uncovered.
- Repository names, links and the verdict are not in the answers: pharn-api has them.

## Decision: the match

The pure match, the rule for when to compute it again, its columns and its place in the API are here. Nothing computes it yet, because there are no landed changes, so every error is `pending`: an answer such as "commit unknown" would be wrong. CORE-1307 adds three things:

- a reader that makes a `MatchInput` (`src/domain/production-errors/match.ts`) from its tables
- a call for the `errorIds` that `recordErrors` returns, after the intake has answered
- the write of the `match_*` columns of `production_errors`

## Reasons

- **Postgres for the limits:** counters in memory would multiply the limit by the number of instances. Redis would be one more service, and the key lookup needs the database anyway.
- **ajv for the body:** a second description of the schema could accept or refuse something else than Phargus's own.
- **GitHub's repository id, without a table:** keys and landed changes both carry it, and pharn-api knows the repositories. `projects` has no link to one yet.
- **pg_cron for the purge:** it runs once however many instances there are, and no row leaves the database.
- **A purge every hour with a time budget, not one long run a day:** Supabase cancels a statement of `postgres` after 2 minutes, and a procedure is one statement however often it commits. A cancelled daily run would leave out the same organizations every day.
- **An index on the organization and `last_seen_at`:** the time is checked only between batches, so a batch must be short whatever an organization has stored.

## Consequences

- **Until pharn-api pushes plans, every organization is on Free.** A paid organization's plan must arrive before its errors are 30 days old, or they are deleted.
- Erasure, and the end of all keys of a repository that leaves an organization, need the calls from pharn-api that CORE-1307 opens. Until then pharn-api can list the keys and revoke each.
- A call with an unknown key costs one indexed lookup and counts for no limit. The limit for each client address stays in pharn-api, in front of this service.
- A purge that fails shows only in `cron.job_run_details`. One that stops because its time is up counts there as succeeded.
- The purge has a budget of about 24 minutes a day, checked only between batches. When more expires than it can delete in that time, such as after a large organization moves to a smaller plan, the rest stays longer than the plan says.
- Every report moves `last_seen_at`, which is now indexed, so each write of the intake also writes to every index of the row.
- A report can still count twice when it is committed but Phargus does not get the answer in time: the connection broke in that moment, the commit and the network took more than about a second, or the body alone took more than about 3 seconds. Only an id for each report would prevent that, and the body has no field for one.
- The schema limits every text to the pattern of a name or a path. A secret that an application puts in the name of a class or a function would still pass.
