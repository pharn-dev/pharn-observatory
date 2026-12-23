import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { applyMigrations } from "../../../src/storage/migrations.js";
import { refuseTarget } from "../../../src/storage/target.js";

/** For `describe.skipIf`. CI refuses to start without a database (require-database.ts). */
export const NO_DATABASE = !process.env.DATABASE_URL;

/** Starting a database and migrating it, on a busy CI runner. */
export const SETUP_TIMEOUT = 60_000;

export interface TestDatabase {
  readonly url: string;
  readonly client: postgres.Sql;
  drop(): Promise<void>;
}

/** DATABASE_URL, when it is on this machine: the tests create and drop databases on that server. */
export function localServerUrl(value = process.env.DATABASE_URL): URL {
  const url = new URL(value ?? "");
  if (refuseTarget(url.href, {}) !== undefined) {
    throw new Error("The database tests run only against a database on this machine.");
  }
  return url;
}

async function onServer(statement: string): Promise<void> {
  const client = postgres(localServerUrl().href, { max: 1, onnotice: () => undefined });
  try {
    await client.unsafe(statement);
  } finally {
    await client.end();
  }
}

/** A new database with every migration applied, for one test file. Drop it in `afterAll`. */
export async function createTestDatabase({ migrate = true } = {}): Promise<TestDatabase> {
  // The first migration knows a test database by this prefix.
  const name = `observatory_test_${randomUUID().replaceAll("-", "")}`;
  const url = localServerUrl();
  url.pathname = `/${name}`;
  await onServer(`create database ${name} template template0`);

  const client = postgres(url.href, { max: 1, onnotice: () => undefined });
  const drop = async () => {
    await client.end({ timeout: 5 });
    await onServer(`drop database if exists ${name} with (force)`);
  };
  try {
    // What Supabase sets in a hosted project, so that the tests see the migrations take it back.
    await client`alter default privileges in schema public
      grant all on tables to anon, authenticated, service_role`;
    await client`alter default privileges in schema public
      grant all on functions to anon, authenticated, service_role`;
    if (migrate) await applyMigrations(url.href);
  } catch (error) {
    await drop();
    throw error;
  }
  return { url: url.href, client, drop };
}
