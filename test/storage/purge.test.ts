import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PLAN_IDS, type PlanId } from "../../src/domain/plans.js";
import { waitForBlocked } from "./support/locks.js";
import { insertErrors, insertLandedChange } from "./support/rows.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";

/** What pharn.dev sells. A new plan fails the typecheck until it is here. */
const HISTORY_DAYS: Record<PlanId, number> = { free: 30, starter: 30, team: 90, growth: 180, scale: 365 };

describe.skipIf(NO_DATABASE)("the purge of expired errors", () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await createTestDatabase();
  }, SETUP_TIMEOUT);
  afterAll(() => database.drop());
  beforeEach(() => database.client`truncate organizations cascade`);

  const purge = () => database.client.unsafe("call public.purge_expired_errors()");
  /** A run whose time is up at once: it does one batch. */
  const purgeOneBatch = () => database.client.unsafe("call public.purge_expired_errors('0 seconds')");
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

  it("keeps landed changes and the events of fix pull requests just as long", async () => {
    const { client } = database;
    for (const plan of PLAN_IDS) {
      await client`insert into organizations (id, plan_id) values (${plan}, ${plan})`;
      for (const daysAgo of [HISTORY_DAYS[plan] - 1, HISTORY_DAYS[plan] + 1]) {
        await insertLandedChange(client, { organization: plan, daysAgo });
      }
    }
    await purge();
    const left = async (table: string, time: string) => [
      ...(await client.unsafe(`select organization_id as plan, extract(day from now() - ${time})::int as days,
        count(*)::int from ${table} group by 1, 2 order by 1`)),
    ];
    const kept = PLAN_IDS.map((plan) => ({ plan, days: HISTORY_DAYS[plan] - 1, count: 1 })).sort((a, b) =>
      a.plan < b.plan ? -1 : 1,
    );
    expect(await left("landed_changes", "landed_at")).toEqual(kept);
    expect(await left("fix_pull_requests", "opened_at")).toEqual(kept);
    expect(await client`select from landed_change_files`).toHaveLength(2 * PLAN_IDS.length);
  });

  it("deletes more than one batch of landed changes in one run", async () => {
    const { client } = database;
    for (let index = 0; index < 51; index += 1)
      await insertLandedChange(client, { organization: "org_a", daysAgo: 31 + index });
    await purge();
    expect(await client`select from landed_changes`).toHaveLength(0);
    expect(await client`select from fix_pull_requests`).toHaveLength(0);
  });

  it("waits for a match under way before it deletes anything", async () => {
    const { client, url } = database;
    await insertErrors(client, { organization: "org_a", daysAgo: 31 });
    await insertLandedChange(client, { organization: "org_a", daysAgo: 31 });
    const other = postgres(url, { max: 1 });
    try {
      const { purging } = await other.begin(async (transaction) => {
        // What a match holds until it ends.
        await transaction`select id from organizations where id = 'org_a' for no key update`;
        const purging = purge().execute();
        await waitForBlocked(transaction, 1);
        // The purge would hold a row that it has deleted and not committed yet, and this leaves such a row out.
        for (const table of ["production_error_commits", "production_errors", "landed_changes", "fix_pull_requests"]) {
          const rows = await transaction.unsafe(`select organization_id from ${table} for update skip locked`);
          expect(rows).toHaveLength(1);
        }
        return { purging };
      });
      await purging;
    } finally {
      await other.end();
    }
    expect([await errorIds(), await commitCount()]).toEqual([[], 0]);
    expect(await client`select from landed_changes`).toHaveLength(0);
    expect(await client`select from fix_pull_requests`).toHaveLength(0);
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

  it("stops after a batch when its time is up, and goes on in the next run", async () => {
    const [id = ""] = await insertErrors(database.client, { organization: "org_a", daysAgo: 31 });
    await purgeOneBatch();
    expect([await errorIds(), await commitCount()]).toEqual([[id], 0]);
    await purgeOneBatch();
    expect(await errorIds()).toEqual([]);
  });

  it("deletes one batch of each organization before a second one of any", { timeout: 30_000 }, async () => {
    const { client } = database;
    await insertErrors(client, { organization: "org_a", daysAgo: 31, errors: 1001, commits: 0 });
    await insertErrors(client, { organization: "org_b", daysAgo: 31, errors: 1001, commits: 0 });
    await client.unsafe(`
      create temp table batches (place int generated always as identity, organization_id text);
      create function pg_temp.note_batch() returns trigger language plpgsql as $$
      begin
        insert into batches (organization_id) select distinct organization_id from deleted;
        return null;
      end $$;
      create trigger note_batch after delete on production_errors referencing old table as deleted
        for each statement execute function pg_temp.note_batch()`);
    try {
      await purge();
    } finally {
      await client`drop trigger note_batch on production_errors`;
    }
    const rows = await client`select organization_id from batches order by place`;
    const order = rows.map((row) => String(row.organization_id));
    expect(order).toHaveLength(4);
    expect(order.slice(0, 2).sort()).toEqual(["org_a", "org_b"]);
  });

  it("does not start with the same organization in every run", async () => {
    const { client } = database;
    const left = new Set<string>();
    // The order is random: the chance that 50 runs all start with the same one is 1 in 2^49.
    for (let run = 0; run < 50 && left.size < 2; run++) {
      await client`truncate production_errors cascade`;
      await insertErrors(client, { organization: "org_a", daysAgo: 31, commits: 0 });
      await insertErrors(client, { organization: "org_b", daysAgo: 31, commits: 0 });
      await purgeOneBatch();
      const rows = await client`select organization_id from production_errors`;
      for (const row of rows) left.add(String(row.organization_id));
    }
    expect([...left].sort()).toEqual(["org_a", "org_b"]);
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
      select has_function_privilege(${role}, 'public.purge_expired_errors(interval)', 'execute') as allowed`;
    expect(row).toEqual({ allowed: false });
  });
});
