import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// The database tests read DATABASE_URL, from .env like the db:* commands.
if (existsSync(".env")) process.loadEnvFile(".env");

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/storage/support/require-database.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Pharn Guard reads coverage/lcov.info.
      reporter: ["text-summary", "lcov"],
      reportsDirectory: "coverage",
    },
  },
});
