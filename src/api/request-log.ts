import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import { describeError, type Logger } from "../domain/log.js";

const HEADER = "X-Request-Id";

/** Only a UUID: a looser format would let a caller write a user or session id into the logs. */
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Gives each request an id, which the response repeats, and logs one line when it is answered. */
export function logRequests(log: Logger): MiddlewareHandler {
  return async (c, next) => {
    const received = c.req.header(HEADER);
    const requestId = received !== undefined && UUID.test(received) ? received : randomUUID();
    c.header(HEADER, requestId);

    const start = performance.now();
    await next();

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
