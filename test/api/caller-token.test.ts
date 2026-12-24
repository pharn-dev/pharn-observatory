import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startIssuer, type Issuer } from "../../dev/issuer.js";
import { callerToken } from "../../src/api/auth.js";
import { silentPostgres, UNREACHABLE_URL } from "../support/silent-postgres.js";
import { testApi, type TestApi } from "./support/test-api.js";

const now = () => Math.floor(Date.now() / 1000);
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

let issuer: Issuer;
let api: TestApi;
const cleanups: (() => Promise<void>)[] = [];

/** The API with a stub route that answers with the caller its handler sees. */
function stubApi(trusted: { url: string; jwksUrl: string }): TestApi {
  const created = testApi(UNREACHABLE_URL, trusted);
  created.app.get("/caller", callerToken, (c) => {
    const { permissions, ...rest } = c.var.caller;
    return c.json({ ...rest, permissions: [...permissions] });
  });
  cleanups.push(() => created.close());
  return created;
}

beforeEach(async () => {
  issuer = await startIssuer();
  cleanups.push(() => issuer.close());
  api = stubApi(issuer);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const call = (token: string, to = api) => to.request("/caller", { headers: { Authorization: `Bearer ${token}` } });
const lastLine = ({ lines } = api) => JSON.parse(lines.at(-1) ?? "") as Record<string, unknown>;

async function expectRefusal(response: Response, status: number, error: string): Promise<void> {
  expect([response.status, await response.json()]).toEqual([status, { error }]);
  expect(response.headers.get("X-Request-Id")).toBe(lastLine().requestId);
}

it("gives the handler the organization and the permissions of a valid token, and no user id", async () => {
  const response = await call(await issuer.sign({ org_id: "org_a", permissions: ["errors:read"] }));
  expect([response.status, await response.json()]).toEqual([
    200,
    { organizationId: "org_a", permissions: ["errors:read"] },
  ]);
});

describe("a call without a token", () => {
  it.each([undefined, "", "Bearer", "Bearer a b", "Basic dXNlcjpwYXNz"])("gets 401: %j", async (header) => {
    const response = await api.request("/caller", header === undefined ? {} : { headers: { Authorization: header } });
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    await expectRefusal(response, 401, "unauthorized");
    expect(lastLine()).toMatchObject({ level: "info", route: "/caller", status: 401, code: "NO_TOKEN" });
  });
});

describe("a token that is not valid gets 401", () => {
  it.each<[string, string, () => Promise<string>]>([
    ["expired", "ERR_JWT_EXPIRED", () => issuer.sign({ iat: now() - 60, exp: now() - 11 })],
    ["for another audience", "aud", () => issuer.sign({ aud: "pharn-api" })],
    ["for this audience and another", "aud", () => issuer.sign({ aud: ["pharn-api", "observatory"] })],
    ["for a list of this audience alone", "aud", () => issuer.sign({ aud: ["observatory"] })],
    ["of another issuer", "iss", () => issuer.sign({ iss: "https://other.example" })],
    ["without an expiry", "exp", () => issuer.sign({ exp: undefined })],
    ["without an issue time", "iat", () => issuer.sign({ iat: undefined })],
    ["too old, whatever its expiry", "ERR_JWT_EXPIRED", () => issuer.sign({ iat: now() - 311, exp: now() + 9999 })],
    ["issued in the future", "iat", () => issuer.sign({ iat: now() + 60 })],
    ["of another type", "typ", () => issuer.sign({}, { typ: "JWT" })],
    ["without a key id", "ERR_JWKS_NO_MATCHING_KEY", () => issuer.sign({}, { kid: undefined })],
    ["with an unknown key id", "ERR_JWKS_NO_MATCHING_KEY", () => issuer.sign({}, { kid: "other" })],
    ["not a JWT", "ERR_JWS_INVALID", () => Promise.resolve("garbage")],
  ])("%s", async (_name, code, token) => {
    await expectRefusal(await call(await token()), 401, "unauthorized");
    expect(lastLine()).toMatchObject({ level: "info", status: 401, code });
  });

  it("signed with another key", async () => {
    const other = await startIssuer();
    cleanups.push(() => other.close());
    await expectRefusal(await call(await other.sign({ iss: issuer.url })), 401, "unauthorized");
    expect(lastLine().code).toBe("ERR_JWS_SIGNATURE_VERIFICATION_FAILED");
  });

  it("changed after it was signed", async () => {
    const [header, , signature] = (await issuer.sign()).split(".");
    const [, payload] = (await issuer.sign({ org_id: "org_b" })).split(".");
    await expectRefusal(await call([header, payload, signature].join(".")), 401, "unauthorized");
    expect(lastLine().code).toBe("ERR_JWS_SIGNATURE_VERIFICATION_FAILED");
  });

  it("with no signature or a symmetric one", async () => {
    const [, payload = ""] = (await issuer.sign()).split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<string, unknown>;
    const header = { typ: "caller+jwt", kid: "local" };
    const symmetric = new SignJWT(claims).setProtectedHeader({ ...header, alg: "HS256" }).sign(new Uint8Array(32));
    for (const token of [`${encode({ ...header, alg: "none" })}.${payload}.`, await symmetric]) {
      await expectRefusal(await call(token), 401, "unauthorized");
      expect(lastLine().code).toBe("ERR_JOSE_ALG_NOT_ALLOWED");
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ["org_id", { org_id: "org a" }],
    ["org_id", { org_id: undefined }],
    ["org_id", { org_id: ["org_a"] }],
    ["permissions", { permissions: "errors:read" }],
    ["permissions", { permissions: ["errors:read", 1] }],
    ["permissions", { permissions: undefined }],
    ["sub", { sub: undefined }],
    ["sub", { sub: "" }],
  ])("with a wrong %s: %j", async (code, claims) => {
    await expectRefusal(await call(await issuer.sign(claims)), 401, "unauthorized");
    expect(lastLine()).toMatchObject({ level: "info", status: 401, error: "Refusal", code });
  });
});

it("tolerates a clock that is a few seconds off", async () => {
  expect((await call(await issuer.sign({ iat: now() + 5 }))).status).toBe(200);
  expect((await call(await issuer.sign({ exp: now() - 5 }))).status).toBe(200);
});

describe("the key set", () => {
  const server = async (listener: RequestListener) => {
    const http = createServer(listener).listen(0, "127.0.0.1");
    await once(http, "listening");
    cleanups.push(async () => {
      http.close();
      http.closeAllConnections();
      await once(http, "close");
    });
    return `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
  };

  const expectUnavailable = async (jwksUrl: string) => {
    api = stubApi({ url: issuer.url, jwksUrl });
    await expectRefusal(await call(await issuer.sign()), 503, "unavailable");
    expect(lastLine()).toMatchObject({ level: "error", status: 503 });
  };

  it("gives 503, not 401, when nothing answers, and the log says why", async () => {
    const gone = await startIssuer();
    await gone.close();
    await expectUnavailable(gone.jwksUrl);
    expect(lastLine().code).toBe("ECONNREFUSED");
  });

  it("gives 503 for a redirect, which is not followed", async () => {
    await expectUnavailable(
      await server((_request, response) => response.writeHead(302, { Location: issuer.jwksUrl }).end()),
    );
  });

  it.each([
    ["{}", { error: "JWKSInvalid", code: "ERR_JWKS_INVALID" }],
    ["<html>", { error: "SyntaxError", code: "ERR_JOSE_GENERIC" }],
  ])("gives 503 for a body that is not a key set, and the log says why: %s", async (body, why) => {
    await expectUnavailable(await server((_request, response) => response.end(body)));
    expect(lastLine()).toMatchObject(why);
  });

  it("gives 503 after 3 seconds of silence", { timeout: 20_000 }, async () => {
    const silent = await silentPostgres();
    cleanups.push(() => silent.close());
    const start = performance.now();
    await expectUnavailable(`http://${new URL(silent.url).host}/`);
    expect(performance.now() - start).toBeLessThan(4500);
    expect(lastLine()).toMatchObject({ error: "TimeoutError", code: "ERR_JWKS_TIMEOUT" });
  });

  it("is not fetched for every call while it is down, and is used again once it is back", async () => {
    let status = 500;
    let fetches = 0;
    const jwks = await (await fetch(issuer.jwksUrl)).text();
    const jwksUrl = await server((_request, response) => {
      fetches += 1;
      response.writeHead(status).end(jwks);
    });
    await expectUnavailable(jwksUrl);
    for (let i = 0; i < 20; i += 1) {
      expect((await call(await issuer.sign({}, { kid: "other" }))).status).toBe(503);
    }
    expect(lastLine().code).toBe("KEY_SET_WAIT");
    expect(fetches).toBe(1);

    status = 200;
    await vi.waitFor(async () => expect((await call(await issuer.sign())).status).toBe(200), 3000);
    expect(fetches).toBe(2);
  });

  it("is fetched once, and again for an unknown key id only after 30 seconds", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const fetched = vi.spyOn(globalThis, "fetch");
    const unknown = async () => call(await issuer.sign({}, { kid: "other" }));

    for (let i = 0; i < 2; i += 1) expect((await call(await issuer.sign())).status).toBe(200);
    for (let i = 0; i < 2; i += 1) expect((await unknown()).status).toBe(401);
    expect(fetched).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(31_000);
    for (let i = 0; i < 2; i += 1) expect((await unknown()).status).toBe(401);
    expect(fetched).toHaveBeenCalledTimes(2);
  });
});

it("logs no token, no user id, no organization id and no host, accepted or refused", async () => {
  const claims = { sub: "secret-user", org_id: "secret-org", permissions: ["secret-permission"] };
  const other = { ...claims, iss: "https://secret-host.example", aud: "secret-audience" };
  const tokens = [
    await issuer.sign(claims),
    await issuer.sign(other),
    await issuer.sign({ ...claims, org_id: "secret org" }),
  ];
  for (const token of tokens) await call(token);
  const gone = await startIssuer();
  await gone.close();
  const down = stubApi({ url: issuer.url, jwksUrl: gone.jwksUrl });
  await call(tokens[0] ?? "", down);

  const lines = [...api.lines, ...down.lines];
  expect(lines.map((line) => (JSON.parse(line) as { status: number }).status)).toEqual([200, 401, 401, 503]);
  for (const hidden of [...tokens, "secret", "Bearer", "127.0.0.1"]) expect(lines.join()).not.toContain(hidden);
});
