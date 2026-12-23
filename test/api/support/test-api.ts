import type { Hono } from "hono";
import { createApp } from "../../../src/api/app.js";
import { createLogger } from "../../../src/domain/log.js";
import { Database } from "../../../src/storage/database.js";
import { createTestDatabase, type TestDatabase } from "../../storage/support/test-database.js";

export interface TestApi {
  readonly app: Hono;
  /** Every line logged so far. */
  readonly lines: readonly string[];
  request(path: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

/** The API in this process, without a port, on the database at `url`. Close it in `afterAll`. */
export function testApi(url: string): TestApi {
  const lines: string[] = [];
  const database = new Database(url);
  const app = createApp({ database, log: createLogger((line) => lines.push(line)) });
  return {
    app,
    lines,
    request: async (path, init) => app.request(path, init),
    close: () => database.close(),
  };
}

/** The API on a new, migrated database of its own. `close` also drops that database. */
export async function createTestApi(): Promise<TestApi & { readonly testDatabase: TestDatabase }> {
  const testDatabase = await createTestDatabase();
  const api = testApi(testDatabase.url);
  return {
    ...api,
    testDatabase,
    close: async () => {
      await api.close();
      await testDatabase.drop();
    },
  };
}
