import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startIssuer, type Issuer } from "../../dev/issuer.js";
import { MAX_LIVE_KEYS } from "../../src/domain/ingest-key.js";
import { copyKey } from "../storage/support/rows.js";
import { NO_DATABASE, SETUP_TIMEOUT } from "../storage/support/test-database.js";
import { payload } from "../support/errors-payload.js";
import { UNREACHABLE_URL } from "../support/silent-postgres.js";
import { createTestApi, testApi, type TestApi } from "./support/test-api.js";

const KEYS = "/v1/ingest-keys";

let issuer: Issuer;
beforeAll(async () => {
  issuer = await startIssuer();
});
afterAll(() => issuer.close());

interface Call {
  readonly method?: string;
  readonly body?: unknown;
  readonly organization?: string;
  readonly permissions?: string[];
}

async function call(api: TestApi, path: string, options: Call = {}): Promise<Response> {
  const { method = "GET", body, organization = "org_a", permissions = ["ingest:manage"] } = options;
  const headers = { Authorization: `Bearer ${await issuer.sign({ org_id: organization, permissions })}` };
  return api.request(path, { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) });
}

describe("the API for ingest keys, before any query", () => {
  let api: TestApi;
  beforeAll(() => {
    api = testApi(UNREACHABLE_URL, issuer);
  });
  afterAll(() => api.close());

  it.each([
    ["GET", KEYS],
    ["POST", KEYS],
    ["POST", `${KEYS}/${randomUUID()}/revoke`],
  ])("needs a token with ingest:manage: %s %s", async (method, path) => {
    expect((await api.request(path, { method })).status).toBe(401);
    expect((await call(api, path, { method, permissions: ["errors:read"] })).status).toBe(403);
  });

  it.each([
    undefined,
    {},
    { githubRepoId: "777", environment: "production" },
    { githubRepoId: 0, environment: "production" },
    { githubRepoId: 777, environment: "dev" },
    { githubRepoId: 777, environment: "production", organizationId: "org_b" },
    { githubRepoId: 777, environment: "production".padEnd(2000, "x") },
  ])("refuses to make a key from %j", async (body) => {
    const response = await call(api, KEYS, { method: "POST", body });
    expect([response.status, await response.json()]).toEqual([400, { error: "bad_request" }]);
  });

  it("answers 404 for an id that cannot be one", async () => {
    expect((await call(api, `${KEYS}/42/revoke`, { method: "POST" })).status).toBe(404);
  });
});

describe.skipIf(NO_DATABASE)("the API for ingest keys", () => {
  let api: Awaited<ReturnType<typeof createTestApi>>;
  beforeAll(async () => {
    api = await createTestApi(issuer);
  }, SETUP_TIMEOUT);
  afterAll(() => api?.close());
  beforeEach(() => api.testDatabase.client`truncate organizations cascade`);

  const make = async (organization?: string) => {
    const body = { githubRepoId: 777, environment: "staging" };
    const response = await call(api, KEYS, {
      method: "POST",
      body,
      ...(organization !== undefined && { organization }),
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    return (await response.json()) as { id: string; key: string; visiblePrefix: string };
  };
  const list = async (organization = "org_a") => (await call(api, KEYS, { organization })).json();
  const sendErrors = async (key: string) => {
    const headers = { Authorization: `Bearer ${key}` };
    return (await api.request("/api/v1/errors", { method: "POST", headers, body: JSON.stringify(payload()) })).status;
  };

  it("makes a key that works until it is revoked, and shows it once", async () => {
    const { id, key, visiblePrefix } = await make();
    expect(key).toMatch(/^pharn_ik_[A-Za-z0-9_-]{43}$/);
    expect(visiblePrefix).toBe(key.slice(0, 17));
    expect(await sendErrors(key)).toBe(200);

    const time = expect.stringMatching(/^\d{4}-.*Z$/) as string;
    const listed = { id, githubRepoId: 777, environment: "staging", visiblePrefix, createdAt: time, lastUsedAt: time };
    expect(await list()).toEqual({ keys: [{ ...listed, revokedAt: null }] });

    expect((await call(api, `${KEYS}/${id}/revoke`, { method: "POST" })).status).toBe(204);
    expect(await sendErrors(key)).toBe(401);
    expect(await list()).toEqual({ keys: [{ ...listed, revokedAt: time }] });
    expect((await call(api, `${KEYS}/${id}/revoke`, { method: "POST" })).status).toBe(404);

    // Neither the key nor its hash is anywhere but in the first answer and, for the hash, in its column.
    expect(api.lines.join("\n")).not.toContain(key.slice(17));
    const [row] = await api.testDatabase.client`select * from ingest_keys`;
    expect(JSON.stringify(row)).not.toContain(key.slice(17));
  });

  it("lets an organization neither see nor revoke the key of another", async () => {
    const { id, key } = await make("org_b");
    expect(await list()).toEqual({ keys: [] });
    expect((await call(api, `${KEYS}/${id}/revoke`, { method: "POST" })).status).toBe(404);
    expect(await sendErrors(key)).toBe(200);
  });

  it("answers 409 at 50 live keys", async () => {
    for (let made = 0; made < MAX_LIVE_KEYS; made += 1) await copyKey(api.testDatabase.client);
    const body = { githubRepoId: 777, environment: "production" };
    const response = await call(api, KEYS, { method: "POST", body });
    expect([response.status, await response.json()]).toEqual([409, { error: "limit_reached" }]);
  });
});
