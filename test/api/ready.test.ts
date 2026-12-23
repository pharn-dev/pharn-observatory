import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_DATABASE, SETUP_TIMEOUT } from "../storage/support/test-database.js";
import { createTestApi } from "./support/test-api.js";

describe.skipIf(NO_DATABASE)("the health endpoints with a database", () => {
  let api: Awaited<ReturnType<typeof createTestApi>>;
  beforeAll(async () => {
    api = await createTestApi();
  }, SETUP_TIMEOUT);
  afterAll(() => api.close());

  it("answer 200, then 503 for readiness alone once the database is gone", { timeout: 30_000 }, async () => {
    expect((await api.request("/health/ready")).status).toBe(200);
    await api.testDatabase.drop();
    expect((await api.request("/health/ready")).status).toBe(503);
    expect((await api.request("/health")).status).toBe(200);
  });
});
