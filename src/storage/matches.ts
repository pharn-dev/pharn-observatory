import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { OrganizationId } from "../domain/organization-id.js";
import {
  firstMatchableFrame,
  matchFrameToChange,
  needsRematch,
  type ChangedFile,
  type HistoryEnd,
  type LandedChange,
  type MatchAuthorKind,
  type MatchedFrame,
  type MatchOutcome,
  type MatchResult,
} from "../domain/production-errors/match.js";
import type { ErrorFrame } from "../domain/production-errors/payload.js";
import type { Handle } from "./database.js";
import { lockOrganization } from "./lock-organization.js";
import { landedChangeFiles, landedChanges } from "./schema/landed-changes.js";
import { productionErrorCommits, productionErrors } from "./schema/production-errors.js";

/** The most landed changes a walk reads. Past it the answer is `older_than_history`. */
export const MAX_HISTORY = 200;

/** The most older names of a file that a walk follows. */
const MAX_NAMES = 10;

/** What a query needs, in a transaction or outside one. */
type Queries = Pick<Handle, "execute">;

/** An error's commit is the one it was seen on last. */
const latestCommit = sql`left join lateral (
  select seen.commit_sha from ${productionErrorCommits} as seen
  where seen.organization_id = error.organization_id and seen.production_error_id = error.id
  order by seen.last_seen_at desc, seen.commit_sha desc
  limit 1
) as latest on true`;

interface ErrorRow extends Record<string, unknown> {
  readonly github_repo_id: string;
  readonly frames: readonly ErrorFrame[];
  readonly commit_sha: string | null;
}

/**
 * Matches an error with the landed change that added its line, and stores the answer. At most six statements, however
 * long the history is. Returns undefined when the organization has no such error.
 *
 * The lock keeps a landed change from being recorded in between. So either the match sees the change, or the change
 * comes after the answer and takes it back (`takeAnswersBack`).
 */
export async function matchError(
  handle: Handle,
  organizationId: OrganizationId,
  errorId: string,
): Promise<MatchOutcome | undefined> {
  return handle.transaction(async (transaction) => {
    await lockOrganization(transaction, organizationId);
    const [error] = await transaction.execute<ErrorRow>(sql`
      select error.github_repo_id, error.frames, latest.commit_sha
      from ${productionErrors} as error ${latestCommit}
      where error.organization_id = ${organizationId} and error.id = ${errorId}`);
    if (!error) return undefined;

    const { frames, commit_sha: commitSha } = error;
    const frame = firstMatchableFrame(frames);
    const history: History =
      frame === null || commitSha === null
        ? NO_HISTORY
        : await readHistory(transaction, organizationId, Number(error.github_repo_id), commitSha, frame);
    const result = matchFrameToChange({ frames, commitSha, ...history });
    await storeMatch(transaction, organizationId, errorId, commitSha, result);
    return result.outcome;
  });
}

interface History {
  readonly changes: readonly LandedChange[];
  readonly historyEnd: HistoryEnd;
}

const NO_HISTORY: History = { changes: [], historyEnd: "start_of_history" };

interface ChainRow extends Record<string, unknown> {
  readonly id: string;
  readonly head_sha: string;
  readonly base_sha: string | null;
  readonly files_listed: boolean;
  readonly files_truncated: boolean;
  readonly has_older: boolean;
}

/** The landed changes from `commitSha` back, each the one whose head is the base of the one before. */
async function readHistory(
  handle: Queries,
  organizationId: OrganizationId,
  githubRepoId: number,
  commitSha: string,
  frame: MatchedFrame,
): Promise<History> {
  const ofRepository = sql`change.organization_id = ${organizationId} and change.github_repo_id = ${githubRepoId}`;
  const columns = sql`change.id, change.head_sha, change.base_sha, change.files_listed, change.files_truncated,
    change.landed_at`;
  // A short commit is a prefix of the head. One that fits two heads names neither.
  const rows = await handle.execute<ChainRow>(sql`
    with recursive start as (
      select ${columns} from ${landedChanges} as change
      where ${ofRepository}
        and change.head_sha between ${commitSha.padEnd(40, "0")} and ${commitSha.padEnd(40, "f")}
      limit 2
    ),
    chain as (
      select 1 as depth, start.* from start where (select count(*) from start) = 1
      union all
      select chain.depth + 1, older.*
      from chain cross join lateral (
        select ${columns} from ${landedChanges} as change
        where ${ofRepository} and change.head_sha = chain.base_sha
      ) as older
      where chain.depth < ${MAX_HISTORY}
    )
    select id, head_sha, base_sha, files_listed, files_truncated,
      exists (
        select from ${landedChanges} as change
        where ${ofRepository} and change.landed_at < (select landed_at from chain order by depth desc limit 1)
      ) as has_older
    from chain
    order by depth`);
  const oldest = rows.at(-1);
  if (!oldest) return NO_HISTORY;

  const ids = rows.map(({ id }) => id);
  const files = await readFiles(handle, organizationId, ids, frame.path);
  let historyEnd: HistoryEnd = oldest.has_older ? "gap" : "start_of_history";
  if (rows.length === MAX_HISTORY && oldest.base_sha !== null) historyEnd = "capped";
  return {
    historyEnd,
    changes: rows.map((row) => ({
      id: row.id,
      headSha: row.head_sha,
      baseSha: row.base_sha,
      filesListed: row.files_listed,
      filesTruncated: row.files_truncated,
      files: files.get(row.id) ?? [],
    })),
  };
}

