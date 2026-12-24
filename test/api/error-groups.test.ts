import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startIssuer, type Issuer } from "../../dev/issuer.js";
import { copyKey, insertErrors } from "../storage/support/rows.js";
import { NO_DATABASE, SETUP_TIMEOUT } from "../storage/support/test-database.js";
import { COMMIT_1, COMMIT_2, group, payload, SIGNATURE_A } from "../support/errors-payload.js";
import { UNREACHABLE_URL } from "../support/silent-postgres.js";
import { createTestApi, testApi, type TestApi } from "./support/test-api.js";

const LIST = "/v1/error-groups";
const ID = randomUUID();

let issuer: Issuer;
beforeAll(async () => {
  issuer = await startIssuer();
});
afterAll(() => issuer.close());

const get = async (api: TestApi, path: string, organization = "org_a", permissions = ["errors:read"]) => {
  const token = await issuer.sign({ org_id: organization, permissions });
  return api.request(path, { headers: { Authorization: `Bearer ${token}` } });
};

describe("the API for errors, before any query", () => {
  let api: TestApi;
  beforeAll(() => {
    api = testApi(UNREACHABLE_URL, issuer);
  });
  afterAll(() => api.close());

  it.each([LIST, `${LIST}/${ID}`, `${LIST}/${ID}/match`])("needs a token with errors:read: %s", async (path) => {
    expect((await api.request(path)).status).toBe(401);
    expect((await get(api, path, "org_a", ["ingest:manage"])).status).toBe(403);
  });

  it.each([
    "page=0",
    "page=201",
    "page=x",
    "githubRepoId=-1",
    "githubRepoId=9999999999999999",
    "environment=dev",
    "match=maybe",
    "sort=oldest",
    // A parameter that is misspelled, or names an organization, is no filter that was silently left out.
    "organizationId=org_b",
  ])("refuses the query %s", async (query) => {
    const response = await get(api, `${LIST}?${query}`);
    expect([response.status, await response.json()]).toEqual([400, { error: "bad_request" }]);
  });

  it("answers 404 for an id that cannot be one", async () => {
    const response = await get(api, `${LIST}/42`);
    expect([response.status, await response.json()]).toEqual([404, { error: "not_found" }]);
  });
});

