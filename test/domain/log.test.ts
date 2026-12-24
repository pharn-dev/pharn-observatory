import { describe, expect, it } from "vitest";
import { createLogger, describeError, type LogFields } from "../../src/domain/log.js";

function logged(use: (log: ReturnType<typeof createLogger>) => void): unknown[] {
  const lines: string[] = [];
  use(createLogger((line) => lines.push(line)));
  return lines.map((line) => JSON.parse(line) as unknown);
}

describe("a log line", () => {
  it("is one JSON object with its time, level, event and fields", () => {
    const time = expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) as string;
    expect(
      logged((log) => {
        log.info("listening", { port: 4100 });
        log.error("failed");
      }),
    ).toEqual([
      { time, level: "info", event: "listening", port: 4100 },
      { time, level: "error", event: "failed" },
    ]);
  });

  it("leaves out a field that is not on the list, and cannot be given another event", () => {
    const fields = { status: 200, path: "/secret", event: "other" } as LogFields;
    const [line] = logged((log) => {
      log.info("request", fields);
    });
    expect(line).toMatchObject({ event: "request", status: 200 });
    expect(line).not.toHaveProperty("path");
  });
});

describe("the description of an error", () => {
  it("is the name and code of what the database driver threw, without the message of either", () => {
    const cause = Object.assign(new Error("connect to 10.0.0.1"), { code: "ECONNREFUSED" });
    const error = new Error("Failed query: insert ... params: secret", { cause });
    expect(describeError(error)).toEqual({ error: "Error", code: "ECONNREFUSED" });
  });

  it("is that of the innermost cause, and ends when the causes form a ring", () => {
    const refused = Object.assign(new Error("connect to 10.0.0.1"), { code: "ECONNREFUSED" });
    const error = new Error("refused", { cause: new TypeError("fetch failed", { cause: refused }) });
    expect(describeError(error)).toEqual({ error: "Error", code: "ECONNREFUSED" });

    const ring = new TypeError("ring");
    ring.cause = ring;
    expect(describeError(ring)).toEqual({ error: "TypeError", code: undefined });
  });

  it("has the nearest code above the innermost cause when that one has none", () => {
    // The code of a DOMException is a number.
    const timeout = new DOMException("secret", "TimeoutError");
    const jose = Object.assign(new Error("request timed out", { cause: timeout }), { code: "ERR_JWKS_TIMEOUT" });
    const error = Object.assign(new Error("refused", { cause: jose }), { code: "OUTER" });
    expect(describeError(error)).toEqual({ error: "TimeoutError", code: "ERR_JWKS_TIMEOUT" });
  });

  it("leaves out a name or code that is not one word", () => {
    const error = Object.assign(new TypeError("x"), { name: "user 42 failed", code: 23 });
    expect(describeError(error)).toEqual({ error: undefined, code: undefined });
  });

  it("says nothing about a thrown value that is no error", () => {
    expect(describeError("secret")).toEqual({ error: "unknown" });
  });
});
