import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allTables, tablesWithoutOrganization } from "./support/catalog.js";
import { ddlToAdd } from "./support/schema-ddl.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";
import { testNotes } from "./support/test-notes.js";

/** Tables that hold no organization's rows. A new entry needs a reason. */
const NOT_TENANT_TABLES = [
  "drizzle.__drizzle_migrations", // the record of applied migrations
  "public.organizations", // its id is the organization
];

const API_ROLES = ["anon", "authenticated", "service_role"];
const PRIVILEGES = ["select", "insert", "update", "delete", "truncate", "references", "trigger", "maintain"];

describe.skipIf(NO_DATABASE)("table conventions", () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await createTestDatabase();
    for (const statement of await ddlToAdd({ testNotes })) await database.client.unsafe(statement);
  }, SETUP_TIMEOUT);
  afterAll(() => database.drop());

  it("give every tenant table a non-null, indexed organization_id", async () => {
    expect(await tablesWithoutOrganization(database.client)).toEqual(NOT_TENANT_TABLES);
  });

  it("report a table whose organization_id is missing, nullable or not indexed for every query", async () => {
    const { client } = database;
    await client.unsafe("begin");
    try {
      await client.unsafe(`
        create table bad_missing (id int);
        create table bad_nullable (organization_id text);
        create index on bad_nullable (organization_id);
        create table bad_partial (organization_id text not null);
        create index on bad_partial (organization_id) where organization_id <> 'x';
        create table bad_second (id int, organization_id text not null);
        create index on bad_second (id, organization_id);
        create table bad_unindexed (organization_id text not null);`);
      const bad = ["bad_missing", "bad_nullable", "bad_partial", "bad_second", "bad_unindexed"];
      expect(await tablesWithoutOrganization(client)).toEqual([
        "drizzle.__drizzle_migrations",
        ...bad.map((name) => `public.${name}`),
        "public.organizations",
      ]);
    } finally {
      await client.unsafe("rollback");
    }
  });

  it("switch on row level security, with no policy, for every table", async () => {
    const open = (await allTables(database.client)).filter(({ rls, extension }) => !rls && !extension);
    expect(open).toHaveLength(0);
    expect(await database.client`select policyname from pg_policies where schemaname = 'public'`).toHaveLength(0);
  });

  it("grant Supabase's API roles nothing on any table", async () => {
    const granted = await database.client`
      select r.role, c.relname, p.privilege
      from pg_class c, unnest(${API_ROLES}::text[]) as r(role), unnest(${PRIVILEGES}::text[]) as p(privilege)
      where c.relnamespace in ('public'::regnamespace, 'drizzle'::regnamespace)
        and c.relkind in ('r', 'p', 'v', 'm', 'f') -- a view reads its tables past row level security
        and has_table_privilege(r.role, c.oid, p.privilege)`;
    expect([...granted]).toEqual([]);
  });

  it("grant Supabase's API roles nothing on a new function", async () => {
    await database.client`create function public.probe() returns int language sql as 'select 1'`;
    const granted = await database.client`
      select r.role, p.proname from pg_proc p, unnest(${API_ROLES}::text[]) as r(role)
      where p.pronamespace = 'public'::regnamespace and has_function_privilege(r.role, p.oid, 'execute')`;
    expect([...granted]).toEqual([]);
  });

  it.each(["anon", "authenticated"])("refuse a read by %s", async (role) => {
    const read = database.client.begin(async (transaction) => {
      await transaction.unsafe(`set local role ${role}`);
      await transaction`select * from public.organizations`;
    });
    await expect(read).rejects.toThrow("permission denied for table organizations");
  });
});
