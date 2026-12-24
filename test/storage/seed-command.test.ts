import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runSeedCommand } from "../../src/storage/seed-command.js";
import { UNREACHABLE_URL } from "../support/silent-postgres.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";

async function seed(url?: string) {
  const lines: string[] = [];
  const code = await runSeedCommand(url, (line) => lines.push(line));
  return { code, output: lines.join("\n") };
}

it("the seed command fails without a database, and leaves the URL out of the output", async () => {
  expect((await seed()).output).toContain("DATABASE_URL is not set");
  const { code, output } = await seed(UNREACHABLE_URL);
  expect(code).toBe(1);
  expect(output).toMatch(/^Failed: ./);
  expect(output).not.toContain("hunter2");
});

describe.skipIf(NO_DATABASE)("the seed command", () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await createTestDatabase();
  }, SETUP_TIMEOUT);
  afterAll(() => database.drop());

  it("leaves one organization with one project, however often it runs, also at the same time", async () => {
    for (const runs of [4, 1]) {
      const results = await Promise.all(Array.from({ length: runs }, () => seed(database.url)));
      for (const result of results) {
        expect(result).toEqual({
          code: 0,
          output: "The database has the organization org_test with the project project_test.",
        });
      }
      expect(await database.client`select id from organizations`).toEqual([{ id: "org_test" }]);
      expect(await database.client`select organization_id, id from projects`).toEqual([
        { organization_id: "org_test", id: "project_test" },
      ]);
    }
  });
});
