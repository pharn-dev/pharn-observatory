import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";

const BOUNDARY_RULE = "local/module-boundary";

// The repository's own configuration, without the rules that need a file on disk to read its types.
const eslint = new ESLint({ overrideConfig: tseslint.configs.disableTypeChecked });

async function boundaryErrors(filePath: string, code: string): Promise<number> {
  const results = await eslint.lintText(code, { filePath });
  const messages = results.flatMap((result) => result.messages);
  expect(messages.filter((message) => message.fatal)).toEqual([]);
  return messages.filter((message) => message.ruleId === BOUNDARY_RULE).length;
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
  ])("allows in %s: %s", async (filePath, code) => {
    expect(await boundaryErrors(filePath, code)).toBe(0);
  });
});
