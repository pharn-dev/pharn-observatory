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

it.each([
  "postgresql://127.0.0.1/postgres?host=db.example.com",
  "postgresql://127.0.0.1#@db.example.com/postgres",
  "postgresql://127.0.0.1#?host=db.example.com",
  // The same server, but another database than the new one a test asked for.
  "postgresql://127.0.0.1/postgres?dbname=postgres",
  "postgresql://127.0.0.1/postgres?database=postgres",
])("refuses %s, which postgres.js would connect to something else", (url) => {
  expect(() => localServerUrl(url)).toThrow("on this machine");
});
