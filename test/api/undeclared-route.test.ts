import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { UNREACHABLE_URL } from "../support/silent-postgres.js";
import { testApi } from "./support/test-api.js";

// In a file of its own, because the mock holds for the whole file.
vi.mock("../../src/api/health.js", () => ({ healthRoutes: () => new Hono().get("/", (c) => c.text("ok")) }));

it("the API is not created with a route that has no auth declaration", () => {
  expect(() => testApi(UNREACHABLE_URL)).toThrow("GET /health must start with its one auth declaration");
});
