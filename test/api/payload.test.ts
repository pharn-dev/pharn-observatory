import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { checkPayload } from "../../src/api/payload.js";
import { fullPayload, group, NOW, payload, SIGNATURE_A, wire } from "../support/errors-payload.js";

/**
 * The intake accepts exactly what Phargus sends
 * (`src/api/production-errors.v1.json`, closed at every level,
 * every string capped and pattern-checked) and names the failing field.
 */

function validate(body: unknown) {
  return checkPayload(wire(body), NOW);
}

/** Sets `value` at a JSON pointer of a deep copy of `body`. */
function withValue(body: unknown, pointer: string, value: unknown): unknown {
  const copy = wire(body) as Record<string, unknown>;
  const segments = pointer.split("/").slice(1);
  let target: Record<string, unknown> = copy;
  for (const segment of segments.slice(0, -1)) {
    target = target[segment] as Record<string, unknown>;
  }
  target[segments[segments.length - 1]!] = value;
  return copy;
}

describe("checkPayload", () => {
  it("accepts a body as Phargus's payload builder writes it", () => {
    const result = validate(payload());
    expect(result.ok).toBe(true);
  });

  it("accepts every optional field Phargus may send (unmapped, traffic, no code or commit)", () => {
    const result = validate(fullPayload());
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.payload.traffic).toHaveLength(2);
  });

  it("accepts an empty group list (an interval with requests and no error)", () => {
    expect(validate(payload([])).ok).toBe(true);
  });

  it("refuses an unknown field and names it", () => {
    expect(validate({ ...payload(), message: "x" })).toEqual({
      ok: false,
      field: "/message",
      problem: "unknown_field",
    });
    expect(validate(payload([{ ...group(), stack: "at x" } as never]))).toEqual({
      ok: false,
      field: "/groups/0/stack",
      problem: "unknown_field",
    });
    const frameExtra = withValue(payload(), "/groups/0/frames/0/file", "/x");
    expect(validate(frameExtra)).toEqual({
      ok: false,
      field: "/groups/0/frames/0/file",
      problem: "unknown_field",
    });
  });

  it("never echoes an unknown property name that is not a plain identifier", () => {
    const result = validate({ ...payload(), "someone@example.com": 1 });
    expect(result).toEqual({
      ok: false,
      field: "/*",
      problem: "unknown_field",
    });
  });

  it("refuses a string over its cap and names the field", () => {
    expect(validate(payload([group({ class: "A".repeat(129) })]))).toEqual({
      ok: false,
      field: "/groups/0/class",
      problem: "too_long",
    });
    const longPath = withValue(payload(), "/groups/0/frames/0/path", `${"a/".repeat(256)}x.ts`);
    expect(validate(longPath)).toMatchObject({
      ok: false,
      field: "/groups/0/frames/0/path",
    });
    const longFunction = withValue(payload(), "/groups/0/frames/1/function", "f".repeat(257));
    expect(validate(longFunction)).toMatchObject({
      ok: false,
      field: "/groups/0/frames/1/function",
    });
  });

  it("refuses a frame path with a `..` segment and names the path", () => {
    for (const path of ["src/../secret.ts", "../a.ts", "a/..", "./a.ts", "/abs/a.ts"]) {
      const body = withValue(payload(), "/groups/0/frames/0/path", path);
      expect(validate(body)).toEqual({
        ok: false,
        field: "/groups/0/frames/0/path",
        problem: "pattern_mismatch",
      });
    }
  });

  it("names the field of the frame's own branch (an in-app frame's position, another frame's name)", () => {
    const badLine = withValue(payload(), "/groups/0/frames/0/line", 0);
    expect(validate(badLine)).toEqual({
      ok: false,
      field: "/groups/0/frames/0/line",
      problem: "out_of_range",
    });
    const missingPath = wire(payload()) as {
      groups: { frames: Record<string, unknown>[] }[];
    };
    delete missingPath.groups[0]!.frames[0]!.path;
    expect(validate(missingPath)).toEqual({
      ok: false,
      field: "/groups/0/frames/0/path",
      problem: "missing_field",
    });
    const locatedNonApp = withValue(payload(), "/groups/0/frames/1/line", 3);
    expect(validate(locatedNonApp)).toEqual({
      ok: false,
      field: "/groups/0/frames/1/line",
      problem: "unknown_field",
    });
  });

  it("refuses an e-mail address and a URL in every string field", () => {
    const stringFields = [
      "/runtime/name",
      "/runtime/version",
      "/groups/0/signature",
      "/groups/0/class",
      "/groups/0/code",
      "/groups/0/origin",
      "/groups/0/commit",
      "/groups/0/frames/0/path",
      "/groups/0/frames/0/function",
      "/groups/0/frames/1/function",
      "/traffic/0/commit",
    ];
    const values = [
      "someone@example.com",
      "https://example.com/users/42?email=someone@example.com",
      "src/someone@example.com",
      "mailto:someone@example.com",
    ];
    for (const field of stringFields) {
      for (const value of values) {
        const result = validate(withValue(fullPayload(), field, value));
        expect(result.ok, `${field} = ${value}`).toBe(false);
        if (!result.ok) expect(result.field).toBe(field);
      }
    }
  });

  it("refuses a commit sha outside 7 to 40 lower-case hex", () => {
    for (const commit of ["abc123", "A".repeat(40), "g".repeat(7), "a".repeat(41)]) {
      const result = validate(payload([group({ commit })]));
      expect(result).toMatchObject({ ok: false, field: "/groups/0/commit" });
    }
  });

  it("refuses more than 100 groups and more than 10 frames", () => {
    const groups = Array.from({ length: 101 }, () => group());
    expect(validate(payload(groups))).toEqual({
      ok: false,
      field: "/groups",
      problem: "too_many_items",
    });
    const frames = Array.from({ length: 11 }, () => ({
      inApp: false as const,
    }));
    expect(validate(payload([group({ frames })]))).toEqual({
      ok: false,
      field: "/groups/0/frames",
      problem: "too_many_items",
    });
  });

  it("refuses a missing top-level field, a wrong type and an unknown schema version", () => {
    expect(validate({ schemaVersion: 1, runtime: payload().runtime })).toEqual({
      ok: false,
      field: "/groups",
      problem: "missing_field",
    });
    expect(validate(payload([group({ count: "3" as never })]))).toEqual({
      ok: false,
      field: "/groups/0/count",
      problem: "wrong_type",
    });
    expect(validate({ ...payload(), schemaVersion: 2 })).toEqual({
      ok: false,
      field: "/schemaVersion",
      problem: "invalid_value",
    });
    expect(validate([])).toEqual({
      ok: false,
      field: "/",
      problem: "wrong_type",
    });
  });

  it("refuses a group whose lastSeen is before its firstSeen", () => {
    const result = validate(payload([group(), group({ firstSeen: NOW - 10, lastSeen: NOW - 20 })]));
    expect(result).toEqual({
      ok: false,
      field: "/groups/1/lastSeen",
      problem: "before_first_seen",
    });
  });

  it("refuses a lastSeen more than a day ahead of the server's clock", () => {
    const ahead = NOW + 24 * 60 * 60 * 1000;
    expect(validate(payload([group({ lastSeen: ahead })])).ok).toBe(true);
    expect(validate(payload([group({ lastSeen: ahead + 1 })]))).toEqual({
      ok: false,
      field: "/groups/0/lastSeen",
      problem: "in_the_future",
    });
  });

  it("keeps the signature grammar of Phargus (v1 and 64 hex)", () => {
    expect(validate(payload([group({ signature: SIGNATURE_A })])).ok).toBe(true);
    expect(validate(payload([group({ signature: "v2:abc" })]))).toMatchObject({
      ok: false,
      field: "/groups/0/signature",
    });
  });
});

it("checks with Phargus's schema, byte for byte", () => {
  // Phargus 0.4.0 and pharn-app have this file. After a change there, copy it again and take its new digest.
  const digest = createHash("sha256").update(readFileSync("src/api/production-errors.v1.json")).digest("hex");
  expect(digest).toBe("8270fb563acd0aa9330ac662ac08b4e84a3712d5a8205552615b48b2a6611ab5");
});
