import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { startHttpServer } from "../src/api/http-server.js";
import { runServer } from "../src/server.js";
import { CALLER_SETTINGS } from "./support/settings.js";
import { silentPostgres, UNREACHABLE_URL } from "./support/silent-postgres.js";

class FakeHost extends EventEmitter {
  readonly env: NodeJS.ProcessEnv;
  out = "";
  err = "";
  readonly stdout = { write: (text: string) => (this.out += text) };
  readonly stderr = { write: (text: string) => (this.err += text) };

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
  await fetch(url);
  host.emit("SIGTERM");
  host.emit("SIGTERM");

  expect((await ready).status).toBe(503);
  // Before the exit code: closing the database waits 5 s for a server that is silent but still there.
  await postgres.close();
  expect(await exitCode).toBe(0);
  expect(host.events().map(({ event }) => event)).toEqual(["listening", "request", "stopping", "request", "stopped"]);
});
