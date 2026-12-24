import { Hono, type MiddlewareHandler } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startIssuer, type Issuer } from "../../dev/issuer.js";
import {
  callerToken,
  ingestKey,
  internal,
  publicRoute,
  requireDeclarations,
  requireOwnOrganization,
  requirePermission,
} from "../../src/api/auth.js";
import { UNREACHABLE_URL } from "../support/silent-postgres.js";
import { testApi, type TestApi } from "./support/test-api.js";

let issuer: Issuer;
let api: TestApi;
beforeAll(async () => {
  issuer = await startIssuer();
  api = testApi(UNREACHABLE_URL, issuer);
  api.app
    .get("/reports", callerToken, requirePermission("errors:read"), (c) => c.text("ok"))
    .post("/organizations/:organizationId/reports", callerToken, async (c) => {
      requireOwnOrganization(c.var.caller, c.req.param("organizationId"));
      const body = await c.req.json<{ organizationId?: unknown }>();
      requireOwnOrganization(c.var.caller, body.organizationId);
      return c.text("ok");
    })
    .get("/ingest", ingestKey, (c) => c.text("ok"))
    .get("/internal", internal, (c) => c.json(c.var.internal));
});
afterAll(async () => {
  await api.close();
  await issuer.close();
});

const authorization = async (claims = {}) => ({ Authorization: `Bearer ${await issuer.sign(claims)}` });
const lastLine = () => JSON.parse(api.lines.at(-1) ?? "") as Record<string, unknown>;

describe("the auth declaration of a route", () => {
  const ok = () => new Response("ok");
  const pass: MiddlewareHandler = (_c, next) => next();
  const nestedWithOnError = () => new Hono().get("/y", publicRoute, ok).onError(ok);

  it.each<[string, (app: Hono) => unknown]>([
    ["none", (app) => app.get("/x", ok)],
    ["none, in a nested app", (app) => app.route("/x", new Hono().get("/y", ok))],
    ["none, for every method", (app) => app.all("/x", ok)],
    ["none, for a method of its own", (app) => app.on("PURGE", "/x", ok)],
    ["none, on a middleware", (app) => app.use("/x/*", pass)],
    ["none, beside a declared method", (app) => app.get("/x", publicRoute, ok).post("/x", ok)],
    ["none, under a declared middleware", (app) => app.use("/x/*", callerToken as MiddlewareHandler).get("/x/y", ok)],
    // Hono wraps its handlers, and its handler would answer a refusal in place of the app's.
    ["hidden, in a nested app with its own error handler", (app) => app.route("/x", nestedWithOnError())],
    ["not first", (app) => app.get("/x", pass, publicRoute, ok)],
    ["two", (app) => app.get("/x", callerToken, publicRoute, ok)],
  ])("is refused: %s", (_name, register) => {
    const app = new Hono();
    register(app);
    expect(() => {
      requireDeclarations(app, []);
    }).toThrow("must start with its one auth declaration");
  });

  it("is accepted once, first, for each kind, and the app's own middleware needs none", () => {
    const app = new Hono();
    app.use(pass);
    app.get("/a", publicRoute, ok).get("/b", callerToken, pass, ok).get("/c", ingestKey, ok).post("/d", internal, ok);
    expect(() => {
      requireDeclarations(app, [pass]);
    }).not.toThrow();
  });
});

it("leaves only the health endpoints of the real API open", async () => {
  const real = testApi(UNREACHABLE_URL, issuer);
  const routes = new Set(
    real.app.routes.filter(({ path }) => path !== "/*").map(({ method, path }) => `${method} ${path}`),
  );
  const open: string[] = [];
  for (const route of routes) {
    const [method = "", path = ""] = route.split(" ");
    if ((await real.request(path, { method })).status !== 401) open.push(route);
  }
  expect(open).toEqual(["GET /health", "GET /health/ready"]);
  await real.close();
});

it.each([
  // Its real check has tests of its own, in intake.test.ts.
  { path: "/ingest", body: { code: "key_invalid" }, code: "KEY_FORMAT" },
  { path: "/internal", body: { error: "unauthorized" }, code: "typ" },
])("refuses a caller token on a route of another kind: $path", async ({ path, body, code }) => {
  const response = await api.request(path, { headers: await authorization() });
  expect([response.status, await response.json()]).toEqual([401, body]);
  expect(lastLine()).toMatchObject({ route: path, code });
});

describe("a route for pharn-api itself", () => {
  const call = (token: string, path = "/internal") =>
    api.request(path, { headers: { Authorization: `Bearer ${token}` } });

  it("gives its handler the organization of an internal token, and nothing else", async () => {
    const response = await call(await issuer.signInternal({ org_id: "org_a", sub: "user_test" }));
    expect([response.status, await response.json()]).toEqual([200, { organizationId: "org_a" }]);
  });

  it("refuses a call without a token", async () => {
    expect((await api.request("/internal")).status).toBe(401);
    expect(lastLine()).toMatchObject({ code: "NO_TOKEN" });
  });

  it.each([
    ["org_id", { org_id: "org a" }],
    ["org_id", { org_id: undefined }],
    ["aud", { aud: "pharn-api" }],
    ["iss", { iss: "https://other.example" }],
    ["exp", { exp: undefined }],
  ])("refuses an internal token with a wrong %s: %j", async (code, claims) => {
    expect((await call(await issuer.signInternal(claims))).status).toBe(401);
    expect(lastLine()).toMatchObject({ code });
  });

  it("does not let an internal token pass as a caller, even with permissions", async () => {
    const token = await issuer.signInternal({ sub: "user_test", permissions: ["errors:read"] });
    expect((await call(token, "/reports")).status).toBe(401);
    expect(lastLine()).toMatchObject({ code: "typ" });
  });
});

it("refuses HEAD like GET", async () => {
  expect((await api.request("/reports", { method: "HEAD" })).status).toBe(401);
});

it("answers 403 without the permission that a route requires", async () => {
  const without = await api.request("/reports", { headers: await authorization({ permissions: ["errors:write"] }) });
  expect([without.status, await without.json()]).toEqual([403, { error: "forbidden" }]);
  expect(lastLine()).toMatchObject({ level: "info", route: "/reports", code: "PERMISSION" });
  const having = await api.request("/reports", { headers: await authorization({ permissions: ["errors:read"] }) });
  expect(having.status).toBe(200);
});

it.each([
  { url: "org_a", body: { organizationId: "org_a" }, status: 200 },
  { url: "org_b", body: { organizationId: "org_a" }, status: 403 },
  { url: "org_a", body: { organizationId: "org_b" }, status: 403 },
  { url: "org_a", body: { organizationId: ["org_a"] }, status: 403 },
  { url: "org_a", body: {}, status: 403 },
])("compares an organization id in the URL and the body with the token's: %j", async ({ url, body, status }) => {
  const response = await api.request(`/organizations/${url}/reports`, {
    method: "POST",
    headers: await authorization({ org_id: "org_a" }),
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(status);
  if (status === 403) expect(lastLine()).toMatchObject({ code: "ORGANIZATION" });
});
