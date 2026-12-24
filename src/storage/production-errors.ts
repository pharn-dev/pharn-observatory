import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  sql,
  type SQL,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { KeyEnvironment } from "../domain/ingest-key.js";
import type { OrganizationId } from "../domain/organization-id.js";
import { MAX_COUNT, type AggregatedGroups } from "../domain/production-errors/aggregate.js";
import type { Handle } from "./database.js";
import { productionErrorCommits, productionErrors } from "./schema/production-errors.js";

/** Phargus gives up after 10 s and sends again. A write that ended after that would be counted twice. */
const WRITE_TIMEOUT_MS = 3000;

export interface ErrorReport {
  readonly githubRepoId: number;
  readonly environment: KeyEnvironment;
  readonly runtime: { readonly name: string; readonly version: string };
  readonly groups: AggregatedGroups;
}

export interface RecordedErrors {
  /** The errors that the report touched: those to match once CORE-1307 has landed changes. */
  readonly errorIds: readonly string[];
  /** How many pairs of an error and a commit it touched. */
  readonly commits: number;
}

const newValue = (column: PgColumn) => sql`excluded.${sql.identifier(column.name)}`;

/** How a row's counts and times take in those of a new report. */
const mergeSeen = (table: typeof productionErrors | typeof productionErrorCommits) => ({
  count: sql`least(${table.count} + ${newValue(table.count)}, ${sql.raw(String(MAX_COUNT))})`,
  firstSeenAt: sql`least(${table.firstSeenAt}, ${newValue(table.firstSeenAt)})`,
  lastSeenAt: sql`greatest(${table.lastSeenAt}, ${newValue(table.lastSeenAt)})`,
});

/** What describes the error follows the latest report, also when an older one arrives after it. */
const latest = (column: PgColumn) => sql`case
  when ${newValue(productionErrors.lastSeenAt)} >= ${productionErrors.lastSeenAt} then ${newValue(column)} else ${column}
end`;

/** Adds a report to the stored errors, in one transaction. Sent again, it adds its counts and no row. */
export async function recordErrors(
  handle: Handle,
  organizationId: OrganizationId,
  { githubRepoId, environment, runtime, groups }: ErrorReport,
): Promise<RecordedErrors> {
  if (groups.errors.length === 0) return { errorIds: [], commits: 0 };
  return handle.transaction(async (transaction) => {
    await transaction.execute(sql`select set_config('statement_timeout', ${String(WRITE_TIMEOUT_MS)}, true)`);
    const stored = await transaction
      .insert(productionErrors)
      .values(
        groups.errors.map(({ firstSeen, lastSeen, ...error }) => ({
          ...error,
          organizationId,
          githubRepoId,
          environment,
          runtimeName: runtime.name,
          runtimeVersion: runtime.version,
          firstSeenAt: new Date(firstSeen),
          lastSeenAt: new Date(lastSeen),
        })),
      )
      .onConflictDoUpdate({
        target: [
          productionErrors.organizationId,
          productionErrors.githubRepoId,
          productionErrors.environment,
          productionErrors.signature,
        ],
        set: {
          ...mergeSeen(productionErrors),
          className: latest(productionErrors.className),
          errorCode: latest(productionErrors.errorCode),
          origin: latest(productionErrors.origin),
          frames: latest(productionErrors.frames),
          runtimeName: latest(productionErrors.runtimeName),
          runtimeVersion: latest(productionErrors.runtimeVersion),
        },
      })
      .returning({ id: productionErrors.id, signature: productionErrors.signature });

    const ids = new Map(stored.map(({ id, signature }) => [signature, id]));
    const commits = groups.commits.map(({ signature, firstSeen, lastSeen, ...commit }) => ({
      ...commit,
      organizationId,
      productionErrorId: ids.get(signature) ?? "",
      firstSeenAt: new Date(firstSeen),
      lastSeenAt: new Date(lastSeen),
    }));
    if (commits.length > 0) {
      await transaction
        .insert(productionErrorCommits)
        .values(commits)
        .onConflictDoUpdate({
          target: [
            productionErrorCommits.organizationId,
            productionErrorCommits.productionErrorId,
            productionErrorCommits.commitSha,
          ],
          set: mergeSeen(productionErrorCommits),
        });
    }
    return { errorIds: stored.map(({ id }) => id), commits: commits.length };
  });
}

export const MATCH_STATES = ["matched", "cannot-tell", "pending"] as const;

