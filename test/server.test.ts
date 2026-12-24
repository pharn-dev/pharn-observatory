import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { parseEnv } from "node:util";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { startHttpServer } from "../src/api/http-server.js";
import { flush, runServer } from "../src/server.js";
import { CALLER_SETTINGS } from "./support/settings.js";
import { silentPostgres, UNREACHABLE_URL } from "./support/silent-postgres.js";

class FakeHost extends EventEmitter {
  readonly env: NodeJS.ProcessEnv;
  out = "";
  err = "";
  readonly stdout = { write: (text: string) => (this.out += text) };
  readonly stderr = { write: (text: string) => (this.err += text) };
  readonly exit = vi.fn<(code: number) => void>();

  constructor(env: NodeJS.ProcessEnv) {
    super();
    this.env = env;
  }

  events() {
    const lines = this.out.trim().split("\n");
    return lines.map((line) => JSON.parse(line) as { event: string; port?: number; code?: string });
  }
}

it("does not start without a required variable, and names it", async () => {
  const host = new FakeHost({});
  expect(await runServer(host)).toBe(1);
  expect(host.err).toContain("DATABASE_URL is not set");
  expect(host.err).toContain("copy .env.example to .env");
  expect(host.out).toBe("");
});

it("does not start with the local token issuer in production", async () => {
  const example = parseEnv(readFileSync(".env.example", "utf8"));
  const host = new FakeHost({ ...example, NODE_ENV: "production" });
  expect(await runServer(host)).toBe(1);
  expect(host.err).toContain("CALLER_ISSUER is not valid");
  expect(host.err).toContain("CALLER_JWKS_URL is not valid");
  expect(host.out).toBe("");
});

it("fails when the port is taken", async () => {
  const other = await startHttpServer(new Hono(), 0);
  const host = new FakeHost({ ...CALLER_SETTINGS, DATABASE_URL: UNREACHABLE_URL, PORT: String(other.port) });
  expect(await runServer(host)).toBe(1);
  expect(host.events()).toMatchObject([{ event: "failed", port: other.port, code: "EADDRINUSE" }]);
  await other.stop(1000);
});

it("answers an open request after a stop signal, then stops cleanly", { timeout: 20_000 }, async () => {
  const postgres = await silentPostgres();
  const host = new FakeHost({ ...CALLER_SETTINGS, DATABASE_URL: postgres.url, PORT: "0" });
  const exitCode = runServer(host);
  await vi.waitFor(() => {
    expect(host.out).toContain("listening");
  });
  const url = `http://127.0.0.1:${String(host.events()[0]?.port)}/health`;

  // The database never answers, so this request is open for the whole 2 seconds.
  const ready = fetch(`${url}/ready`);
  // Or the stop signal could come before the server has accepted this request.
  await postgres.connected;
  await fetch(url);
  host.emit("SIGTERM");
  host.emit("SIGTERM");

  expect((await ready).status).toBe(503);
  // Before the exit code: closing the database waits 5 s for a server that is silent but still there.
  await postgres.close();
  expect(await exitCode).toBe(0);
  expect(host.events().map(({ event }) => event)).toEqual(["listening", "request", "stopping", "request", "stopped"]);
});

it("logs an error outside a request as one line without its message or stack, and exits with 1", async () => {
  const host = new FakeHost({});
  await runServer(host); // Stops at the missing setting. The handler is there before that.
  host.err = "";
  host.emit("uncaughtException", Object.assign(new TypeError("secret"), { code: "EPIPE" }));
  expect(JSON.parse(host.err) as unknown).toEqual({
    time: expect.any(String) as string,
    level: "error",
    event: "crashed",
    error: "TypeError",
    code: "EPIPE",
  });
  expect(host.exit).toHaveBeenCalledExactlyOnceWith(1);
});

it("waits for a slow reader of the logs, but not for one that has stalled", async () => {
  const taken: string[] = [];
  const slow = new Writable({
    write(chunk: Buffer, _encoding, done) {
      setTimeout(() => {
        taken.push(chunk.toString());
        done();
      }, 20);
    },
  });
  slow.write("request\n");
  slow.write("stopped\n");
  await flush(slow, 5000);
  expect(taken.join("")).toBe("request\nstopped\n");

  const stalled = new Writable({ write: () => undefined });
  stalled.write("request\n");
  const start = performance.now();
  await flush(stalled, 50);
  expect(performance.now() - start).toBeLessThan(1000);
});