interface FileRow extends Record<string, unknown> {
  readonly landed_change_id: string;
  readonly path: string;
  readonly old_path: string | null;
  readonly status: ChangedFile["status"];
  readonly added_lines: ChangedFile["addedLines"];
  readonly hunks: ChangedFile["hunks"];
  readonly lines_truncated: boolean;
}

/** What the changes did to the file at `path` and at the names it had before. */
async function readFiles(
  handle: Queries,
  organizationId: OrganizationId,
  changeIds: readonly string[],
  path: string,
): Promise<Map<string, ChangedFile[]>> {
  const ofChanges = (table: SQL) => sql`${table}.organization_id = ${organizationId}
    and ${table}.landed_change_id in (${sql.join(
      changeIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`;
  const rows = await handle.execute<FileRow>(sql`
    with recursive names as (
      select ${path}::text as path, 0 as depth
      union
      select renamed.old_path, names.depth + 1
      from names join ${landedChangeFiles} as renamed on renamed.path = names.path
      where ${ofChanges(sql`renamed`)} and renamed.status = 'renamed' and renamed.old_path is not null
        and names.depth < ${MAX_NAMES}
    )
    select file.landed_change_id, file.path, file.old_path, file.status, file.added_lines, file.hunks,
      file.lines_truncated
    from ${landedChangeFiles} as file
    where ${ofChanges(sql`file`)} and file.path in (select path from names)`);
  const files = rows.map((row) => ({
    changeId: row.landed_change_id,
    path: row.path,
    oldPath: row.old_path,
    status: row.status,
    addedLines: row.added_lines,
    hunks: row.hunks,
    linesTruncated: row.lines_truncated,
  }));
  return Map.groupBy(files, ({ changeId }) => changeId);
}

interface DetailRow extends Record<string, unknown> {
  readonly pull_request_number: number | null;
  readonly author_kind: MatchAuthorKind | null;
  readonly merged_at: string | null;
  readonly line_uncovered: boolean | null;
}

/** The pull request of a matched change, and whether the line was uncovered in it. */
async function readDetails(
  handle: Queries,
  organizationId: OrganizationId,
  { changeId, pathAtChange, frame }: Extract<MatchResult, { outcome: "matched" }>,
): Promise<DetailRow | undefined> {
  const [details] = await handle.execute<DetailRow>(sql`
    select change.pull_request_number, change.author_kind, change.merged_at::text,
      ${frame.line} = any(file.uncovered_lines) as line_uncovered
    from ${landedChanges} as change
    left join ${landedChangeFiles} as file
      on file.organization_id = change.organization_id and file.landed_change_id = change.id
        and file.path = ${pathAtChange}
    where change.organization_id = ${organizationId} and change.id = ${changeId}`);
  return details;
}

async function storeMatch(
  handle: Queries,
  organizationId: OrganizationId,
  errorId: string,
  commitSha: string | null,
  result: MatchResult,
): Promise<void> {
  const matched = result.outcome === "matched" ? result : undefined;
  const details = matched && (await readDetails(handle, organizationId, matched));
  await handle.execute(sql`
    update ${productionErrors}
    set match_outcome = ${result.outcome},
      match_commit_sha = ${commitSha},
      match_path = ${result.frame?.path ?? null},
      match_line = ${result.frame?.line ?? null},
      match_change_id = ${result.changeId}::uuid,
      match_landed_sha = ${matched?.headSha ?? null},
      match_pull_request_number = ${details?.pull_request_number ?? null},
      match_author_kind = ${details?.author_kind ?? null},
      match_merged_at = ${details?.merged_at ?? null}::timestamptz,
      match_line_uncovered = ${details?.line_uncovered ?? null}::boolean,
      matched_at = now()
    where organization_id = ${organizationId} and id = ${errorId}`);
}

