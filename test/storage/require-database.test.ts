import { expect, it, vi } from "vitest";
import { requireDatabase } from "./support/require-database.js";
import { localServerUrl } from "./support/test-database.js";

it("fails in CI without a database, so CI cannot skip the database tests", () => {
  expect(() => {
    requireDatabase({ CI: "true" }, vi.fn());
  }).toThrow("DATABASE_URL is not set");
});

it("warns elsewhere without a database, and says nothing with one", () => {
  const warn = vi.fn();
  requireDatabase({ CI: "true", DATABASE_URL: "postgresql://127.0.0.1/postgres" }, warn);
  expect(warn).not.toHaveBeenCalled();
  requireDatabase({}, warn);
  expect(warn).toHaveBeenCalledOnce();
});

it("refuses to create test databases on another machine", () => {
  expect(() => localServerUrl("postgresql://db.example.com/postgres")).toThrow("on this machine");
  expect(localServerUrl("postgresql://127.0.0.1:54322/postgres").port).toBe("54322");
});
