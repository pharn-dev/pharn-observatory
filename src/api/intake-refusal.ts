import { HTTPException } from "hono/http-exception";

const STATUSES = {
  body_invalid: 400,
  key_invalid: 401,
  too_large: 413,
  payload_invalid: 422,
  rate_limited: 429,
  workspace_rate_limited: 429,
  unavailable: 503,
  write_failed: 503,
} as const;

interface Why {
  /** For the log line, as in `Refusal`: never text of the request. */
  readonly code?: string;
  readonly cause?: unknown;
  /** Seconds until a refused request may come again. */
  readonly retryAfter?: number;
  /** More of the body: what is wrong with a payload. */
  readonly details?: { readonly field: string; readonly problem: string };
}

/**
 * Ends a call of an SDK. Released SDKs and pharn-api, which forwards their calls, know these statuses and `{ code }`
 * bodies from pharn-app, so they stay as they are (docs/decisions/0006-production-errors.md).
 */
export class IntakeRefusal extends HTTPException {
  override readonly name = "IntakeRefusal";
  readonly code: string | undefined;

  constructor(answer: keyof typeof STATUSES, { code, cause, retryAfter, details }: Why = {}) {
    const status = STATUSES[answer];
    const headers = new Headers({ "Cache-Control": "no-store" });
    if (status === 401) headers.set("WWW-Authenticate", "Bearer");
    if (retryAfter !== undefined) headers.set("Retry-After", String(retryAfter));
    super(status, { res: Response.json({ code: answer, ...details }, { status, headers }), cause });
    this.code = code;
  }
}
