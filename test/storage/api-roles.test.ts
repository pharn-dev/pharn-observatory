import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runSeedCommand } from "../../src/storage/seed-command.js";
import { allTables } from "./support/catalog.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";

/** What Supabase's Data API becomes for a caller with the `anon` key, and for a signed-in one. */
const ROLES = ["anon", "authenticated"];
const PERMISSION_DENIED = "42501";

describe.skipIf(NO_DATABASE)("Supabase's API roles", () => {
  let database: TestDatabase;
  let all: string[];
  let own: string[];
  beforeAll(async () => {
    database = await createTestDatabase();
    // One row at least in every table of the service, or "reads nothing" would prove nothing. Add a new table's here.
    await runSeedCommand(database.url, () => undefined);
    const tables = await allTables(database.client);
    all = tables.map(({ name }) => name);
    own = tables.filter(({ extension }) => !extension).map(({ name }) => name);
  }, SETUP_TIMEOUT);
  afterAll(() => database.drop());

  /** How many rows `role` reads, or the code of the error. `before` runs as postgres; all of it is rolled back. */
  async function read(role: string, table: string, before = "select 1"): Promise<number | string> {
    const { client } = database;
    await client.unsafe("begin");
    try {
      await client.unsafe(before);
      await client.unsafe(`set local role ${role}`);
      return (await client.unsafe(`select 1 from ${table}`)).length;
    } catch (error) {
      return (error as postgres.PostgresError).code;
    } finally {
      await client.unsafe("rollback");
    }
  }

  const readAll = async (role: string, tables: string[], before?: (table: string) => string) => {
    const results: Record<string, number | string> = {};
    for (const table of tables) results[table] = await read(role, table, before?.(table));
    return results;
  };
  const each = (tables: string[], value: number | string) => Object.fromEntries(tables.map((name) => [name, value]));

  /** What a careless later migration might grant. */
  const grant = (table: string) =>
    `grant usage on schema ${table.split(".")[0] ?? ""} to anon, authenticated;
     grant select on ${table} to anon, authenticated;`;

  it("are tested on tables that hold rows", async () => {
    expect(own).toEqual(expect.arrayContaining(["drizzle.__drizzle_migrations", "public.organizations"]));
    const rows = await readAll("postgres", own);
    expect(Object.entries(rows).filter(([, count]) => !(Number(count) > 0))).toEqual([]);
  });

  it.each(ROLES)("may read no table: %s", async (role) => {
    expect(await readAll(role, all)).toEqual(each(all, PERMISSION_DENIED));
  });

  it.each(ROLES)("read zero rows from every table even with a grant: %s", async (role) => {
    expect(await readAll(role, own, grant)).toEqual(each(own, 0));
  });

  it.each(ROLES)("would read the rows without row level security: %s", async (role) => {
    const open = (table: string) => `${grant(table)} alter table ${table} disable row level security;`;
    expect(await read(role, "public.organizations", open("public.organizations"))).toBe(1);
  });

  it("may not call a new function", async () => {
    const { client } = database;
    await client.unsafe("begin");
    try {
      await client.unsafe("create function public.probe() returns int language sql as 'select 1'");
      const callers = await client`
        select role from unnest(${[...ROLES, "service_role"]}::text[]) as role
        where has_function_privilege(role, 'public.probe()', 'execute')`;
      expect([...callers]).toEqual([]);
    } finally {
      await client.unsafe("rollback");
    }
  });
});
