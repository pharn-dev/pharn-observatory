import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generateIngestKey, hashIngestKey } from "../../src/domain/ingest-key.js";
import { toOrganizationId } from "../../src/domain/organization-id.js";
import { Database } from "../../src/storage/database.js";
import { copyKey } from "./support/rows.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";

const MAX_LIVE = 50;
const ORG_A = toOrganizationId("org_a");
const ORG_B = toOrganizationId("org_b");

const newKey = () => {
  const { keyHash, visiblePrefix } = generateIngestKey();
  return { keyHash, visiblePrefix, githubRepoId: 777, environment: "production" } as const;
};

describe.skipIf(NO_DATABASE)("ingest keys", () => {
  let testDatabase: TestDatabase;
  let first: Database;
  let second: Database;
  beforeAll(async () => {
    testDatabase = await createTestDatabase();
    // Two instances of the service, each with connections of its own.
    first = new Database(testDatabase.url);
    second = new Database(testDatabase.url);
  }, SETUP_TIMEOUT);
  afterAll(async () => {
    await Promise.all([first?.close(), second?.close()]);
    await testDatabase?.drop();
  });
  beforeEach(() => testDatabase.client`truncate organizations cascade`);

  it("never pass the limit of live keys, also when they are made at the same moment", async () => {
    for (let made = 0; made < MAX_LIVE - 1; made += 1) await copyKey(testDatabase.client);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        (index % 2 ? first : second).forOrganization(ORG_A).createIngestKey(newKey(), MAX_LIVE),
      ),
    );
    expect(results.filter((id) => id !== undefined)).toHaveLength(1);
    expect(await testDatabase.client`select from ingest_keys where revoked_at is null`).toHaveLength(MAX_LIVE);
    // The keys of another organization are its own.
    expect(await first.forOrganization(ORG_B).createIngestKey(newKey(), MAX_LIVE)).toBeDefined();
  });

  it("do not count once they are revoked", async () => {
    const scope = first.forOrganization(ORG_A);
    const id = (await scope.createIngestKey(newKey(), 1)) ?? "";
    expect(await scope.createIngestKey(newKey(), 1)).toBeUndefined();
    expect(await scope.revokeIngestKey(id)).toBe(true);
    expect(await scope.revokeIngestKey(id)).toBe(false);
    expect(await scope.createIngestKey(newKey(), 1)).toBeDefined();
  });

  it("are listed live ones first, so that no number of revoked ones hides one", async () => {
    const scope = first.forOrganization(ORG_A);
    const make = async () => (await scope.createIngestKey(newKey(), MAX_LIVE)) ?? "";
    const [live, older, newer, newest] = [await make(), await make(), await make(), await make()];
    for (const id of [older, newer]) await scope.revokeIngestKey(id);
    const listed = async (limit: number) => (await scope.listIngestKeys(limit)).map(({ id }) => id);
    expect(await listed(3)).toEqual([newest, live, newer]);
    expect(await listed(200)).toEqual([newest, live, newer, older]);
  });

  it("move the time of their last use at most once a minute", async () => {
    const { client } = testDatabase;
    const hash = hashIngestKey(await copyKey(client));
    const use = async () => {
      await first.admitIngestKey(hash, { key: 300, organization: 600 }, 2000);
      const [row] = await client<{ at: Date }[]>`select last_used_at as at from ingest_keys`;
      return row?.at.getTime() ?? 0;
    };
    const firstUse = await use();
    expect(firstUse).toBeGreaterThan(0);
    expect(await use()).toBe(firstUse);
    await client`update ingest_keys set last_used_at = now() - interval '61 seconds'`;
    expect(await use()).toBeGreaterThanOrEqual(firstUse);
  });

  // The next minute can start in the middle, once in some hundred runs.
  it("keep to their limit when many first requests come at the same moment", { retry: 2 }, async () => {
    const { client } = testDatabase;
    const hash = hashIngestKey(await copyKey(client));
    const admissions = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        (index % 2 ? first : second).admitIngestKey(hash, { key: 5, organization: 600 }, 2000),
      ),
    );
    expect(admissions.filter((admitted) => admitted?.refused === null)).toHaveLength(5);
    expect(admissions.filter((admitted) => admitted?.refused === "key")).toHaveLength(15);
    // The key's counter and the organization's.
    expect([...(await client`select count from intake_counters`)]).toEqual([{ count: 5 }, { count: 5 }]);
  });
});
