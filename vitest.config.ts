import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Pharn Guard reads coverage/lcov.info.
      reporter: ["text-summary", "lcov"],
      reportsDirectory: "coverage",
    },
  },
});
