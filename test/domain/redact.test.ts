import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/domain/log.js";
import { NEVER_STORED } from "../../src/domain/never-stored.js";
import { redact, type LogEvent, type LogFields } from "../../src/domain/redact.js";

/** What each entry of the list looks like. A new entry fails the typecheck until it has one. */
const EXAMPLES: Record<(typeof NEVER_STORED)[number], string> = {
  "error message": "Cannot read properties of undefined (reading 'email')",
  "raw stack text": "TypeError: x\n    at load (app.ts:4:2)",
  "variable values": "ada@example.com",
  "request path": "/users/42",
  "request query": "?token=abc&page=2",
  headers: "Bearer eyJhbGciOiJFUzI1NiJ9.e30.x",
  bodies: '{"card":"4242"}',
  cookies: "session=abc123",
  "user ids": "user_2abCD",
  "session ids": "sess_9f8e7d",
  "IP addresses": "203.0.113.7",
  "host names": "db.internal.example",
  "environment values": "postgresql://someone:hunter2@db/postgres",
  "absolute paths": "/home/ada/app.ts",
  "source code": "const total = price * 2;",
  "source maps": "app.js.map",
};

/** Every field with values that the service logs today. */
const LOGGED: Record<keyof LogFields, readonly (string | number)[]> = {
  requestId: ["0b9f6c1e-3c1f-4a52-9d53-0f6f5f0f8a11"],
  method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  route: ["/", "/*", "/health/ready", "/things/:id", "/v1/error-groups/:groupId/*"],
  status: [100, 503],
  durationMs: [0, 2001],
  port: [0, 4100, 65535],
  error: ["Error", "TimeoutError", "PostgresError", "unknown"],
  code: ["ECONNREFUSED", "42P01", "ERR_JWT_EXPIRED", "NO_TOKEN", "aud", "org_id", "permissions"],
  dropped: [1, 1000],
};

const line = (event: string, fields: object) => {
  let written = "";
  createLogger((text) => (written = text)).info(event as LogEvent, fields);
  return written;
};

describe("the redaction", () => {
  it("has an example for every entry of the never-stored list", () => {
    expect(Object.keys(EXAMPLES)).toEqual([...NEVER_STORED]);
  });

  it.each([...NEVER_STORED])("drops %s", (entry) => {
    const value = EXAMPLES[entry];
    const absent = JSON.stringify(value).slice(1, -1);

    // As a field of its own, under any spelling of its name.
    const camelCase = entry.toLowerCase().replace(/ (\w)/g, (_, letter: string) => letter.toUpperCase());
    const own = line("request", { [entry]: value, [camelCase]: value, status: 200 });
    expect(Object.keys(JSON.parse(own) as object)).toEqual(["time", "level", "event", "status"]);
    expect(own).not.toContain(absent);

    // As the value of each field that is allowed, and as the event.
    for (const name of Object.keys(LOGGED)) {
      expect(redact("request", { [name]: value }), name).toEqual({ event: "request" });
    }
    expect(line(value, {})).not.toContain(absent);
    expect(redact(value)).toEqual({ event: "unlisted event" });
  });

  it("keeps what the service logs", () => {
    for (const [name, values] of Object.entries(LOGGED)) {
      for (const value of values)
        expect(redact("request", { [name]: value })).toEqual({ event: "request", [name]: value });
    }
  });

  it.each([
    { status: "200" },
    { status: 42 },
    { port: 4100.5 },
    { durationMs: Number.NaN },
    { method: "PROPFIND" },
    { route: `/${"a".repeat(200)}` },
    { route: "/orders/abc.json" },
    { code: { secret: 1 } as unknown as string },
  ])("drops a value that its field cannot have: %j", (fields) => {
    expect(redact("request", fields)).toEqual({ event: "request" });
  });

  it("does not let a field replace the time or the level", () => {
    expect(JSON.parse(line("request", { time: "x", level: "x" }))).toMatchObject({
      time: expect.stringMatching(/^\d{4}-/) as string,
      level: "info",
    });
  });
});
