import type { Hono } from "hono";
import type { Issuer } from "../../../dev/issuer.js";
import { createApp } from "../../../src/api/app.js";
import { createBackground } from "../../../src/api/background.js";
import { createTokenVerifiers } from "../../../src/api/caller-token.js";
import { createLogger } from "../../../src/domain/log.js";
import { Database } from "../../../src/storage/database.js";
import { createTestDatabase, type TestDatabase } from "../../storage/support/test-database.js";

/** For the tests that need no token: nothing answers there. */
const NO_ISSUER = { url: "https://issuer.example", jwksUrl: "http://127.0.0.1:1/jwks.json" };

type TrustedIssuer = Pick<Issuer, "url" | "jwksUrl">;

export interface TestApi {
  readonly app: Hono;
  readonly database: Database;
  /** Every line logged so far. */
  readonly lines: readonly string[];
  /** Waits for the matches after the answer too, so that they do not run into the next test. */
  request(path: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

/**
 * The API in this process, without a port, on the database at `url`. It accepts the tokens of `issuer`, which comes from
 * `startIssuer()` (dev/issuer.ts). Close it in `afterAll`.
 */
export function testApi(url: string, issuer: TrustedIssuer = NO_ISSUER): TestApi {
  const lines: string[] = [];
  const database = new Database(url);
  const verifiers = createTokenVerifiers(issuer.url, issuer.jwksUrl);
  const log = createLogger((line) => lines.push(line));
  const background = createBackground(log);
  const app = createApp({ database, log, verifiers, background });
  return {
    app,
    database,
    lines,
    request: async (path, init) => {
      const response = await app.request(path, init);
      await background.idle();
      return response;
    },
    close: async () => {
      await background.stop(2000);
      await database.close();
    },
  };
}

/** The API on a new, migrated database of its own. `close` also drops that database. */
export async function createTestApi(
  issuer?: TrustedIssuer,
): Promise<TestApi & { readonly testDatabase: TestDatabase }> {
  const testDatabase = await createTestDatabase();
  const api = testApi(testDatabase.url, issuer);
  return {
    ...api,
    testDatabase,
    close: async () => {
      await api.close();
      await testDatabase.drop();
    },
  };
}
