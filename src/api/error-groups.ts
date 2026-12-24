import { Hono } from "hono";
import { z } from "zod";
import { KEY_ENVIRONMENTS } from "../domain/ingest-key.js";
import type { Database } from "../storage/database.js";
import { MATCH_STATES, type StoredError } from "../storage/production-errors.js";
import { callerToken, requirePermission, type CallerEnv } from "./auth.js";
import type { Caller } from "./caller-token.js";
import { Refusal } from "./refusal.js";

/** The list has the errors seen in this many days. */
const WINDOW_DAYS = 30;
const PAGE_SIZE = 50;
const MAX_PAGE = 200;
/** What the pages can show, and where the total stops counting. */
const MAX_TOTAL = PAGE_SIZE * MAX_PAGE;
const MAX_REPOSITORIES = 100;
/** How many commits an error shows, the latest first. */
const COMMITS = { list: 5, detail: 100 };

const wholeNumber = (max: number) =>
  z
    .string()
    .regex(/^[1-9]\d{0,15}$/)
    .transform(Number)
    .refine((value) => value <= max);

const LIST_QUERY = z.strictObject({
  githubRepoId: wholeNumber(Number.MAX_SAFE_INTEGER).optional(),
  environment: z.enum(KEY_ENVIRONMENTS).optional(),
  match: z.enum(MATCH_STATES).optional(),
  sort: z.enum(["newest", "count"]).default("newest"),
  page: wholeNumber(MAX_PAGE).default(1),
});

/** `pending` until a match has been tried. `cannot-tell` has the reason in `outcome`. */
function toMatch(error: StoredError) {
  const { matchOutcome: outcome, matchPath: path, matchLine: line } = error;
  if (outcome === null) return { state: "pending" };
  if (outcome !== "matched") return { state: "cannot-tell", outcome, path, line };
  return {
    state: "matched",
    path,
    line,
    landedSha: error.matchLandedSha,
    pullRequestNumber: error.matchPullRequestNumber,
    authorKind: error.matchAuthorKind,
    mergedAt: error.matchMergedAt,
    lineUncovered: error.matchLineUncovered,
  };
}

function toGroup(error: StoredError) {
  const { id, githubRepoId, environment, signature, className, errorCode, origin, frames } = error;
  const { count, firstSeenAt, lastSeenAt, commitCount } = error;
  return {
    ...{ id, githubRepoId, environment, signature, className, errorCode, origin, frames },
    runtime: { name: error.runtimeName, version: error.runtimeVersion },
    ...{ count, firstSeenAt, lastSeenAt, commitCount },
    commits: error.commits.map(({ commitSha, count, lastSeenAt }) => ({ sha: commitSha, count, lastSeenAt })),
    match: toMatch(error),
  };
}

/** The errors of the caller's organization, for pharn-api. */
export function errorGroupRoutes(database: Database): Hono<CallerEnv> {
  /** An id of another organization is as unknown as one that does not exist. */
  async function find(organizationId: Caller["organizationId"], id: string): Promise<StoredError> {
    const error = z.uuid().safeParse(id).success
      ? await database.forOrganization(organizationId).findError(id, COMMITS.detail)
      : undefined;
    if (error === undefined) throw new Refusal(404, { code: "ERROR_GROUP" });
    return error;
  }

  const mayRead = requirePermission("errors:read");
  return new Hono<CallerEnv>()
    .get("/", callerToken, mayRead, async (c) => {
      const query = LIST_QUERY.safeParse(c.req.query());
      if (!query.success) throw new Refusal(400, { code: "QUERY" });
      const { sort, page, ...filters } = query.data;
      const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
      const scope = database.forOrganization(c.var.caller.organizationId);
      const shown = { sort, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, commits: COMMITS.list };
      const [errors, total, repositories, stored] = await Promise.all([
        scope.listErrors({ ...filters, since }, shown),
        scope.countErrors({ ...filters, since }, MAX_TOTAL),
        scope.listErrorRepositories(since, MAX_REPOSITORIES),
        scope.countErrors({ since: new Date(0) }, 1),
      ]);
      return c.json({
        items: errors.map(toGroup),
        total,
        totalCapped: total === MAX_TOTAL,
        page,
        pageSize: PAGE_SIZE,
        // For the filter, whatever the other filters are.
        repositories,
        // Tells an organization that never sent an error from one with none in this list.
        anyStored: stored > 0,
      });
    })
    .get("/:groupId", callerToken, mayRead, async (c) =>
      c.json(toGroup(await find(c.var.caller.organizationId, c.req.param("groupId")))),
    )
    .get("/:groupId/match", callerToken, mayRead, async (c) =>
      c.json(toMatch(await find(c.var.caller.organizationId, c.req.param("groupId")))),
    );
}
