import { HTTPException } from "hono/http-exception";

const BODIES = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "limit_reached",
  413: "too_large",
  503: "unavailable",
} as const;

/**
 * Ends a call with a fixed body, which does not say why. The log line does, through the name and code of `cause`, or
 * through `code` when there is no cause. Neither may come from the token or the request.
 */
export class Refusal extends HTTPException {
  override readonly name = "Refusal";
  readonly code: string | undefined;

  constructor(status: keyof typeof BODIES, why: { readonly code?: string; readonly cause?: unknown }) {
    const res = Response.json({ error: BODIES[status] }, { status });
    if (status === 401) res.headers.set("WWW-Authenticate", "Bearer");
    super(status, { res, cause: why.cause });
    this.code = why.code;
  }
}
