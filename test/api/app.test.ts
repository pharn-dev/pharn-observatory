import { HTTPException } from "hono/http-exception";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NEVER_STORED } from "../../src/domain/never-stored.js";
import { redact } from "../../src/domain/redact.js";
import { silentPostgres, UNREACHABLE_URL } from "../support/silent-postgres.js";
import { testApi, type TestApi } from "./support/test-api.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function api(url = UNREACHABLE_URL): TestApi {
  const created = testApi(url);
  cleanups.push(() => created.close());
  return created;
}

const lastLine = ({ lines }: TestApi) => JSON.parse(lines.at(-1) ?? "") as Record<string, unknown>;

describe("the health endpoints without a database", () => {
  it("answer 200 for the process and 503 for the database, and only the log says why", async () => {
    const down = api();
    const health = await down.request("/health");
    expect([health.status, await health.json()]).toEqual([200, { status: "ok" }]);

    const ready = await down.request("/health/ready");
    expect([ready.status, await ready.json()]).toEqual([503, { status: "unavailable" }]);
    expect(lastLine(down)).toMatchObject({ level: "error", route: "/health/ready", code: "ECONNREFUSED" });
  });

  it.each([{ login: false }, { login: true }])(
    "answer within the 2 seconds when the database is silent: %j",
    { timeout: 20_000 },
    async (options) => {
      const postgres = await silentPostgres(options);
      const silent = api(postgres.url);
      // Runs before the API closes, which would wait 5 s for a server that is silent but still there.
      cleanups.push(() => postgres.close());

      const start = performance.now();
      const ready = silent.request("/health/ready");
      expect((await silent.request("/health")).status).toBe(200);
      expect((await ready).status).toBe(503);
      expect(performance.now() - start).toBeLessThan(2500);
      expect(lastLine(silent)).toMatchObject({ status: 503, error: "TimeoutError" });
    },
  );
});

describe("the request id", () => {
  const idFor = async (sent?: string) => {
    const tested = api();
    const response = await tested.request("/health", sent === undefined ? {} : { headers: { "X-Request-Id": sent } });
    const id = response.headers.get("X-Request-Id");
    expect(lastLine(tested).requestId).toBe(id);
    return id;
  };

  it("is the caller's when that is a UUID", async () => {
    const id = "0b9f6c1e-3c1f-4a52-9d53-0f6f5f0f8a11";
    expect(await idFor(id)).toBe(id);
  });

  it.each([undefined, "", "user_123", "a".repeat(300), `${"0b9f6c1e-3c1f-4a52-9d53-0f6f5f0f8a11"},x`])(
    "is a new one in place of %j",
    async (sent) => {
      const id = await idFor(sent);
      expect(id).toMatch(UUID);
      expect(id).not.toBe(sent);
    },
  );
});

describe("an answer without a route's own response", () => {
  it("is JSON for an unknown path, which the log leaves out", async () => {
    const tested = api();
    const response = await tested.request("/users/42?token=x");
    expect([response.status, await response.json()]).toEqual([404, { error: "not_found" }]);
    expect(lastLine(tested)).toMatchObject({ level: "info", route: "/*", status: 404 });
    expect(tested.lines.join()).not.toMatch(/users|42\?|token/);
  });

  it("keeps the status and the request id when a route throws an HTTP error", async () => {
    const tested = api();
    tested.app.get("/refuses", () => {
      throw new HTTPException(400, { message: "bad" });
    });
    const response = await tested.request("/refuses");
    expect([response.status, await response.text()]).toEqual([400, "bad"]);
    expect(response.headers.get("X-Request-Id")).toMatch(UUID);
    expect(lastLine(tested)).toMatchObject({ level: "info", route: "/refuses", status: 400 });
  });
});

it("has only routes whose pattern the redaction lets through", () => {
  for (const { path } of api().app.routes) expect(redact("request", { route: path })).toHaveProperty("route", path);
});

/** A made-up value for everything the service never logs. A new entry of the list fails the typecheck until it has one. */
const SECRETS: Record<(typeof NEVER_STORED)[number], string> = {
  "error message": "secret-message",
  "raw stack text": "secret-stack",
  "variable values": "secret-variable",
  "request path": "secret-path",
  "request query": "secret-query",
  headers: "secret-header",
  bodies: "secret-body",
  cookies: "secret-cookie",
  "user ids": "secret-user",
  "session ids": "secret-session",
  "IP addresses": "203.0.113.7",
  "host names": "secret-host.example",
  "environment values": "secret-environment",
  "absolute paths": "/home/secret-absolute/app.ts",
  "source code": "secret-source()",
  "source maps": "secret.js.map",
};

it("logs nothing of the never-stored list for a request that carries all of it and fails", async () => {
  const consoleError = vi.spyOn(console, "error");
  vi.stubEnv("SECRET", SECRETS["environment values"]);
  cleanups.push(async () => {
    vi.unstubAllEnvs();
    consoleError.mockRestore();
    return Promise.resolve();
  });

  const tested = api();
  let body = "";
  tested.app.post("/things/:id", async (c) => {
    body = await c.req.text();
    const error = new Error(
      [SECRETS["error message"], SECRETS["variable values"], process.env.SECRET, c.req.param("id"), body].join(" "),
    );
    error.stack = [SECRETS["raw stack text"], SECRETS["absolute paths"], SECRETS["source code"]].join("\n");
    throw error;
  });

  const response = await tested.request(
    `http://${SECRETS["host names"]}/things/${SECRETS["request path"]}?q=${SECRETS["request query"]}`,
    {
      method: "POST",
      body: `${SECRETS.bodies} ${SECRETS["source maps"]}`,
      headers: {
        Authorization: `Bearer ${SECRETS.headers}`,
        Cookie: `session=${SECRETS.cookies}`,
        "X-Forwarded-For": SECRETS["IP addresses"],
        "X-Request-Id": SECRETS["session ids"],
        "X-User-Id": SECRETS["user ids"],
      },
    },
  );

  // The route did get the secrets, so their absence below means something.
  expect(body).toContain(SECRETS.bodies);
  expect([response.status, await response.json()]).toEqual([500, { error: "internal" }]);
  expect(consoleError).not.toHaveBeenCalled();
  expect(tested.lines).toHaveLength(1);
  for (const [name, secret] of Object.entries(SECRETS)) expect(tested.lines[0], name).not.toContain(secret);
  expect(lastLine(tested)).toEqual({
    time: expect.any(String) as string,
    level: "error",
    event: "request",
    requestId: expect.stringMatching(UUID) as string,
    method: "POST",
    route: "/things/:id",
    status: 500,
    durationMs: expect.any(Number) as number,
    error: "Error",
  });
});
