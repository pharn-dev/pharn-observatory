import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, localServerUrl, NO_DATABASE, SETUP_TIMEOUT } from "./support/test-database.js";

/** The extensions of docs/decisions/0002-postgres-on-supabase.md, each with its schema. */
const EXPECTED = {
  pg_cron: "pg_catalog",
  pg_partman: "partman",
  pg_stat_statements: "extensions",
  pg_trgm: "extensions",
};

describe.skipIf(NO_DATABASE)("extensions", () => {
  // DATABASE_URL itself, after `pnpm db:migrate`: pg_cron can exist in no other database.
  let client: postgres.Sql;
  beforeAll(() => {
    client = postgres(localServerUrl().href, { max: 1 });
  });
  afterAll(() => client.end());

  it("are all there", async () => {
    const rows = await client<{ name: string; schema: string }[]>`
      select extname as name, extnamespace::regnamespace::text as schema
      from pg_extension where extname in ${client(Object.keys(EXPECTED))}`;
    expect(Object.fromEntries(rows.map(({ name, schema }) => [name, schema]))).toEqual(EXPECTED);
  });

  it("run on the major version of a hosted project", async () => {
    const [row] = await client<{ major: number }[]>`select current_setting('server_version_num')::int / 10000 as major`;
    expect(row?.major).toBe(17);
  });

  it("let the role that migrates schedule a job", async () => {
    await client`select cron.schedule('observatory-test', '0 0 1 1 *', 'select 1')`;
    await expect(client`select cron.unschedule('observatory-test') as done`).resolves.toEqual([{ done: true }]);
  });

  it("leave a new function closed to Supabase's API roles, with the defaults Supabase itself sets", async () => {
    await client`begin`;
    try {
      await client`create function public.probe() returns int language sql as 'select 1'`;
      const granted = await client`
        select role from unnest(array['anon', 'authenticated', 'service_role']) as role
        where has_function_privilege(role, 'public.probe()', 'execute')`;
      expect([...granted]).toEqual([]);
    } finally {
      await client`rollback`;
    }
  });

  it("let the role that migrates partition a table by time", { timeout: SETUP_TIMEOUT }, async () => {
    const database = await createTestDatabase();
    try {
      await database.client`create table public.events (at timestamptz not null) partition by range (at)`;
      await database.client`select partman.create_parent('public.events', 'at', '1 day')`;
      await database.client`call partman.run_maintenance_proc()`;
      const [row] = await database.client<{ partitions: number }[]>`
        select count(*)::int as partitions from pg_inherits where inhparent = 'public.events'::regclass`;
      expect(row?.partitions).toBeGreaterThan(1);
    } finally {
      await database.drop();
    }
  });
});
