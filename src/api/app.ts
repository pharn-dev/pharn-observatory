import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Logger } from "../domain/log.js";
import type { Database } from "../storage/database.js";
import { provideChecks, requireDeclarations } from "./auth.js";
import type { Background } from "./background.js";
import type { TokenVerifiers } from "./caller-token.js";
import { errorGroupRoutes } from "./error-groups.js";
import { healthRoutes } from "./health.js";
import { createKeyCheck } from "./ingest-key.js";
import { ingestKeyRoutes } from "./ingest-keys.js";
import { intakeRoutes } from "./intake.js";
import { fixPullRequestRoutes, landedChangeRoutes } from "./landed-changes.js";
import { logRequests } from "./request-log.js";

export interface AppDependencies {
  readonly database: Database;
  readonly log: Logger;
  readonly verifiers: TokenVerifiers;
  readonly background: Background;
}

/** The whole HTTP API. Every route is registered here and nowhere else, and one without an auth declaration throws. */
export function createApp({ database, log, verifiers, background }: AppDependencies): Hono {
  const app = new Hono();
  // The log comes first, so that it has the refused calls too.
  const middleware = [logRequests(log), provideChecks(verifiers, createKeyCheck(database))];
  app.use(...middleware);
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  // Hono's own handler prints the error with its message and stack. The request's log line has its name and code.
  app.onError((error, c) => {
    if (!(error instanceof HTTPException)) return c.json({ error: "internal" }, 500);
    const response = error.getResponse();
    // A new response, because the exception's own one lacks the request id header.
    return c.newResponse(response.body, response);
  });

  app.route("/health", healthRoutes(database));
  // The path that released versions of Phargus call.
  app.route("/api/v1/errors", intakeRoutes(database, background));
  app.route("/v1/error-groups", errorGroupRoutes(database));
  app.route("/v1/ingest-keys", ingestKeyRoutes(database));
  // From pharn-api itself, for no user.
  app.route("/v1/landed-changes", landedChangeRoutes(database, log));
  app.route("/v1/fix-pull-requests", fixPullRequestRoutes(database));
  requireDeclarations(app, middleware);
  return app;
}