interface StateRow extends Record<string, unknown> {
  readonly id: string;
  readonly match_outcome: MatchOutcome | null;
  readonly match_commit_sha: string | null;
  readonly matched_at: string | null;
  readonly commit_sha: string | null;
}

/** Those of `errorIds` that need a match (`needsRematch`), the ones seen last first. */
export async function findErrorsToMatch(
  handle: Handle,
  organizationId: OrganizationId,
  errorIds: readonly string[],
): Promise<string[]> {
  if (errorIds.length === 0) return [];
  const ids = sql.join(
    errorIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await handle.execute<StateRow>(sql`
    select error.id, error.match_outcome, error.match_commit_sha, error.matched_at::text, latest.commit_sha
    from ${productionErrors} as error ${latestCommit}
    where error.organization_id = ${organizationId} and error.id in (${ids})
    order by error.last_seen_at desc, error.id`);
  const now = new Date();
  const due = rows.filter((row) =>
    needsRematch(
      {
        outcome: row.match_outcome,
        commitSha: row.match_commit_sha,
        matchedAt: row.matched_at === null ? null : new Date(row.matched_at),
        latestCommitSha: row.commit_sha,
      },
      now,
    ),
  );
  return due.map(({ id }) => id);
}

/** Those of the repository that have no answer, the ones seen last first. */
export async function findPendingErrors(
  handle: Handle,
  organizationId: OrganizationId,
  githubRepoId: number,
  limit: number,
): Promise<string[]> {
  const rows = await handle
    .select({ id: productionErrors.id })
    .from(productionErrors)
    .where(
      and(
        eq(productionErrors.organizationId, organizationId),
        eq(productionErrors.githubRepoId, githubRepoId),
        isNull(productionErrors.matchOutcome),
      ),
    )
    .orderBy(desc(productionErrors.lastSeenAt), productionErrors.id)
    .limit(limit);
  return rows.map(({ id }) => id);
}

const NO_MATCH = {
  matchOutcome: null,
  matchCommitSha: null,
  matchPath: null,
  matchLine: null,
  matchChangeId: null,
  matchLandedSha: null,
  matchPullRequestNumber: null,
  matchAuthorKind: null,
  matchMergedAt: null,
  matchLineUncovered: null,
  matchedAt: null,
};

/**
 * Makes pending again every error whose answer a landed change can correct, however many there are:
 *
 * - those that did not know its commit
 * - those whose walk ended at a change that follows from this one
 * - those that this change decided itself, because its record can have been completed
 *
 * Runs in the transaction that records the change, under the lock of `matchError`.
 */
export async function takeAnswersBack(
  handle: Pick<Handle, "update">,
  organizationId: OrganizationId,
  { id, githubRepoId, headSha }: { readonly id: string; readonly githubRepoId: number; readonly headSha: string },
): Promise<void> {
  // Every name that an error can have for the commit, so that an index finds each.
  const names = Array.from({ length: 34 }, (_, index) => headSha.slice(0, index + 7));
  const own = sql`error.organization_id = ${organizationId}`;
  const stale = sql`(
    select error.id from ${productionErrors} as error
    where error.id in (
      select error.id from ${productionErrors} as error
      where ${own} and error.github_repo_id = ${githubRepoId} and error.match_outcome = 'commit_unknown'
        and error.match_commit_sha in ${names}
      union
      select error.id from ${productionErrors} as error
      where ${own} and error.match_change_id = ${id}
      union
      select error.id from ${landedChanges} as newer
      join ${productionErrors} as error
        on error.organization_id = newer.organization_id and error.match_change_id = newer.id
          and error.match_outcome in ('history_gap', 'older_than_history')
      where newer.organization_id = ${organizationId} and newer.github_repo_id = ${githubRepoId}
        and newer.base_sha = ${headSha}
    ) and ${own}
    -- In the order in which a report locks them (aggregateGroups), so that the two cannot wait for each other.
    order by error.signature
    for no key update
  )`;
  await handle
    .update(productionErrors)
    .set(NO_MATCH)
    .where(and(eq(productionErrors.organizationId, organizationId), sql`${productionErrors.id} in ${stale}`));
}
