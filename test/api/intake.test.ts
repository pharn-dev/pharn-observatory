import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ErrorsPayload } from "../../src/domain/production-errors/payload.js";
import { generateIngestKey } from "../../src/domain/ingest-key.js";
import { NEVER_STORED } from "../../src/domain/never-stored.js";
import { copyKey } from "../storage/support/rows.js";
import { NO_DATABASE, SETUP_TIMEOUT } from "../storage/support/test-database.js";
import {
  COMMIT_1,
  COMMIT_2,
  fullPayload,
  group,
  NOW,
  payload,
  SIGNATURE_A,
  SIGNATURE_B,
} from "../support/errors-payload.js";
import { silentPostgres, UNREACHABLE_URL } from "../support/silent-postgres.js";
import { createTestApi, testApi, type TestApi } from "./support/test-api.js";

const PATH = "/api/v1/errors";
const MIB = 1024 * 1024;

const send = (api: TestApi, key: string, body: unknown, headers: Record<string, string> = {}) =>
  api.request(PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** A body without a Content-Length, and how much of it was read. */
async function stream(api: TestApi, key: string, bytes: number, headers: Record<string, string> = {}) {
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  let read = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (read >= bytes) {
          controller.close();
          return;
        }
        read += chunk.byteLength;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  const init = {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, ...headers },
    body,
    duplex: "half",
  } as const;
  return { response: await api.request(PATH, init), read };
}

const answer = async (response: Response) => [response.status, await response.json()];
const lastLine = (api: TestApi) => JSON.parse(api.lines.at(-1) ?? "") as Record<string, unknown>;

describe("the intake without a database", () => {
  const { key } = generateIngestKey();

  it.each([
    ["no key", {}, "NO_KEY"],
    ["another scheme", { Authorization: `Basic ${key}` }, "KEY_FORMAT"],
    ["a key that is cut", { Authorization: `Bearer ${key.slice(0, -1)}` }, "KEY_FORMAT"],
    ["text after the key", { Authorization: `Bearer ${key} x` }, "KEY_FORMAT"],
  ])("refuses %s before it asks for one", async (_name, headers, code) => {
    const api = testApi(UNREACHABLE_URL);
    const response = await api.request(PATH, { method: "POST", headers, body: "{}" });
    expect(await answer(response)).toEqual([401, { code: "key_invalid" }]);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(lastLine(api)).toMatchObject({ route: PATH, status: 401, code });
    await api.close();
  });

  it("answers 503 when the key and the limits cannot be checked, and reads no body", async () => {
    const api = testApi(UNREACHABLE_URL);
    const { response, read } = await stream(api, key, MIB);
    expect(await answer(response)).toEqual([503, { code: "unavailable" }]);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(read).toBe(0);
    expect(lastLine(api)).toMatchObject({ level: "error", code: "ECONNREFUSED" });
    await api.close();
  });

  it.each([false, true])("answers 503 within 2.5 s when the database is silent (after a login: %s)", async (login) => {
    const postgres = await silentPostgres({ login });
    const api = testApi(postgres.url);
    const start = performance.now();
    expect(await answer(await send(api, key, payload()))).toEqual([503, { code: "unavailable" }]);
    expect(performance.now() - start).toBeLessThan(2500);
    expect(lastLine(api)).toMatchObject({ error: "TimeoutError" });
    await postgres.close();
    await api.close();
  });
});

