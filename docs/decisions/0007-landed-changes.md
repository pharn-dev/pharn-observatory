# 0007: Landed changes, and the match on the service's own data

- **Status:** accepted
- **Date:** 2026-12-24
- **Decided by:** the owner's delegate. The owner can overrule any point.
- **Issue:** CORE-1307. pharn-api's sender is CORE-1319, and incidents are CORE-507.

## Context

[0001](0001-service-stack-and-contract.md) says that pharn-api pushes landed changes, and [0006](0006-production-errors.md) left the match without data. This entry fixes the token, the routes and the bodies, and it is the specification that pharn-api's sender follows. Since CORE-1307 the match is computed, and the part of 0006 that says otherwise is done.

## Decision: the internal token

pharn-api sends landed changes on its own, for no user. So these calls have a token of their own. It is the caller token of [0004](0004-caller-token.md) with three differences:

- `typ` is `internal+jwt`. Neither kind of token passes as the other.
- It has no `sub`.
- It has no `permissions`.

The issuer, the audience, the key set, the lifetime and the answers are those of 0004. `org_id` names the one organization that the call is for, and no body has a field for it. Plans and erasure will use the same token on routes of their own.

## Decision: the routes

| Route                        | Body                           | Answer                                                           |
| ---------------------------- | ------------------------------ | ---------------------------------------------------------------- |
| `POST /v1/landed-changes`    | One landed change, up to 5 MiB | 200 `{ "result": "stored" }`, or `"completed"`, or `"unchanged"` |
| `POST /v1/fix-pull-requests` | One event, up to 4 KiB         | 204                                                              |

| Status | Body                          | What pharn-api does                                           |
| ------ | ----------------------------- | ------------------------------------------------------------- |
| 400    | `{ "error": "bad_request" }`  | Does not send it again. The service's log names the field     |
| 401    | `{ "error": "unauthorized" }` | Signs a new token                                             |
| 413    | `{ "error": "too_large" }`    | Leaves out files, sets `truncated` and sends it again         |
| 503    | `{ "error": "unavailable" }`  | Sends it again later: every record can be sent more than once |

The sender waits up to 30 seconds for an answer. A backfill goes from the oldest change to the newest. Any other order gives the same answers, with more work.

## Decision: a landed change

One record is one push to the default branch. Every field is required, and one that is not listed here gets 400.

| Field          | Value                                                                                                    |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| `githubRepoId` | GitHub's id of the repository                                                                            |
| `headSha`      | The commit that landed: 40 characters of lower-case hex                                                  |
| `baseSha`      | The head of the branch before it, or `null` when it is not known                                         |
| `landedAt`     | When it landed, in ISO 8601 with a time zone                                                             |
| `pullRequest`  | `null` for a direct push, or `number`, `mergedAt`, `authorKind` and `incidentIds`                        |
| `verdict`      | Pharn Guard's verdict on the run that decided: `pass`, `warn`, `fail` or `null`                          |
| `agentHint`    | The agent that run named: 1 to 64 letters, digits, `_`, `.` and `-`, or `null`                           |
| `changes`      | `{ "files": [...], "truncated": false }` with at most 3000 files, or `null` when the run listed no files |

- **A time** (`landedAt`, `mergedAt`, and `openedAt` below) is ISO 8601 with a time zone, from 1970 to 9999 in UTC.
- **`authorKind`** is `agent`, `human` or `null`.
- **`incidentIds`** has what the `Pharn-Incident` trailers name: at most 10, each 1 to 64 letters, digits, `_` and `-`. It may be empty.
- **`truncated`** says that files are missing from the list. The match then says `list_truncated` in place of a wrong answer.

A file has these fields. The last three may be left out:

| Field            | Value                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------- |
| `path`           | Its path in the repository, at most 1024 bytes                                         |
| `status`         | `added`, `modified`, `renamed`, `deleted` or `other`                                   |
| `addedLines`     | At most 1000 ranges `[start, end]`, from 1, both ends included                         |
| `hunks`          | At most 1000 positions `[oldStart, oldLines, newStart, newLines]`                      |
| `oldPath`        | The path before a rename                                                               |
| `linesTruncated` | `true` when ranges or hunks are missing                                                |
| `uncoveredLines` | The lines that no test ran. Left out when there is no coverage for the file, never cut |