describe.skipIf(NO_DATABASE)("the API for errors", () => {
  let api: Awaited<ReturnType<typeof createTestApi>>;
  beforeAll(async () => {
    api = await createTestApi(issuer);
  }, SETUP_TIMEOUT);
  afterAll(() => api?.close());
  beforeEach(() => api.testDatabase.client`truncate organizations cascade`);

  interface List {
    items: { id: string; match: { state: string } }[];
    [name: string]: unknown;
  }
  const list = async (query = "", organization?: string) => {
    const response = await get(api, `${LIST}?${query}`, organization);
    expect(response.status).toBe(200);
    return (await response.json()) as List;
  };
  const listedIds = async (query?: string) => (await list(query)).items.map(({ id }) => id);

  it("shows an error as it was sent, in the list and alone", async () => {
    const key = await copyKey(api.testDatabase.client);
    const now = Date.now();
    const times = { firstSeen: now - 60_000, lastSeen: now - 1000 };
    const body = payload([group(times), group({ ...times, commit: COMMIT_2, count: 1, lastSeen: now - 2000 })]);
    const headers = { Authorization: `Bearer ${key}` };
    expect((await api.request("/api/v1/errors", { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(
      200,
    );

    const answer = await list();
    const id = answer.items[0]?.id ?? "";
    const error = {
      id,
      githubRepoId: 777,
      environment: "production",
      signature: SIGNATURE_A,
      className: "TypeError",
      errorCode: "ERR_INVALID_ARG_TYPE",
      origin: "uncaught",
      frames: group().frames,
      runtime: { name: "node", version: "22.11.0" },
      count: 4,
      firstSeenAt: new Date(now - 60_000).toISOString(),
      lastSeenAt: new Date(now - 1000).toISOString(),
      commitCount: 2,
      commits: [
        { sha: COMMIT_1, count: 3, lastSeenAt: new Date(now - 1000).toISOString() },
        { sha: COMMIT_2, count: 1, lastSeenAt: new Date(now - 2000).toISOString() },
      ],
      // It is matched after the answer, and no landed change has arrived.
      match: { state: "cannot-tell", outcome: "commit_unknown", path: "src/server/handler.ts", line: 42 },
    };
    expect(answer).toEqual({
      items: [error],
      total: 1,
      totalCapped: false,
      page: 1,
      pageSize: 50,
      repositories: [777],
      anyStored: true,
    });
    expect(await (await get(api, `${LIST}/${id}`)).json()).toEqual(error);
    expect(await (await get(api, `${LIST}/${id}/match`)).json()).toEqual(error.match);
  });

  it("shows an organization nothing of another", async () => {
    const [own] = await insertErrors(api.testDatabase.client, { organization: "org_a", daysAgo: 1 });
    const [foreign = ""] = await insertErrors(api.testDatabase.client, { organization: "org_b", daysAgo: 1 });
    expect(await listedIds()).toEqual([own]);
    expect((await get(api, `${LIST}/${foreign}`, "org_b")).status).toBe(200);
    // The same answer as for an id that does not exist.
    for (const path of [foreign, `${foreign}/match`, ID, `${ID}/match`]) {
      const response = await get(api, `${LIST}/${path}`);
      expect([response.status, await response.json()]).toEqual([404, { error: "not_found" }]);
    }
    expect(await list("", "org_c")).toMatchObject({ items: [], total: 0, repositories: [], anyStored: false });
  });

  it("filters, sorts and pages the errors of the last 30 days", async () => {
    const { client } = api.testDatabase;
    const seen = (daysAgo: number, errors = 1) => insertErrors(client, { organization: "org_a", daysAgo, errors });
    await seen(31);
    expect(await list()).toMatchObject({ items: [], total: 0, anyStored: true });

    const [old = ""] = await seen(3);
    const [staging = ""] = await seen(2);
    const [recent = ""] = await seen(1);
    await client`update production_errors set count = 9, github_repo_id = 778 where id = ${old}`;
    await client`update production_errors set environment = 'staging' where id = ${staging}`;
    expect(await listedIds()).toEqual([recent, staging, old]);
    expect(await listedIds("sort=count")).toEqual([old, recent, staging]);
    expect(await listedIds("githubRepoId=778")).toEqual([old]);
    expect(await listedIds("environment=staging&githubRepoId=777")).toEqual([staging]);
    expect((await list("githubRepoId=778")).repositories).toEqual([777, 778]);

    await seen(4, 50);
    expect(await list("page=2")).toMatchObject({ total: 53, page: 2, items: { length: 3 } });
    expect((await list("page=3")).items).toEqual([]);
  });

  it("shows at most 5 commits in the list and 100 alone, the latest first, and how many there are", async () => {
    const [id = ""] = await insertErrors(api.testDatabase.client, { organization: "org_a", daysAgo: 1, commits: 101 });
    expect((await list()).items).toMatchObject([{ commitCount: 101, commits: { length: 5 } }]);
    expect(await (await get(api, `${LIST}/${id}`)).json()).toMatchObject({
      commitCount: 101,
      commits: { length: 100 },
    });
  });

  it("shows the match that is stored, and filters by its state", async () => {
    const { client } = api.testDatabase;
    const [pending = "", unknown = "", matched = ""] = await insertErrors(client, {
      organization: "org_a",
      daysAgo: 1,
      errors: 3,
    });
    await client`update production_errors set match_outcome = 'file_changed_later', match_path = 'src/a.ts',
      match_line = 4, matched_at = now() where id = ${unknown}`;
    await client`update production_errors set match_outcome = 'matched', match_path = 'src/a.ts', match_line = 4,
      match_landed_sha = ${COMMIT_1}, match_pull_request_number = 12, match_author_kind = 'agent',
      match_merged_at = '2026-12-05T10:00:00Z', match_line_uncovered = true, matched_at = now() where id = ${matched}`;

    const match = async (id: string) => (await get(api, `${LIST}/${id}/match`)).json();
    expect(await match(pending)).toEqual({ state: "pending" });
    expect(await match(unknown)).toEqual({
      state: "cannot-tell",
      outcome: "file_changed_later",
      path: "src/a.ts",
      line: 4,
    });
    expect(await match(matched)).toEqual({
      state: "matched",
      path: "src/a.ts",
      line: 4,
      landedSha: COMMIT_1,
      pullRequestNumber: 12,
      authorKind: "agent",
      mergedAt: "2026-12-05T10:00:00.000Z",
      lineUncovered: true,
    });
    expect(await listedIds("match=pending")).toEqual([pending]);
    expect(await listedIds("match=cannot-tell")).toEqual([unknown]);
    expect(await listedIds("match=matched")).toEqual([matched]);
  });
});
