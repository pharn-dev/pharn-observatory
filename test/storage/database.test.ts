import { expect, it, vi } from "vitest";
import { Database } from "../../src/storage/database.js";
import { silentPostgres, type SilentPostgres } from "../support/silent-postgres.js";

it("connects again within a second of the database's return, however long it was away", async () => {
  // The driver's clock, so that a long outage takes no time here. The sockets and the limit of a ping are real.
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const before = await silentPostgres();
  await before.close();
  const database = new Database(before.url);
  let after: SilentPostgres | undefined;
  try {
    // Each step is as long as the driver's longest wait, so each ping is a new attempt.
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      now += 20_000;
      await expect(database.ping(1000)).rejects.toHaveProperty("code", "ECONNREFUSED");
    }
    after = await silentPostgres({ port: Number(new URL(before.url).port) });
    now += 1000;
    // It reached the server, which stays silent. ECONNREFUSED would be the driver still waiting for its next attempt.
    await expect(database.ping(200)).rejects.toHaveProperty("name", "TimeoutError");
  } finally {
    clock.mockRestore();
    await after?.close(); // First: closing the database waits 5 s for a silent server.
    await database.close();
  }
});
