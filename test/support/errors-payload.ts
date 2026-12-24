import type { ErrorGroup, ErrorsPayload } from "../../src/domain/production-errors/payload.js";

/** Bodies that pharn-app accepts: the fixtures of its own tests of `POST /api/v1/errors`. */

export const NOW = Date.parse("2026-12-06T12:00:00.000Z");

export const SIGNATURE_A = `v1:${"a".repeat(64)}`;
export const SIGNATURE_B = `v1:${"b".repeat(64)}`;
export const COMMIT_1 = "fa1eade47b73733d6312d5abfad33ce9e4068081";
export const COMMIT_2 = "0c2b9e4";

/** Undefined leaves an optional field out: JSON has no undefined. */
type Overrides<T> = { [K in keyof T]?: T[K] | undefined };

export function group(overrides: Overrides<ErrorGroup> = {}): ErrorGroup {
  return {
    signature: SIGNATURE_A,
    class: "TypeError",
    code: "ERR_INVALID_ARG_TYPE",
    origin: "uncaught",
    frames: [
      { inApp: true, path: "src/server/handler.ts", line: 42, column: 7, function: "handleRequest" },
      { inApp: false, function: "Module._compile" },
    ],
    commit: COMMIT_1,
    count: 3,
    firstSeen: NOW - 60_000,
    lastSeen: NOW - 1000,
    ...overrides,
  } as ErrorGroup;
}

export function payload(groups: readonly ErrorGroup[] = [group()], extra: Partial<ErrorsPayload> = {}): ErrorsPayload {
  return { schemaVersion: 1, runtime: { name: "node", version: "22.11.0" }, groups, ...extra };
}

/** A body with every field that Phargus may send. */
export function fullPayload(): ErrorsPayload {
  const frames = [
    {
      inApp: true,
      path: "@scope/pkg/src/a-b_c.(x)[y]~z.ts",
      line: 1,
      column: 1,
      function: "Object.<anonymous> [as run]",
      unmapped: true,
    },
    { inApp: false },
  ] as const;
  const second = { signature: SIGNATURE_B, class: "$Err_1", origin: "handled" } as const;
  return payload([group({ frames }), group({ ...second, code: undefined, commit: undefined, frames: [] })], {
    traffic: [
      { commit: COMMIT_1, requests: 120, dropped: 3, lowerBound: true },
      { requests: 5, dropped: 0 },
    ],
  });
}

/** What the wire makes of a body: a field that is undefined is gone. */
export const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
