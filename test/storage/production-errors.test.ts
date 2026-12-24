import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { aggregateGroups, MAX_COUNT } from "../../src/domain/production-errors/aggregate.js";
import type { ErrorGroup } from "../../src/domain/production-errors/payload.js";
import { toOrganizationId } from "../../src/domain/organization-id.js";
import { Database } from "../../src/storage/database.js";
import type { ErrorReport } from "../../src/storage/production-errors.js";
import { COMMIT_1, COMMIT_2, group, NOW, SIGNATURE_A, SIGNATURE_B } from "../support/errors-payload.js";
import { insertErrors } from "./support/rows.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";

const ORG_A = toOrganizationId("org_a");
const SOURCE = { githubRepoId: 777, environment: "production", runtime: { name: "node", version: "22.11.0" } } as const;
const FIRST_PAGE = { sort: "newest", limit: 50, offset: 0, commits: 5 } as const;

describe.skipIf(NO_DATABASE)("stored production errors", () => {
  let testDatabase: TestDatabase;
  let database: Database;
  beforeAll(async () => {
    testDatabase = await createTestDatabase();
    database = new Database(testDatabase.url);
  }, SETUP_TIMEOUT);
  afterAll(async () => {
    await database?.close();
    await testDatabase?.drop();
  });
  beforeEach(async () => {
    await testDatabase.client`truncate organizations cascade`;
    await database.forOrganization(ORG_A).register();
  });

  const record = (groups: ErrorGroup[], source: Partial<ErrorReport> = {}) =>
    database.forOrganization(ORG_A).recordErrors({ ...SOURCE, ...source, groups: aggregateGroups(groups) });
  const stored = () => database.forOrganization(ORG_A).listErrors({ since: new Date(0) }, FIRST_PAGE);

  it("add the counts of a report that comes twice, and no row", async () => {
    const groups = [
      group(),
      group({ commit: COMMIT_2, count: 2 }),
      group({ signature: SIGNATURE_B, commit: undefined }),
    ];
    const first = await record(groups);
    expect(first.commits).toBe(2);
    expect(await record(groups)).toEqual(first);
    const errors = (await stored()).sort((a, b) => (a.signature < b.signature ? -1 : 1));
    expect(errors).toMatchObject([
      { signature: SIGNATURE_A, count: 10, commitCount: 2 },
      { signature: SIGNATURE_B, count: 6, commitCount: 0, commits: [] },
    ]);
    // Seen at the same time, so in the order of their names.
    expect(errors[0]?.commits.map(({ commitSha, count }) => [commitSha, count])).toEqual([
      [COMMIT_2, 4],
      [COMMIT_1, 6],
    ]);
  });

  it("take the times of an old report that arrives late, and keep what the latest one says", async () => {
    await record([group({ firstSeen: NOW - 5000, lastSeen: NOW - 4000 })]);
    await record([group({ firstSeen: NOW - 90_000, lastSeen: NOW - 80_000, origin: "handled", code: "E_OLD" })]);
    expect(await stored()).toMatchObject([
      {
        origin: "uncaught",
        errorCode: "ERR_INVALID_ARG_TYPE",
        firstSeenAt: new Date(NOW - 90_000),
        lastSeenAt: new Date(NOW - 4000),
      },
    ]);
    const newer = [group({ lastSeen: NOW, origin: "rejection", code: undefined, frames: [] })];
    await record(newer, { runtime: { name: "node", version: "24.0.1" } });
    expect(await stored()).toMatchObject([
      { origin: "rejection", errorCode: null, frames: [], runtimeVersion: "24.0.1", lastSeenAt: new Date(NOW) },
    ]);
  });

  it("are apart for each environment and each repository", async () => {
    await record([group()]);
    await record([group()], { environment: "staging" });
    await record([group()], { githubRepoId: 778 });
    expect((await stored()).map(({ count }) => count)).toEqual([3, 3, 3]);
  });

  it("stop counting at 2^53 - 1", async () => {
    await record([group({ count: MAX_COUNT })]);
    await record([group({ count: MAX_COUNT })]);
    expect(await stored()).toMatchObject([{ count: MAX_COUNT, commits: [{ count: MAX_COUNT }] }]);
  });

  it("survive two reports at once with the same errors in another order", async () => {
    const [a, b] = [group(), group({ signature: SIGNATURE_B })];
    await Promise.all(Array.from({ length: 10 }, (_, index) => record(index % 2 ? [a, b] : [b, a])));
    expect((await stored()).map(({ count }) => count)).toEqual([30, 30]);
  });

  it("write nothing for a report without errors", async () => {
    expect(await record([])).toEqual({ errorIds: [], commits: 0 });
    expect(await stored()).toEqual([]);
  });

  it("are read with the counts that their commits had at the same moment", async () => {
    await record([group()]);
    const { reading } = await testDatabase.client.begin(async (transaction) => {
      await transaction`lock table production_error_commits in access exclusive mode`;
      const reading = stored();
      // The read now has the errors, and waits for their commits.
      const waiting = () => transaction`
        select from pg_locks where relation = 'production_error_commits'::regclass and not granted`;
      await vi.waitFor(async () => expect(await waiting()).toHaveLength(1), { timeout: 4000 });
      await transaction`update production_errors set count = 6`;
      await transaction`update production_error_commits set count = 6`;
      return { reading };
    });
    const [error] = await reading;
    expect(error?.commits.map(({ count }) => count)).toEqual([error?.count]);
  });

  it("are not written once their time is over, the wait for a connection included", async () => {
    const { client } = testDatabase;
    const own = new Database(testDatabase.url);
    const report = { ...SOURCE, groups: aggregateGroups([group()]) };
    await client.begin(async (transaction) => {
      await transaction`lock table production_errors in access exclusive mode`;
      const start = performance.now();
      // The driver has 10 connections: the last two writes get none.
      const writes = Array.from({ length: 12 }, () => own.forOrganization(ORG_A).recordErrors(report, 500));
      const results = await Promise.allSettled(writes);
      expect(results.filter(({ status }) => status === "rejected")).toHaveLength(12);
      expect(performance.now() - start).toBeLessThan(2500); // Less than one statement may take.
    });
    await own.close(); // Waits for whatever is still under way.
    expect(await client`select from production_errors`).toHaveLength(0);
  });

  it("are reported as stored when the commit began in time and ended after it", async () => {
    const { client } = testDatabase;
    // Runs at the commit. Like a commit that has begun, it is no longer held to the transaction's time.
    await client.unsafe(`
      create function slow_commit() returns trigger language plpgsql as $$
      begin
        perform set_config('transaction_timeout', '0', true);
        perform pg_sleep(1.1);
        return null;
      end $$;
      create constraint trigger slow_commit after insert on production_errors deferrable initially deferred
        for each row execute function slow_commit()`);
    try {
      const report = { ...SOURCE, groups: aggregateGroups([group()]) };
      expect(await database.forOrganization(ORG_A).recordErrors(report, 1000)).toMatchObject({ commits: 1 });
    } finally {
      await client`drop function slow_commit cascade`;
    }
    expect(await stored()).toHaveLength(1);
  });

  it.each([
    "signature = 'v1:abc'",
    "environment = 'dev'",
    "origin = 'thrown'",
    "count = 0",
    "first_seen_at = last_seen_at + interval '1 second'",
    "match_outcome = 'maybe'",
    "match_author_kind = 'robot'",
    "match_outcome = 'matched', match_path = 'src/a.ts', match_line = 1",
  ])("cannot be %s", async (change) => {
    await insertErrors(testDatabase.client, { organization: "org_a", daysAgo: 1 });
    await expect(testDatabase.client.unsafe(`update production_errors set ${change}`)).rejects.toHaveProperty(
      "code",
      "23514",
    );
  });

  it("have no commit that is not a commit, nor one of another organization's error", async () => {
    const { client } = testDatabase;
    const [id = ""] = await insertErrors(client, { organization: "org_a", daysAgo: 1 });
    await expect(client`update production_error_commits set commit_sha = 'XYZ'`).rejects.toHaveProperty(
      "code",
      "23514",
    );
    await client`insert into organizations (id) values ('org_b')`;
    const foreign = client`insert into production_error_commits values ('org_b', ${id}, 'abc1234', 1, now(), now())`;
    await expect(foreign).rejects.toHaveProperty("code", "23503");
  });
});
