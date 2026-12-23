import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";

const BOUNDARY_RULES = ["@typescript-eslint/no-restricted-imports", "no-restricted-syntax"];

// The repository's own configuration, without the rules that need a file on disk to read its types.
const eslint = new ESLint({ overrideConfig: tseslint.configs.disableTypeChecked });

async function boundaryErrors(filePath: string, code: string): Promise<number> {
  const results = await eslint.lintText(code, { filePath });
  const messages = results.flatMap((result) => result.messages);
  expect(messages.filter((message) => message.fatal)).toEqual([]);
  return messages.filter((message) => BOUNDARY_RULES.includes(message.ruleId ?? "")).length;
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
    ["src/storage/probe.ts", 'import { x } from "../api/x.js";'],
  ])("refuses in %s: %s", async (filePath, code) => {
    expect(await boundaryErrors(filePath, code)).toBe(1);
  });

  it.each([
    ["src/api/probe.ts", 'import { x } from "../domain/x.js";'],
    ["src/api/probe.ts", 'import { x } from "../storage/x.js";'],
    ["src/storage/probe.ts", 'import { x } from "../domain/x.js";'],
    ["src/domain/probe.ts", 'import { x } from "./storage-class.js";'],
  ])("allows in %s: %s", async (filePath, code) => {
    expect(await boundaryErrors(filePath, code)).toBe(0);
  });
});
