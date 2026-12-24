import { Hono } from "hono";
import type { Database } from "../storage/database.js";
import { publicRoute } from "./auth.js";

const READY_TIMEOUT_MS = 2000;

/** `/` says that the process answers, and asks nothing else. `/ready` says that it reaches the database too. */
export function healthRoutes(database: Database): Hono {
  return new Hono()
    .get("/", publicRoute, (c) => c.json({ status: "ok" }))
    .get("/ready", publicRoute, async (c) => {
      try {
        await database.ping(READY_TIMEOUT_MS);
      } catch (error) {
        // For the log line of this request. The response does not say why.
        c.error = error instanceof Error ? error : undefined;
        return c.json({ status: "unavailable" }, 503);
      }
      return c.json({ status: "ok" });
    });
}
