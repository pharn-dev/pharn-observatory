import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrationsCommand } from "../../src/storage/migrations-command.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";

async function run(args: string[], url?: string) {
  const lines: string[] = [];
  const code = await runMigrationsCommand(args, url, (line) => lines.push(line));
  return { code, output: lines.join("\n") };
}

describe("the migrations command", () => {
  it.each([[[]], [["toString"]], [["apply", "now"]]])("refuses the arguments %j", async (args) => {
    expect(await run(args, "postgresql://127.0.0.1/postgres")).toEqual({
      code: 2,
      output: "Usage: migrations <apply|status>",
    });
  });

  it("says how to set the database URL", async () => {
    const { code, output } = await run(["apply"]);
    expect(code).toBe(1);
    expect(output).toContain("copy .env.example to .env");
  });

  it("fails without a database, and leaves the URL out of the output", async () => {
    // Port 1 refuses the connection.
    const { code, output } = await run(["status"], "postgresql://someone:hunter2@127.0.0.1:1/postgres");
    expect(code).toBe(1);
    expect(output).toMatch(/^Failed: ./);
    expect(output).not.toContain("hunter2");
  });

  it.each([
    "postgresql://someone:hunter2@127.0.0.1:1/postgres",
    // An unescaped "/" ends the host, so postgres.js connects to what follows the "@" in this password.
    "postgresql://someone:p@127.0.0.1:1/w0rd@db.example.com/postgres",
  ])("prints only the code when it cannot connect to %s", async (url) => {
    expect(await run(["status"], url)).toEqual({ code: 1, output: "Failed: error code ECONNREFUSED" });
  });

  it("prints a code when every address of localhost refuses", async () => {
    const { code, output } = await run(["status"], "postgresql://someone:hunter2@localhost:1/postgres");
    expect(code).toBe(1);
    expect(output).toMatch(/^Failed: error code E[A-Z]+$/);
  });
});

describe.skipIf(NO_DATABASE)("the migrations command with a database", () => {
  let database: TestDatabase;
  beforeAll(async () => {
    database = await createTestDatabase({ migrate: false });
  }, SETUP_TIMEOUT);
  afterAll(() => database.drop());

  it("prints only the code when Postgres refuses the connection", async () => {
    const url = new URL(database.url);
    url.pathname = "/no_such_database";
    expect(await run(["status"], url.href)).toEqual({ code: 1, output: "Failed: error code 3D000" });
  });

  it("applies, then has nothing to apply; status fails until then", { timeout: 30_000 }, async () => {
    const before = await run(["status"], database.url);
    expect(before.code).toBe(1);
    expect(before.output).toContain("pending 0000_extensions");

    expect((await run(["apply"], database.url)).output).toMatch(/^Applied 0000_extensions, 0001_organizations/);
    expect(await run(["apply"], database.url)).toEqual({ code: 0, output: "Nothing to apply." });

    const after = await run(["status"], database.url);
    expect(after.code).toBe(0);
    expect(after.output).toContain("applied 0001_organizations");

    await database.client`insert into drizzle.__drizzle_migrations (hash, created_at) values ('x', 1)`;
    const unknown = await run(["status"], database.url);
    expect(unknown.code).toBe(1);
    expect(unknown.output).toContain("1 applied but not in this checkout");
  });
});