- **A path** is refused when it starts with a slash or a backslash, when its first folder ends in a colon, as a drive or a scheme does (`C:\`, `file:/`), or when it has a segment that is empty, `.` or `..`. The sender leaves out a file whose path does not fit, and sets `truncated`.
- **Nothing else is taken:** no line of a file or a diff, no title, no author and no coverage file.

## Decision: an open fix pull request

`githubRepoId`, `number`, `openedAt` and `incidentIds` (1 to 10). pharn-api sends it when an open pull request names an incident. Each incident is stored once for each pull request. A merged one arrives as a landed change.

**There are no incidents yet.** The ids are stored, and nothing moves. CORE-507 adds the table and moves an incident to `fix_proposed` and `fix_merged` where `src/storage/landed-changes.ts` says so, and once for the ids that are stored by then.

## Decision: the same change twice

A change is stored once for its organization, repository and head. A second record only adds what the first did not know, so the order in which records arrive does not matter:

- The better list of files stays, together with its base: one that exists, then one that is not cut, then one with coverage. Of two that are equally good, the first stays.
- A fact that is missing is filled in, and one that is there stays. Facts of two pull requests are never mixed.
- No match reads the verdict, the hint or the incident ids. A record that adds only those takes back no answer.

## Decision: when an error is matched

1. **After a report,** in the same process, once Phargus has its answer: the errors of the report that have no match, run on another commit, or have an answer that is an hour old and may be corrected. One at a time, and none starts later than 5 seconds after the answer.
2. **With a landed change,** before the answer: at most 100 errors of the repository that have no match, the ones seen last first. None starts later than 5 seconds after the change is stored.
3. **A landed change first takes back** each answer that it can correct, however many there are, and those errors are `pending` again. What step 2 does not reach stays `pending` until the next change or report.
   - **A new change** takes back the answers that did not know its commit, the ones whose walk ended where it continues, the ones whose walk ended at the oldest change until now when it landed before that one, and the ones of a short commit that now fits two heads.
   - **A second record** takes back the answers that its change decided, but only when it changes what a match reads: the base, the list of files or the pull request. When it replaces a known base, it also takes back the answers that a change decided to which the old base led.
4. A match under way is not stopped when the 5 seconds are over, and the answer to a landed change waits for it. It takes milliseconds, unless it waits for a lock. A statement that takes longer than 5 seconds is cancelled, and its match fails.
5. A walk reads at most 200 landed changes, and follows a file through at most 10 older names. A short commit that fits two heads names neither.
6. These lock the organization's row, and so run one after the other: a match, the recording of a landed change, the check of which errors of a report need a match, and each batch of the purge. So a match either sees a landed change, or its answer is taken back. No landed change is deleted while a match reads it. And the check sees the answer of a match that was under way, and replaces one for a commit that is no longer the latest.
7. A match that fails is one log line, `match failed`. It changes no answer: a landed change that is stored gets 200.

## Decision: retention

Landed changes and the events are kept as long as the errors of the organization's plan (0006), by `landedAt` and `openedAt`. The same hourly job deletes them. An answer repeats what it needs, so it outlives its change.

## Reasons

- **`landedAt`, which CORE-1302 does not list:** when the walk ends, the service has to know whether older changes are stored. In a backfill the time of arrival does not say it.
- **`hunks`, which it does not list either:** a rename that only deletes lines has no added lines. Without its hunks it looks like a pure rename, and the match could name the wrong change.
- **The match before the answer:** a backfill cannot run ahead of the matches, and a crash in between leaves the record unanswered, so that it is sent again.
- **200 when a match fails:** one error that always fails would otherwise keep pharn-api's outbox from ever moving on.
- **Stored verdict and hint:** the record has them, and a closed schema has to name them. No answer of the API shows them: pharn-api has them.
- **A row for each file:** a walk reads a few files of up to 200 changes, by their path.

## Consequences

- Until pharn-api sends landed changes, a new error says `commit_unknown` in place of `pending`. The change of its commit corrects it.
- On Free, a landed change is deleted after 30 days. A deployment that runs longer than that gets `commit_unknown` for its new errors, as in pharn-app.
- pharn-app takes the most complete of several runs of a commit. Here the second record completes the first.
- A landed change waits while the purge deletes a batch of its organization. When that takes longer than 5 seconds, it gets 503, and pharn-api sends it again.
- A record that arrives after an erasure makes the organization again. The task that adds erasure has to deal with it.
