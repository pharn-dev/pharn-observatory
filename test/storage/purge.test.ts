import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLAN_IDS, type PlanId } from "../../src/domain/plans.js";
import { insertErrors } from "./support/rows.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";

/** What pharn.dev sells. A new plan fails the typecheck until it is here. */
const HISTORY_DAYS: Record<PlanId, number> = { free: 30, starter: 30, team: 90, growth: 180, scale: 365 };

describe.skipIf(NO_DATABASE)("the daily purge", () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await createTestDatabase();
  }, SETUP_TIMEOUT);
  afterAll(() => database.drop());
  beforeEach(() => database.client`truncate organizations cascade`);

  const purge = () => database.client.unsafe("call public.purge_expired_errors()");
  const errorIds = async () => (await database.client`select id from production_errors`).map(({ id }) => id as string);
  const commitCount = async () => (await database.client`select from production_error_commits`).length;

  it("keeps the errors of each organization for as long as its plan says", async () => {
    const { client } = database;
    const kept: string[] = [];
    for (const plan of PLAN_IDS) {
      await client`insert into organizations (id, plan_id) values (${plan}, ${plan})`;
      kept.push(...(await insertErrors(client, { organization: plan, daysAgo: HISTORY_DAYS[plan] - 1 })));
      await insertErrors(client, { organization: plan, daysAgo: HISTORY_DAYS[plan] + 1 });
    }
    await purge();
    expect((await errorIds()).sort()).toEqual(kept.sort());
    expect(await commitCount()).toBe(PLAN_IDS.length);
  });

  it("gives an organization without another plan the shortest history", async () => {
    await insertErrors(database.client, { organization: "org_a", daysAgo: 31 });
    await purge();
    expect(await errorIds()).toEqual([]);
  });

  it("keeps an error that is still seen, and deletes only its old commits", async () => {
    const { client } = database;
    const [id = ""] = await insertErrors(client, { organization: "org_a", daysAgo: 1 });
    await client`insert into production_error_commits
      select organization_id, production_error_id, 'abc1234', 1, now() - interval '50 days', now() - interval '40 days'
      from production_error_commits`;
    await purge();
    expect(await errorIds()).toEqual([id]);
    expect([...(await client`select commit_sha from production_error_commits`)]).toEqual([
      { commit_sha: "1".padStart(40, "0") },
    ]);
  });

  it("deletes more than one batch of each table in one run", { timeout: 30_000 }, async () => {
    await insertErrors(database.client, { organization: "org_a", daysAgo: 31, errors: 1001, commits: 5 });
    expect(await commitCount()).toBe(5005);
    await purge();
    expect([await errorIds(), await commitCount()]).toEqual([[], 0]);
  });

  it("deletes the counters of a limit that nobody has used for a day", async () => {
    const { client } = database;
    await client`insert into organizations (id) values ('org_a')`;
    await client`insert into intake_counters values
      ('org_a', 'idle', now() - interval '2 days', 1, 0), ('org_a', 'organization', now(), 1, 0)`;
    await purge();
    expect([...(await client`select scope from intake_counters`)]).toEqual([{ scope: "organization" }]);
  });

  it.each(["anon", "authenticated", "service_role"])("cannot be started by %s", async (role) => {
    const [row] = await database.client`
      select has_function_privilege(${role}, 'public.purge_expired_errors()', 'execute') as allowed`;
    expect(row).toEqual({ allowed: false });
  });
});
