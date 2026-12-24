/** Every event of the service's log. A closed list, so that no text from outside can become one. */
const EVENTS = [
  "listening",
  "request",
  "match failed",
  "stopping",
  "stopped",
  "stopped with requests cut off",
  "failed",
  "crashed",
  "hosted logs failed",
  "log check",
] as const;

export type LogEvent = (typeof EVENTS)[number];

/** Only a UUID: a looser format would let a caller write a user or session id into the logs. */
export const REQUEST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const text = (shape: RegExp) => (value: unknown) => typeof value === "string" && shape.test(value);
const whole = (min: number, max: number) => (value: unknown) =>
  Number.isInteger(value) && Number(value) >= min && Number(value) <= max;

/**
 * Every field a log line may hold besides its time, level and event, with the values it may have. None may carry what
 * NEVER_STORED lists. The checks are a second line of defence, on shape alone: they cannot tell a user id that is a
 * UUID from a request id. So the code that logs still has to pass only what the field is for.
 */
const FIELDS = {
  requestId: text(REQUEST_ID),
  method: text(/^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/),
  // A pattern, such as /things/:id or /*. A digit, a dot or a `_` outside a name is more like a path, so it is refused.
  route: text(/^(?=.{1,200}$)(?:\/(?:\*|:[a-z]\w*|[a-z]+(?:-[a-z]+)*|v\d)?)+$/i),
  status: whole(100, 599),
  durationMs: whole(0, 86_400_000),
  port: whole(0, 65_535),
  // The name of an error class.
  error: text(/^(?:[A-Z][A-Za-z0-9]{0,63}|unknown)$/),
  // Such as ECONNREFUSED, a SQLSTATE, or the token claim that failed.
  code: text(/^(?:[A-Z][A-Z0-9_]{1,63}|[0-9A-Z]{5}|aud|exp|iat|iss|nbf|org_id|permissions|sub|typ)$/),
  // How many log lines did not reach the hosted service.
  dropped: whole(0, 1e9),
};

export type LogFields = { readonly [name in keyof typeof FIELDS]?: string | number | undefined };

/** Keeps the fields of the list whose value passes its check, and drops everything else, whatever the caller passes. */
export function redact(event: string, fields: LogFields = {}): Record<string, unknown> {
  const kept: Record<string, unknown> = { event: EVENTS.find((known) => known === event) ?? "unlisted event" };
  for (const [name, accepts] of Object.entries(FIELDS)) {
    const value = fields[name as keyof LogFields];
    if (accepts(value)) kept[name] = value;
  }
  return kept;
}
