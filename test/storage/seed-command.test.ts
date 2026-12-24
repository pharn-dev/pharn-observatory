import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runSeedCommand } from "../../src/storage/seed-command.js";
import { landed, sha } from "../support/landed-change.js";
import { UNREACHABLE_URL } from "../support/silent-postgres.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";

async function seed(url?: string, file?: string) {
  const lines: string[] = [];
  const code = await runSeedCommand(url, (line) => lines.push(line), {}, file);
  return { code, output: lines.join("\n") };
}

it("the seed command fails without a database, and leaves the URL out of the output", async () => {
  expect((await seed()).output).toContain("DATABASE_URL is not set");
  const { code, output } = await seed(UNREACHABLE_URL);
  expect(code).toBe(1);
  expect(output).toMatch(/^Failed: ./);
  expect(output).not.toContain("hunter2");
});

describe("the seed command with a file", () => {
  const folder = mkdtempSync(join(tmpdir(), "observatory-seed-"));
  afterAll(() => {
    rmSync(folder, { recursive: true });
  });

  it.each([
    ["is not JSON", "{", "The file cannot be read, or it is not a JSON list."],
    ["is not a list", "{}", "The file cannot be read, or it is not a JSON list."],
    [
      "has changes that are not valid",
      JSON.stringify([landed(sha(), null), landed("secret", null), { ...landed(sha(), null), secret: "secret" }]),
      "Change 2 of the file is not valid: HEAD_SHA.\nChange 3 of the file is not valid: UNKNOWN_FIELD.",
    ],
  ])("stores nothing when it %s, and repeats nothing of it", async (_name, content, message) => {
    const file = join(folder, "changes.json");
    writeFileSync(file, content);
    expect(await seed(UNREACHABLE_URL, file)).toEqual({ code: 1, output: message });
  });

  it("says when there is no such file, without its path", async () => {
    const { code, output } = await seed(UNREACHABLE_URL, join(folder, "missing.json"));
    expect([code, output]).toEqual([1, "The file cannot be read, or it is not a JSON list."]);
  });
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

  it("adds the landed changes of a file once, however often it runs", async () => {
    for (let run = 0; run < 2; run += 1) {
      const { code, output } = await seed(database.url, "test/fixtures/landed-changes.json");
      expect(code).toBe(0);
      expect(output).toContain("It has the 3 landed changes of the file.");
      expect(await database.client`select from landed_changes where organization_id = 'org_test'`).toHaveLength(3);
    }
  });
});
