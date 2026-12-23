import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { toOrganizationId } from "../../src/domain/organization-id.js";
import { Database, type OrganizationScope } from "../../src/storage/database.js";
import { ddlToAdd } from "./support/schema-ddl.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";
import { testNotes } from "./support/test-notes.js";

it("inserts no rows without a query", async () => {
  // Port 1 refuses the connection, so a query would fail.
  const database = new Database("postgresql://127.0.0.1:1/postgres");
  const scope = database.forOrganization(toOrganizationId("org_a"));
  await expect(scope.insert(testNotes, [])).resolves.toBeUndefined();
  await database.close();
});

describe.skipIf(NO_DATABASE)("a query of one organization", () => {
  let testDatabase: TestDatabase;
  let database: Database;
  let a: OrganizationScope;
  let b: OrganizationScope;

  beforeAll(async () => {
    testDatabase = await createTestDatabase();
    for (const statement of await ddlToAdd({ testNotes })) await testDatabase.client.unsafe(statement);
    database = new Database(testDatabase.url);
    a = database.forOrganization(toOrganizationId("org_a"));
    b = database.forOrganization(toOrganizationId("org_b"));
    await a.register();
    await b.register();
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    // Undefined when beforeAll failed before it.
    await database?.close();
    await testDatabase?.drop();
  });

  beforeEach(async () => {
    await testDatabase.client`truncate test_notes`;
    await a.insert(testNotes, [{ note: "from a" }]);
  });

  const notesOf = async (scope: OrganizationScope) => (await scope.select(testNotes)).map(({ note }) => note);

  it("returns the organization's own rows and none of another", async () => {
    expect(await a.select(testNotes)).toMatchObject([{ organizationId: "org_a", note: "from a" }]);
    expect(await b.select(testNotes)).toEqual([]);
    expect(await b.select(testNotes, eq(testNotes.note, "from a"))).toEqual([]);
  });

  it("changes and deletes none of another organization's rows", async () => {
    expect(await b.update(testNotes, { note: "from b" })).toBe(0);
    expect(await b.delete(testNotes)).toBe(0);
    expect(await notesOf(a)).toEqual(["from a"]);
  });

  it("changes and deletes the organization's own rows", async () => {
    await a.insert(testNotes, [{ note: "second" }]);
    expect(await a.update(testNotes, { note: "changed" }, eq(testNotes.note, "second"))).toBe(1);
    expect(await a.delete(testNotes, eq(testNotes.note, "changed"))).toBe(1);
    expect(await notesOf(a)).toEqual(["from a"]);
  });

  it("keeps the filter when a condition holds a raw or", async () => {
    const everything = sql`false or true`;
    expect(await b.select(testNotes, everything)).toEqual([]);
    expect(await b.update(testNotes, { note: "from b" }, everything)).toBe(0);
    expect(await b.delete(testNotes, everything)).toBe(0);
  });

  it("writes to its own organization, even when a row names another", async () => {
    const row = { note: "smuggled", organizationId: "org_a" };
    await b.insert(testNotes, [row]);
    expect(await notesOf(b)).toEqual(["smuggled"]);
    await b.update(testNotes, row);
    expect(await notesOf(a)).toEqual(["from a"]);
  });

  it("registers an organization once", async () => {
    await a.register();
    expect(await testDatabase.client`select id from organizations order by id`).toEqual([
      { id: "org_a" },
      { id: "org_b" },
    ]);
  });
});
