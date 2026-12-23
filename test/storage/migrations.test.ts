import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { DrizzleQueryError } from "drizzle-orm";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, failureReason, migrationStatus } from "../../src/storage/migrations.js";
import { publicCatalog } from "./support/catalog.js";
import { createTestDatabase, NO_DATABASE, SETUP_TIMEOUT, type TestDatabase } from "./support/test-database.js";

interface MigrationFile {
  readonly tag: string;
  readonly when: number;
  readonly sql: string;
}

const first: MigrationFile = { tag: "0000_first", when: 1000, sql: "create table first (id int);" };
const second: MigrationFile = { tag: "0001_second", when: 2000, sql: "create table second (id int);" };
const between: MigrationFile = { tag: "0001_between", when: 1500, sql: "create table between_them (id int);" };
const broken: MigrationFile = { tag: "0001_broken", when: 2000, sql: "create table broken (id no_such_type);" };

describe("the reason of a failure", () => {
  const said = (severity: string, code: string, message: string) =>
    new postgres.PostgresError({ severity, code, message });
  const withCode = (error: Error, code: string) => Object.assign(error, { code });

  it("is what Postgres said about a statement, without the statement", () => {
    const cause = said("ERROR", "42704", 'type "x" does not exist');
    expect(failureReason(new DrizzleQueryError("select $1", ["secret"], cause))).toBe('type "x" does not exist');
  });

  it.each([
    [said("FATAL", "28000", 'no pg_hba.conf entry for host "192.0.2.1"'), "error code 28000"],
    [said("ERROR", "22P02", 'invalid input syntax for type integer: "secret"'), "error code 22P02"],
    [said("ERROR", "P0001", "DETAIL: Key (organization_id)=(org_a) already exists."), "error code P0001"],
    [withCode(new Error("getaddrinfo ENOTFOUND db.example.com"), "ENOTFOUND"), "error code ENOTFOUND"],
    // What Node throws when a host has more than one address and each one refuses.
    [withCode(new AggregateError([]), "ECONNREFUSED"), "error code ECONNREFUSED"],
    [new Error("No file /home/someone/drizzle/0000_first.sql found"), "unknown error"],
    [new DrizzleQueryError("select $1", ["secret"]), "unknown error"],
    ["not an error", "unknown error"],
  ])("leaves out the text of any other error: %s", (error, reason) => {
    expect(failureReason(error)).toBe(reason);
  });
});

describe.skipIf(NO_DATABASE)("migrations", { timeout: 30_000 }, () => {
  let database: TestDatabase;
  const folders: string[] = [];

  beforeEach(async () => {
    database = await createTestDatabase({ migrate: false });
  }, SETUP_TIMEOUT);

  afterEach(async () => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
    await database.drop();
  });

  /** A migrations folder as drizzle-kit writes it. */
  function folderOf(...files: MigrationFile[]): string {
    const folder = mkdtempSync(join(tmpdir(), "observatory-migrations-"));
    folders.push(folder);
    mkdirSync(join(folder, "meta"));
    for (const { tag, sql } of files) writeFileSync(join(folder, `${tag}.sql`), sql);
    const entries = files.map(({ tag, when }, idx) => ({ idx, when, tag, version: "7", breakpoints: true }));
    writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ version: "7", dialect: "postgresql", entries }));
    return folder;
  }

  const recorded = () => database.client`select * from drizzle.__drizzle_migrations order by id`;
  const tables = async () => (await publicCatalog(database.client)).filter((fact) => fact.startsWith("table "));

  it("applies every migration of the repository, and a second run changes nothing", async () => {
    const applied = await applyMigrations(database.url);
    expect(applied).toEqual((await migrationStatus(database.url)).migrations.map(({ name }) => name));
    expect(applied).toContain("0001_organizations");
    const before = { rows: [...(await recorded())], catalog: await publicCatalog(database.client) };

    expect(await applyMigrations(database.url)).toEqual([]);
    expect({ rows: [...(await recorded())], catalog: await publicCatalog(database.client) }).toEqual(before);
  });

  it("reports what is applied and what is pending, and applies only the pending", async () => {
    expect(await applyMigrations(database.url, folderOf(first))).toEqual(["0000_first"]);
    const both = folderOf(first, second);
    expect(await migrationStatus(database.url, both)).toEqual({
      migrations: [
        { name: "0000_first", state: "applied" },
        { name: "0001_second", state: "pending" },
      ],
      unknown: 0,
    });
    expect(await applyMigrations(database.url, both)).toEqual(["0001_second"]);
  });

  it("refuses a migration that is older than the newest applied one", async () => {
    await applyMigrations(database.url, folderOf(first, second));
    const late = folderOf(first, between, { ...second, tag: "0002_second" });
    await expect(applyMigrations(database.url, late)).rejects.toThrow("Nothing applied: 0001_between is late");
  });

  it("refuses a migration that was edited after it was applied", async () => {
    await applyMigrations(database.url, folderOf(first));
    const edited = folderOf({ ...first, sql: "create table other (id int);" }, second);
    await expect(applyMigrations(database.url, edited)).rejects.toThrow("Nothing applied: 0000_first is changed");
    expect(await tables()).toHaveLength(1);
  });

  it("counts applied migrations that this checkout does not have", async () => {
    await applyMigrations(database.url, folderOf(first, second));
    expect((await migrationStatus(database.url, folderOf(first))).unknown).toBe(1);
  });

  it("applies nothing at all when one migration fails", async () => {
    await expect(applyMigrations(database.url, folderOf(first, broken))).rejects.toThrow();
    expect(await tables()).toEqual([]);
    expect(await recorded()).toHaveLength(0);
  });

  it("gives its own refusal, or what Postgres said about a statement, as the reason of a failure", async () => {
    const reasonFor = async (folder: string) =>
      failureReason(await applyMigrations(database.url, folder).catch((error: unknown) => error));
    expect(await reasonFor(folderOf(first, broken))).toBe('type "no_such_type" does not exist');
    await applyMigrations(database.url, folderOf(first, second));
    expect(await reasonFor(folderOf(first, between))).toBe("Nothing applied: 0001_between is late");
  });

  it("keeps the lock when it waits for longer than a connection's lifetime", async () => {
    const recordLock = `create table lock_kept as
      select exists (select from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted) as kept;`;
    const folder = folderOf({ ...first, sql: recordLock });
    await database.client`select pg_advisory_lock(hashtext('pharn-observatory migrations'))`;
    const run = applyMigrations(`${database.url}?max_lifetime=1`, folder);
    await setTimeout(2000);
    await database.client`select pg_advisory_unlock(hashtext('pharn-observatory migrations'))`;
    expect(await run).toEqual(["0000_first"]);
    expect([...(await database.client`select kept from lock_kept`)]).toEqual([{ kept: true }]);
  });

  it("applies each migration once when two runs start together", async () => {
    const folder = folderOf(first, second);
    const runs = await Promise.all([applyMigrations(database.url, folder), applyMigrations(database.url, folder)]);
    expect(runs.map((names) => names.length).sort()).toEqual([0, 2]);
    expect(await recorded()).toHaveLength(2);
  });
});
