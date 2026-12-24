import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";

const BOUNDARY_RULE = "local/module-boundary";

// The repository's own configuration, without the rules that need a file on disk to read its types.
const eslint = new ESLint({ overrideConfig: tseslint.configs.disableTypeChecked });

async function boundaryErrors(filePath: string, code: string, rule = BOUNDARY_RULE): Promise<number> {
  const results = await eslint.lintText(code, { filePath });
  const messages = results.flatMap((result) => result.messages);
  expect(messages.filter((message) => message.fatal)).toEqual([]);
  return messages.filter((message) => message.ruleId === rule).length;
}

describe("the module boundary", { timeout: 30_000 }, () => {
  it.each([
    ["src/domain/probe.ts", 'import { x } from "../api/x.js";'],
    ["src/domain/a/b/probe.ts", 'import { x } from "../../../storage/a/x.js";'],
    ["src/domain/probe.ts", 'import type { X } from "../storage/x.js";'],
    ["src/domain/probe.ts", 'import "../api/x.js";'],
    ["src/domain/probe.ts", 'export { x } from "../api/x.js";'],
    ["src/domain/probe.ts", 'export * from "../storage/x.js";'],
    ["src/domain/probe.ts", 'export const x = await import("../api/x.js");'],
    ["src/domain/probe.ts", "export const x = await import(`../api/x.js`);"],
    ["src/domain/probe.ts", 'export type X = import("../api/x.js").X;'],
    ["src/domain/probe.ts", 'export type X = typeof import("../api/x.js");'],
    ["src/domain/probe.ts", 'import x = require("../api/x.js");'],
    ["src/domain/probe.ts", "export const load = (name: string) => import(name);"],
    ["src/storage/probe.ts", 'import { x } from "../api/x.js";'],
    ["src/storage/probe.ts", 'import { x } from "../api.js";'],
    ["src/domain/probe.ts", 'import { x } from "../env.js";'],
    ["src/domain/a/probe.ts", 'export { x } from "../../env.js";'],
    ["src/storage/probe.ts", 'export type X = import("../env.js").X;'],
    ["src/api/probe.ts", 'export const x = await import("../env.js");'],
    ["src/api/probe.ts", 'import { x } from "../../test/x.js";'],
    ["src/domain/probe.ts", 'import "/repo/src/api/x.js";'],
    ["src/domain/probe.ts", 'import "file:///repo/src/api/x.js";'],
    ["src/domain/probe.ts", 'import "../domain/%2e%2e/api/x.js";'],
    ["src/domain/probe.ts", 'import "../domain//../api/x.js";'],
    ["src/domain/probe.ts", 'import "typescript/../../src/api/x.js";'],
    // The database library outside src/storage.
    ["src/domain/probe.ts", 'import { sql } from "drizzle-orm";'],
    ["src/api/probe.ts", 'import type { SQL } from "drizzle-orm";'],
    ["src/api/probe.ts", 'export { pgTable } from "drizzle-orm/pg-core";'],
    ["src/api/probe.ts", 'export const x = await import("drizzle-kit/api");'],
    ["src/api/probe.ts", 'export type X = import("postgres").Sql;'],
    ["src/probe.ts", 'import postgres from "postgres";'],
    ["src/probe.ts", 'import "drizzle-orm";'],
    // A connection of its own inside src/storage.
    ["src/storage/probe.ts", 'import postgres from "postgres";'],
    ["src/storage/schema/probe.ts", 'import { drizzle } from "drizzle-orm/postgres-js";'],
    ["src/storage/schema/database.ts", 'import { drizzle } from "drizzle-orm/postgres-js";'],
    // A token read outside its verifier.
    ["src/api/probe.ts", 'import { decodeJwt } from "jose";'],
    ["src/probe.ts", 'import { decodeJwt } from "jose/jwt/decode";'],
    ["src/api/probe.ts", 'import { decode } from "hono/jwt";'],
    ["src/api/probe.ts", 'import { jwk } from "hono/jwk";'],
    ["src/api/probe.ts", 'import { bearerAuth } from "hono/bearer-auth";'],
    ["src/api/probe.ts", 'export const x = await import("hono/utils/jwt");'],
    ["src/api/probe.ts", 'import { decode } from "hono/utils/jwt/jwt";'],
    ["src/api/caller-token.ts", 'import { decode } from "hono/jwt";'],
    // An organization id made outside the verifier.
    ["src/api/probe.ts", 'import { toOrganizationId } from "../domain/organization-id.js";'],
    ["src/api/a/probe.ts", 'import * as ids from "../../domain/organization-id.js";'],
    ["src/api/probe.ts", 'import { toOrganizationId } from "../domain/organization-id.ts";'],
    ["src/api/probe.ts", 'import type { OrganizationId as O } from "../domain/organization-id.js";'],
    ["src/api/probe.ts", 'export * from "../domain/organization-id.js";'],
    ["src/api/probe.ts", 'export const x = (await import("../domain/organization-id.js")).toOrganizationId("x");'],
    ["src/api/probe.ts", 'export const x = "x" as import("../domain/organization-id.js").OrganizationId;'],
    // The HTTP framework outside src/api.
    ["src/domain/probe.ts", 'import type { Context } from "hono";'],
    ["src/storage/probe.ts", 'import { routePath } from "hono/route";'],
    ["src/probe.ts", 'import { serve } from "@hono/node-server";'],
  ])("refuses in %s: %s", async (filePath, code) => {
    expect(await boundaryErrors(filePath, code)).toBe(1);
  });

  it.each([
    ["src/api/probe.ts", 'import { x } from "../domain/x.js";'],
    ["src/api/probe.ts", 'import { x } from "../storage/x.js";'],
    ["src/storage/probe.ts", 'import { x } from "../domain/x.js";'],
    ["src/domain/probe.ts", 'import { x } from "./storage-class.js";'],
    ["src/domain/a/probe.ts", 'import { x } from "../x.js";'],
    ["src/domain/a/probe.ts", 'import { x } from "./api/x.js";'],
    ["src/domain/probe.ts", 'import { x } from "some-package/api/x.js";'],
    ["src/domain/probe.ts", 'import { x } from "node:fs/promises";'],
    ["src/domain/probe.ts", 'import { x } from "@scope/package/x.js";'],
    ["src/probe.ts", 'import { x } from "./api/x.js";'],
    ["src/storage/probe.ts", 'import { eq } from "drizzle-orm";'],
    ["src/storage/schema/probe.ts", 'import { pgTable } from "drizzle-orm/pg-core";'],
    ["src/storage/database.ts", 'import postgres from "postgres";'],
    ["src/storage/migrations.ts", 'import { migrate } from "drizzle-orm/postgres-js/migrator";'],
    ["src/api/probe.ts", 'import { x } from "postgres-date";'],
    ["src/api/probe.ts", 'import { routePath } from "hono/route";'],
    ["src/api/probe.ts", 'import { serve } from "@hono/node-server";'],
    ["src/domain/probe.ts", 'import { x } from "honolulu";'],
    ["src/api/caller-token.ts", 'import { jwtVerify } from "jose";'],
    ["src/api/caller-token.ts", 'import { toOrganizationId } from "../domain/organization-id.js";'],
    ["src/storage/probe.ts", 'import { toOrganizationId } from "../domain/organization-id.js";'],
    ["src/api/probe.ts", 'import type { Caller } from "./caller-token.js";'],
  ])("allows in %s: %s", async (filePath, code) => {
    expect(await boundaryErrors(filePath, code)).toBe(0);
  });

  it.each([
    ["src/api/probe.ts", 'export const x = "x" as Caller["organizationId"];', 1],
    ["src/api/probe.ts", 'export const x = <Caller["organizationId"]>"x";', 1],
    ["src/api/probe.ts", "export const x = {} as unknown as Caller;", 1],
    ["src/api/probe.ts", "export const x = {} as InternalCaller;", 1],
    ["src/api/probe.ts", 'export const f = (x: string): x is Caller["organizationId"] => x !== "";', 1],
    ["src/api/probe.ts", "export const f = (c: Context) => c.req.json<{ ids: OrganizationId[] }>();", 1],
    ["src/api/probe.ts", 'export const f = (id: Caller["organizationId"]) => id;', 0],
    ["src/api/caller-token.ts", 'export const x = "x" as OrganizationId;', 0],
  ])("lets only the verifier state that a value is a caller: %s: %s", async (filePath, code, errors) => {
    expect(await boundaryErrors(filePath, code, "no-restricted-syntax")).toBe(errors);
  });
});
