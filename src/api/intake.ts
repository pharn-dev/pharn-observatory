import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { aggregateGroups } from "../domain/production-errors/aggregate.js";
import type { Database } from "../storage/database.js";
import type { RecordedErrors } from "../storage/production-errors.js";
import type { Background } from "./background.js";
import { ingestKey, type IngestKeyEnv } from "./auth.js";
import { IntakeRefusal } from "./intake-refusal.js";
import { checkPayload } from "./payload.js";

/** How long after its answer the last match of a report may start. Errors that are left wait for the next report. */
const MATCH_TIMEOUT_MS = 5000;

/** The largest body that fits the schema is a little smaller. */
const MAX_BODY_BYTES = 1024 * 1024;

const limitBody = bodyLimit({
  maxSize: MAX_BODY_BYTES,
  onError: () => {
    throw new IntakeRefusal("too_large", { code: "TOO_LARGE" });
  },
});

/** Where Phargus sends the errors of an interval. The key alone says whose they are: the body has no field for it. */
export function intakeRoutes(database: Database, background: Background): Hono<IngestKeyEnv> {
  return new Hono<IngestKeyEnv>().post("/", ingestKey, limitBody, async (c) => {
    const text = await c.req.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new IntakeRefusal("body_invalid", { code: "NOT_JSON" });
    }
    const check = checkPayload(body, Date.now());
    if (!check.ok) {
      const { field, problem } = check;
      throw new IntakeRefusal("payload_invalid", { code: problem.toUpperCase(), details: { field, problem } });
    }

    const { organizationId, githubRepoId, environment } = c.var.ingestKey;
    const { runtime, groups } = check.payload;
    const report = { githubRepoId, environment, runtime, groups: aggregateGroups(groups) };
    const scope = database.forOrganization(organizationId);
    let recorded: RecordedErrors;
    try {
      recorded = await scope.recordErrors(report);
    } catch (cause) {
      throw new IntakeRefusal("write_failed", { cause });
    }
    // Phargus does not wait for the match: it would send the report again.
    background.run(MATCH_TIMEOUT_MS, (signal) => scope.matchErrors(recorded.errorIds, signal));
    c.header("Cache-Control", "no-store");
    return c.json({ errors: recorded.errorIds.length, commits: recorded.commits });
  });
}