export interface ErrorFilters {
  /** Only errors seen since. */
  readonly since: Date;
  readonly githubRepoId?: number | undefined;
  readonly environment?: KeyEnvironment | undefined;
  readonly match?: (typeof MATCH_STATES)[number] | undefined;
}

export interface ErrorPage {
  readonly sort: "newest" | "count";
  readonly limit: number;
  readonly offset: number;
  /** How many of an error's commits to read, the latest first. */
  readonly commits: number;
}

function matchIs(state: ErrorFilters["match"]): SQL | undefined {
  const { matchOutcome } = productionErrors;
  if (state === undefined) return undefined;
  if (state === "pending") return isNull(matchOutcome);
  return state === "matched" ? eq(matchOutcome, state) : and(isNotNull(matchOutcome), ne(matchOutcome, "matched"));
}

function matching(organizationId: OrganizationId, { since, githubRepoId, environment, match }: ErrorFilters) {
  return and(
    eq(productionErrors.organizationId, organizationId),
    gte(productionErrors.lastSeenAt, since),
    githubRepoId === undefined ? undefined : eq(productionErrors.githubRepoId, githubRepoId),
    environment === undefined ? undefined : eq(productionErrors.environment, environment),
    matchIs(match),
  );
}

/** Each error of `where` with its latest commits. `where` holds the organization already. */
async function readErrors(
  handle: Handle,
  organizationId: OrganizationId,
  where: SQL | undefined,
  { sort, limit, offset, commits: shown }: ErrorPage,
) {
  const newest = [desc(productionErrors.lastSeenAt), desc(productionErrors.id)];
  const errors = await handle
    .select(getTableColumns(productionErrors))
    .from(productionErrors)
    .where(where)
    .orderBy(...(sort === "count" ? [desc(productionErrors.count), ...newest] : newest))
    .limit(limit)
    .offset(offset);
  if (errors.length === 0) return [];

  const { productionErrorId, commitSha, count, lastSeenAt } = productionErrorCommits;
  const ids = errors.map(({ id }) => id);
  const ranked = handle
    .select({
      productionErrorId,
      commitSha,
      count,
      lastSeenAt,
      rank: sql<number>`(row_number() over (partition by ${productionErrorId} order by ${lastSeenAt} desc, ${commitSha}))::int`.as(
        "rank",
      ),
      total: sql<number>`(count(*) over (partition by ${productionErrorId}))::int`.as("total"),
    })
    .from(productionErrorCommits)
    .where(and(eq(productionErrorCommits.organizationId, organizationId), inArray(productionErrorId, ids)))
    .as("ranked");
  const commits = await handle.select().from(ranked).where(lte(ranked.rank, shown)).orderBy(asc(ranked.rank));
  const byError = Map.groupBy(commits, (commit) => commit.productionErrorId);
  return errors.map((error) => {
    const own = byError.get(error.id) ?? [];
    return { ...error, commits: own, commitCount: own[0]?.total ?? 0 };
  });
}

export type StoredError = Awaited<ReturnType<typeof readErrors>>[number];

/** One page of the errors that fit the filters. */
export async function listErrors(
  handle: Handle,
  organizationId: OrganizationId,
  filters: ErrorFilters,
  page: ErrorPage,
): Promise<StoredError[]> {
  return readErrors(handle, organizationId, matching(organizationId, filters), page);
}

/** How many errors fit the filters. It stops at `cap`, so that a broad filter reads no more rows than that. */
export async function countErrors(
  handle: Handle,
  organizationId: OrganizationId,
  filters: ErrorFilters,
  cap: number,
): Promise<number> {
  const found = handle
    .select({ id: productionErrors.id })
    .from(productionErrors)
    .where(matching(organizationId, filters))
    .limit(cap)
    .as("found");
  return handle.$count(found);
}

/** The repositories with an error since `since`, by id. */
export async function listErrorRepositories(
  handle: Handle,
  organizationId: OrganizationId,
  since: Date,
  limit: number,
): Promise<number[]> {
  const rows = await handle
    .selectDistinct({ id: productionErrors.githubRepoId })
    .from(productionErrors)
    .where(matching(organizationId, { since }))
    .orderBy(asc(productionErrors.githubRepoId))
    .limit(limit);
  return rows.map(({ id }) => id);
}

export async function findError(
  handle: Handle,
  organizationId: OrganizationId,
  id: string,
  commits: number,
): Promise<StoredError | undefined> {
  const where = and(eq(productionErrors.organizationId, organizationId), eq(productionErrors.id, id));
  const [error] = await readErrors(handle, organizationId, where, { sort: "newest", limit: 1, offset: 0, commits });
  return error;
}