describe.skipIf(NO_DATABASE)("the intake", () => {
  let api: Awaited<ReturnType<typeof createTestApi>>;
  let key: string;
  beforeAll(async () => {
    api = await createTestApi();
  }, SETUP_TIMEOUT);
  afterAll(() => api?.close());
  beforeEach(async () => {
    await api.testDatabase.client`truncate organizations cascade`;
    key = await copyKey(api.testDatabase.client);
  });

  const errors = async () => [
    ...(await api.testDatabase.client`
      select organization_id, github_repo_id::int, environment, signature, class_name, error_code, origin, frames,
        runtime_name, runtime_version, count::int, first_seen_at, last_seen_at
      from production_errors order by signature`),
  ];
  const commits = async () => [
    ...(await api.testDatabase.client`
      select e.signature, c.commit_sha, c.count::int, c.first_seen_at, c.last_seen_at
      from production_error_commits c join production_errors e on e.id = c.production_error_id
      order by e.signature, c.commit_sha`),
  ];

  /** What pharn-app stores for the same bodies: the rows that its own tests expect. */
  it("stores the groups that pharn-app stores for the same body", async () => {
    const body = payload([
      group({ count: 3, firstSeen: NOW - 60_000, lastSeen: NOW - 30_000 }),
      group({ commit: COMMIT_2, count: 2, firstSeen: NOW - 50_000, lastSeen: NOW - 20_000 }),
      group({
        signature: SIGNATURE_B,
        class: "RangeError",
        code: undefined,
        origin: "rejection",
        commit: undefined,
        frames: [{ inApp: false, function: "next" }],
        count: 1,
        firstSeen: NOW - 10_000,
        lastSeen: NOW - 10_000,
      }),
    ]);
    const response = await send(api, key, body);
    expect(await answer(response)).toEqual([200, { errors: 2, commits: 2 }]);
    expect(response.headers.get("Cache-Control")).toBe("no-store");

    const source = {
      organization_id: "org_a",
      github_repo_id: 777,
      environment: "production",
      runtime_name: "node",
      runtime_version: "22.11.0",
    };
    expect(await errors()).toEqual([
      {
        ...source,
        signature: SIGNATURE_A,
        class_name: "TypeError",
        error_code: "ERR_INVALID_ARG_TYPE",
        origin: "uncaught",
        frames: [
          { inApp: true, path: "src/server/handler.ts", line: 42, column: 7, function: "handleRequest" },
          { inApp: false, function: "Module._compile" },
        ],
        count: 5,
        first_seen_at: new Date(NOW - 60_000),
        last_seen_at: new Date(NOW - 20_000),
      },
      {
        ...source,
        signature: SIGNATURE_B,
        class_name: "RangeError",
        error_code: null,
        origin: "rejection",
        frames: [{ inApp: false, function: "next" }],
        count: 1,
        first_seen_at: new Date(NOW - 10_000),
        last_seen_at: new Date(NOW - 10_000),
      },
    ]);
    expect(await commits()).toEqual([
      {
        signature: SIGNATURE_A,
        commit_sha: COMMIT_2,
        count: 2,
        first_seen_at: new Date(NOW - 50_000),
        last_seen_at: new Date(NOW - 20_000),
      },
      {
        signature: SIGNATURE_A,
        commit_sha: COMMIT_1,
        count: 3,
        first_seen_at: new Date(NOW - 60_000),
        last_seen_at: new Date(NOW - 30_000),
      },
    ]);
  });

  it("takes every field that a body may have", async () => {
    expect(await answer(await send(api, key, fullPayload()))).toEqual([200, { errors: 2, commits: 1 }]);
    expect((await errors()).map(({ frames }) => frames as unknown)).toEqual(
      fullPayload().groups.map(({ frames }) => frames),
    );
  });

  it("takes a body without errors, and stores nothing", async () => {
    expect(await answer(await send(api, key, payload([])))).toEqual([200, { errors: 0, commits: 0 }]);
    expect(await errors()).toEqual([]);
  });

  it("stores what Phargus 0.4.0 sends, for the repository and the environment of a key from pharn-app", async () => {
    // Written by the payload builder and the sender of its tag v0.4.0.
    const text = readFileSync("test/fixtures/phargus-0.4.0.json", "utf8");
    const { runtime, groups } = JSON.parse(text) as ErrorsPayload;
    const staging = await copyKey(api.testDatabase.client, { repository: 4242, environment: "staging" });
    expect(await answer(await send(api, staging, text))).toEqual([200, { errors: 2, commits: 2 }]);
    expect(await errors()).toEqual(
      groups.map(({ signature, class: className, code, origin, frames, count, firstSeen, lastSeen }) => ({
        organization_id: "org_a",
        github_repo_id: 4242,
        environment: "staging",
        signature,
        class_name: className,
        error_code: code ?? null,
        origin,
        frames,
        runtime_name: runtime.name,
        runtime_version: runtime.version,
        count,
        first_seen_at: new Date(firstSeen),
        last_seen_at: new Date(lastSeen),
      })),
    );
  });

  it("refuses a key that nobody has, and one that is revoked", async () => {
    expect(await answer(await send(api, generateIngestKey().key, payload()))).toEqual([401, { code: "key_invalid" }]);
    await api.testDatabase.client`update ingest_keys set revoked_at = now()`;
    expect(await answer(await send(api, key, payload()))).toEqual([401, { code: "key_invalid" }]);
    expect(lastLine(api)).toMatchObject({ code: "KEY_UNKNOWN" });
    expect(await errors()).toEqual([]);
  });

  it("refuses a bad body with what is wrong, and stores nothing of it", async () => {
    const refused = async (body: unknown) => answer(await send(api, key, body));
    expect(await refused("{nope")).toEqual([400, { code: "body_invalid" }]);
    // The organization, the repository and the environment are the key's: the body has no field for them.
    for (const field of ["organizationId", "repositoryId", "environment"]) {
      const expected = { code: "payload_invalid", field: `/${field}`, problem: "unknown_field" };
      expect(await refused({ ...payload(), [field]: "org_b" })).toEqual([422, expected]);
    }
    expect(lastLine(api)).toMatchObject({ level: "info", status: 422, code: "UNKNOWN_FIELD" });
    for (const entry of NEVER_STORED) {
      const field = entry.replace(/ (\w)/g, (_, letter: string) => letter.toUpperCase());
      expect((await refused(payload([{ ...group(), [field]: "x" }])))[0], entry).toBe(422);
    }
    expect(await errors()).toEqual([]);
  });

  it("refuses a body over 1 MiB before it reads all of it", async () => {
    const declared = await stream(api, key, 4 * MIB, { "Content-Length": String(4 * MIB) });
    expect(await answer(declared.response)).toEqual([413, { code: "too_large" }]);
    expect(declared.read).toBe(0);
    const undeclared = await stream(api, key, 4 * MIB);
    expect(await answer(undeclared.response)).toEqual([413, { code: "too_large" }]);
    expect(undeclared.read).toBeLessThanOrEqual(MIB + 2 * 64 * 1024);
  });

  it("answers 503 when the errors cannot be written", { timeout: 15_000 }, async () => {
    await api.testDatabase.client.begin(async (transaction) => {
      await transaction`lock table production_errors in access exclusive mode`;
      expect(await answer(await send(api, key, payload()))).toEqual([503, { code: "write_failed" }]);
    });
    expect(lastLine(api)).toMatchObject({ level: "error", code: "57014" }); // Its statement timeout.
  });

  it("answers before the errors are matched", async () => {
    const { client } = api.testDatabase;
    const outcomes = async () => (await client`select match_outcome from production_errors`).map((row) => ({ ...row }));
    const headers = { Authorization: `Bearer ${key}` };
    await client.begin(async (transaction) => {
      // What a match waits for, and a report does not.
      await transaction`select from organizations for no key update`;
      const response = await api.app.request(PATH, { method: "POST", headers, body: JSON.stringify(payload()) });
      expect(await answer(response)).toEqual([200, { errors: 1, commits: 1 }]);
      expect([...(await transaction`select match_outcome from production_errors`)]).toEqual([{ match_outcome: null }]);
    });
    await api.request("/health"); // Waits for the match.
    expect(await outcomes()).toEqual([{ match_outcome: "commit_unknown" }]);
  });

  it("repeats the key in no log line", async () => {
    await send(api, key, payload());
    await send(api, key, `{"key":"${key}"}`);
    expect(api.lines.join("\n")).not.toContain(key.slice("pharn_ik_".length + 8));
  });

  describe("limits", () => {
    /**
     * Sets how many requests are counted in the current minute. The row has the next one, which the service takes for
     * the current minute too: so a minute that ends during the test changes nothing.
     */
    const counted = (scope: string, count: number, previous = 0, organization = "org_a") => api.testDatabase.client`
      insert into intake_counters
      values (${organization}, ${scope}, date_trunc('minute', now()) + interval '1 minute', ${count}, ${previous})`;
    const keyId = async () => {
      const [row] = await api.testDatabase.client<{ id: string }[]>`select id from ingest_keys order by created_at`;
      return row?.id ?? "";
    };
    const count = async (scope: string) => {
      const [row] = await api.testDatabase.client<{ count: number }[]>`
        select count from intake_counters where scope = ${scope}`;
      return row?.count;
    };

    it("take the 300th request of a key in a minute, and refuse the next before they read its body", async () => {
      await counted(await keyId(), 299);
      expect((await send(api, key, payload())).status).toBe(200);
      const { response, read } = await stream(api, key, MIB);
      expect(await answer(response)).toEqual([429, { code: "rate_limited" }]);
      expect(Number(response.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
      expect(Number(response.headers.get("Retry-After"))).toBeLessThanOrEqual(60);
      expect(read).toBe(0);
      expect(lastLine(api)).toMatchObject({ code: "KEY_LIMIT" });
      // The refused request counts for neither limit.
      expect([await count(await keyId()), await count("organization")]).toEqual([300, 1]);
    });

    it("take the 600th request of an organization in a minute, with whichever key, and refuse the next", async () => {
      await counted("organization", 599);
      const other = await copyKey(api.testDatabase.client, { repository: 778 });
      expect((await send(api, key, payload())).status).toBe(200);
      const { response, read } = await stream(api, other, MIB);
      expect(await answer(response)).toEqual([429, { code: "workspace_rate_limited" }]);
      expect(Number(response.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
      expect(read).toBe(0);
      expect(lastLine(api)).toMatchObject({ code: "ORGANIZATION_LIMIT" });
      // Another organization has its own.
      const elsewhere = await copyKey(api.testDatabase.client, { organization: "org_b" });
      expect((await send(api, elsewhere, payload())).status).toBe(200);
    });

    it("count a request that the organization's limit refuses for neither, and name the key's first", async () => {
      const id = await keyId();
      await counted(id, 299);
      await counted("organization", 600);
      expect(await answer(await send(api, key, payload()))).toEqual([429, { code: "workspace_rate_limited" }]);
      expect([await count(id), await count("organization")]).toEqual([299, 600]);
      await api.testDatabase.client`update intake_counters set count = 300 where scope = ${id}`;
      expect(await answer(await send(api, key, payload()))).toEqual([429, { code: "rate_limited" }]);
      expect([await count(id), await count("organization")]).toEqual([300, 600]);
    });

    it("let two keys share what is left for their organization, and count only what they let through", async () => {
      const { client } = api.testDatabase;
      const other = await copyKey(client, { repository: 778 });
      const ids = (await client<{ id: string }[]>`select id from ingest_keys`).map(({ id }) => id);
      for (const id of ids) await counted(id, 0);
      await counted("organization", 590);
      const second = testApi(api.testDatabase.url);
      const responses = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          send(index % 2 ? api : second, index % 4 < 2 ? key : other, payload([])),
        ),
      );
      await second.close();
      expect(responses.filter(({ status }) => status === 200)).toHaveLength(10);
      expect(responses.filter(({ status }) => status === 429)).toHaveLength(10);
      const counts = await Promise.all(ids.map(count));
      expect(counts.reduce<number>((sum, value) => sum + (value ?? 0), 0)).toBe(10);
      expect(await count("organization")).toBe(600);
    });

    it("hold for two instances of the service together", async () => {
      await counted(await keyId(), 290);
      const second = testApi(api.testDatabase.url);
      const responses = await Promise.all(
        Array.from({ length: 20 }, (_, index) => send(index % 2 ? api : second, key, payload([]))),
      );
      await second.close();
      expect(responses.filter(({ status }) => status === 200)).toHaveLength(10);
      expect(responses.filter(({ status }) => status === 429)).toHaveLength(10);
    });

    it("count the part of the minute before that is less than 60 seconds ago", async () => {
      // So many that a part of a millisecond is over the limit.
      await counted(await keyId(), 0, 2_000_000_000);
      expect((await send(api, key, payload([]))).status).toBe(429);
    });

    // The next minute can start between the two statements, once in some thousand runs.
    it("take the count of the last minute over into the next", { retry: 2 }, async () => {
      const { client } = api.testDatabase;
      await client`delete from intake_counters`;
      await client`insert into intake_counters
        values ('org_a', ${await keyId()}, date_trunc('minute', now()) - interval '1 minute', 2000000000, 0)`;
      expect((await send(api, key, payload([]))).status).toBe(429);
    });

    it("start again for a key that was idle", async () => {
      const { client } = api.testDatabase;
      await client`insert into intake_counters
        values ('org_a', ${await keyId()}, date_trunc('minute', now()) - interval '1 hour', 300, 300)`;
      expect((await send(api, key, payload([]))).status).toBe(200);
      expect([...(await client`select count, previous from intake_counters where scope <> 'organization'`)]).toEqual([
        { count: 1, previous: 0 },
      ]);
    });

    it("refuse with 503 when they do not answer", { timeout: 15_000 }, async () => {
      await api.testDatabase.client.begin(async (transaction) => {
        await transaction`lock table intake_counters in access exclusive mode`;
        const { response, read } = await stream(api, key, MIB);
        expect(await answer(response)).toEqual([503, { code: "unavailable" }]);
        expect(read).toBe(0);
      });
    });
  });
});
