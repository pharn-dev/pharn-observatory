import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Logger } from "../domain/log.js";
import type { Database } from "../storage/database.js";
import { healthRoutes } from "./health.js";
import { logRequests } from "./request-log.js";

export interface AppDependencies {
  readonly database: Database;
  readonly log: Logger;
}

/** The whole HTTP API. Every route is registered here and nowhere else. */
export function createApp({ database, log }: AppDependencies): Hono {
  const app = new Hono();
  app.use(logRequests(log));
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  // Hono's own handler prints the error with its message and stack. The request's log line has its name and code.
  app.onError((error, c) => {
    if (!(error instanceof HTTPException)) return c.json({ error: "internal" }, 500);
    const response = error.getResponse();
    // A new response, because the exception's own one lacks the request id header.
    return c.newResponse(response.body, response);
  });

  app.route("/health", healthRoutes(database));
  return app;
}
