import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

/** `drizzle/` in the repository root, from `src/storage` and from `dist/storage` alike. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** `late`: older than the newest applied one, so Drizzle would skip it. `changed`: edited after it was applied. */
export type MigrationState = "applied" | "pending" | "late" | "changed";

export interface MigrationStatus {
  readonly migrations: readonly { readonly name: string; readonly state: MigrationState }[];
  /** How many applied migrations this checkout does not have. */
  readonly unknown: number;
}

interface Journal {
  readonly entries: readonly { readonly tag: string }[];
}

function stateOf(when: number, hash: string, appliedHash: string | undefined, newest: number): MigrationState {
  if (appliedHash !== undefined) return appliedHash === hash ? "applied" : "changed";
  return when > newest ? "pending" : "late";
}

async function readStatus(client: postgres.Sql, folder: string): Promise<MigrationStatus> {
  const [table] = await client<{ exists: boolean }[]>`
    select to_regclass('drizzle.__drizzle_migrations') is not null as exists`;
  const rows =
    table?.exists === true
      ? await client<{ hash: string; created_at: string }[]>`select hash, created_at from drizzle.__drizzle_migrations`
      : [];
  const applied = new Map(rows.map((row) => [Number(row.created_at), row.hash]));
  const newest = Math.max(0, ...applied.keys());

  // Drizzle reads the files in journal order, so the two lists have the same positions.
  const { entries } = JSON.parse(readFileSync(`${folder}/meta/_journal.json`, "utf8")) as Journal;
  const migrations = readMigrationFiles({ migrationsFolder: folder }).map((file, position) => {
    const state = stateOf(file.folderMillis, file.hash, applied.get(file.folderMillis), newest);
    applied.delete(file.folderMillis);
    return { name: entries[position]?.tag ?? "?", state };
  });
  return { migrations, unknown: applied.size };
}

async function withClient<T>(url: string, use: (client: postgres.Sql) => Promise<T>): Promise<T> {
  const client = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    return await use(client);
  } finally {
    await client.end({ timeout: 5 });
  }
}

export async function migrationStatus(url: string, folder = MIGRATIONS_FOLDER): Promise<MigrationStatus> {
  return withClient(url, (client) => readStatus(client, folder));
}

/**
 * Applies every pending migration in one transaction and returns their names. Refuses to start when one is late or
 * changed. `url` is a direct or session-mode connection: the lock below does not hold through a transaction pooler.
 */
export async function applyMigrations(url: string, folder = MIGRATIONS_FOLDER): Promise<string[]> {
  return withClient(url, async (client) => {
    // Both hold for this one connection: a second run waits its turn, and a statement waits 5 s at most for a table.
    await client`select pg_advisory_lock(hashtext('pharn-observatory migrations'))`;
    await client`set lock_timeout = '5s'`;
    const { migrations } = await readStatus(client, folder);
    const refused = migrations.filter(({ state }) => state === "late" || state === "changed");
    if (refused.length > 0) {
      throw new Error(`Nothing applied: ${refused.map(({ name, state }) => `${name} is ${state}`).join(", ")}`);
    }
    await migrate(drizzle(client), { migrationsFolder: folder });
    return migrations.filter(({ state }) => state === "pending").map(({ name }) => name);
  });
}
