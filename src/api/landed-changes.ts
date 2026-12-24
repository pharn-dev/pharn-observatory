import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import { describeError, type Logger } from "../domain/log.js";
import { fieldCode, FIX_PULL_REQUEST, LANDED_CHANGE } from "../domain/production-errors/landed-change.js";
import type { Database } from "../storage/database.js";
import type { RecordResult } from "../storage/landed-changes.js";
import { internal, type InternalEnv } from "./auth.js";
import { Refusal } from "./refusal.js";
import { currentRequestId } from "./request-log.js";

/** As large as the largest report of Pharn Guard, which a record is a part of. */
const MAX_CHANGE_BYTES = 5 * 1024 * 1024;
const MAX_FIX_BYTES = 4096;

/**
 * The most errors that one record has matched, and how long after it is stored the last match may start. A stop gives
 * an open request 10 s.
 */
const MAX_MATCHES = 100;
const MATCH_TIMEOUT_MS = 5000;

const limitBody = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: () => {
      throw new Refusal(413, { code: "TOO_LARGE" });
    },
  });

async function readBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const text = await c.req.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Refusal(400, { code: "NOT_JSON" });
  }
  const result = schema.safeParse(body);
  if (!result.success) throw new Refusal(400, { code: fieldCode(result.error) });
  return result.data;
}

/** Where pharn-api sends each push to a default branch. */
export function landedChangeRoutes(database: Database, log: Logger): Hono<InternalEnv> {
  return new Hono<InternalEnv>().post("/", internal, limitBody(MAX_CHANGE_BYTES), async (c) => {
    const change = await readBody(c, LANDED_CHANGE);
    const scope = database.forOrganization(c.var.internal.organizationId);
    let result: RecordResult;
    try {
      result = await scope.recordLandedChange(change);
    } catch (cause) {
      throw new Refusal(503, { cause });
    }
    // Before the answer, so that a backfill cannot run ahead of the matches. Once the change is stored the answer is 200:
    // an error that stays pending is matched with the next change or report, and must not make pharn-api send again.
    try {
      await scope.matchPendingErrors(change.githubRepoId, MAX_MATCHES, AbortSignal.timeout(MATCH_TIMEOUT_MS));
    } catch (error) {
      log.error("match failed", { requestId: currentRequestId(), ...describeError(error) });
    }
    return c.json({ result });
  });
}

/** Where pharn-api says that an open pull request names an incident. A merged one is a landed change. */
export function fixPullRequestRoutes(database: Database): Hono<InternalEnv> {
  return new Hono<InternalEnv>().post("/", internal, limitBody(MAX_FIX_BYTES), async (c) => {
    const event = await readBody(c, FIX_PULL_REQUEST);
    try {
      await database.forOrganization(c.var.internal.organizationId).recordFixPullRequest(event);
    } catch (cause) {
      throw new Refusal(503, { cause });
    }
    return c.body(null, 204);
  });
}
