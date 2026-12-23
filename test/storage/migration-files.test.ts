import { readdirSync, readFileSync } from "node:fs";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../../src/storage/migrations.js";
import * as schema from "../../src/storage/schema/index.js";

const readJson = (name: string) => JSON.parse(readFileSync(`${MIGRATIONS_FOLDER}/meta/${name}`, "utf8")) as unknown;
const { entries } = readJson("_journal.json") as { entries: { idx: number; when: number; tag: string }[] };

it("lists every migration file in the journal, in order", () => {
  const files = readdirSync(MIGRATIONS_FOLDER).filter((name) => name.endsWith(".sql"));
  expect(entries.map(({ tag }) => `${tag}.sql`)).toEqual(files.sort());
  expect(entries.map(({ idx }) => idx)).toEqual(entries.map((_, position) => position));
});

it("gives each migration a later time than the one before, or Drizzle would skip it", () => {
  const times = entries.map(({ when }) => when);
  expect(times).toEqual([...new Set(times)].sort((a, b) => a - b));
});

it("has a migration for every change of the schema in code", async () => {
  const last = String(entries.length - 1).padStart(4, "0");
  // "never", because drizzle-kit's own type for a snapshot does not resolve.
  const snapshot = readJson(`${last}_snapshot.json`) as never;
  // Not empty: run `pnpm db:generate`.
  expect(await generateMigration(snapshot, generateDrizzleJson(schema))).toEqual([]);
});
