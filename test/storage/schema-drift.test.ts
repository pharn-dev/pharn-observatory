import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../../src/storage/schema/index.js";
import { publicCatalog } from "./support/catalog.js";
import { ddl } from "./support/schema-ddl.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";

describe.skipIf(NO_DATABASE)("the schema in code", () => {
  let migrated: TestDatabase;
  let fromCode: TestDatabase;

  beforeAll(async () => {
    migrated = await createTestDatabase();
    fromCode = await createTestDatabase();
    await fromCode.client.unsafe("drop schema public cascade; create schema public;");
    for (const statement of await ddl({}, schema)) await fromCode.client.unsafe(statement);
  }, SETUP_TIMEOUT);

  // Undefined when beforeAll failed before it.
  afterAll(() => Promise.all([migrated?.drop(), fromCode?.drop()]));

  it("is what the migrations build", async () => {
    const catalog = await publicCatalog(migrated.client);
    expect(catalog).toContain("table organizations rls=t forced=f");
    expect(catalog).toEqual(await publicCatalog(fromCode.client));
  });

  it("differs as soon as a migration does more than the code says", async () => {
    await migrated.client.unsafe("begin; alter table organizations add column name text;");
    try {
      expect(await publicCatalog(migrated.client)).not.toEqual(await publicCatalog(fromCode.client));
    } finally {
      await migrated.client.unsafe("rollback");
    }
  });
});
