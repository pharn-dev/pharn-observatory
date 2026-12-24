import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import { describeError, type Logger } from "../domain/log.js";
import { REQUEST_ID } from "../domain/redact.js";

const HEADER = "X-Request-Id";

const requestIds = new AsyncLocalStorage<string>();

/** The id of the request that the running code belongs to, for an error that no handler catches. */
export const currentRequestId = () => requestIds.getStore();

/** Gives each request an id, which the response repeats, and logs one line when it is answered. */
export function logRequests(log: Logger): MiddlewareHandler {
  return async (c, next) => {
    const received = c.req.header(HEADER);
    const requestId = received !== undefined && REQUEST_ID.test(received) ? received : randomUUID();
    c.header(HEADER, requestId);

    const start = performance.now();
    await requestIds.run(requestId, next);

    const { status } = c.res;
    log[status >= 500 ? "error" : "info"]("request", {
      requestId,
      method: c.req.method,
      // The pattern, such as /things/:id, and never the path. A request that matches no route has /*.
      route: routePath(c, -1),
      status,
      durationMs: Math.round(performance.now() - start),
      ...(c.error && describeError(c.error)),
    });
  };
}
