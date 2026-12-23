import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { runServer } from "../src/server.js";
import { startLogReceiver } from "./support/log-receiver.js";
import { CALLER_SETTINGS } from "./support/settings.js";
import { UNREACHABLE_URL } from "./support/silent-postgres.js";

const SETTINGS = { ...CALLER_SETTINGS, DATABASE_URL: UNREACHABLE_URL, PORT: "0" };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function startServer(env: NodeJS.ProcessEnv, status = 200) {
  const receiver = await startLogReceiver(status);
  cleanups.push(() => receiver.close());
  let out = "";
  let err = "";
  const host = Object.assign(new EventEmitter(), {
    env: { ...env, ...(env.LOG_TOKEN && receiver.settings) },
    stdout: { write: (text: string) => (out += text) },
    stderr: { write: (text: string) => (err += text) },
  });
  const exitCode = runServer(host);
  await vi.waitFor(() => {
    expect(out).toContain("listening");
  });
  const lines = () =>
    out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { host, receiver, exitCode, lines, err: () => err };
}

it("sends nothing without a token", async () => {
  const { host, receiver, exitCode, lines } = await startServer(SETTINGS);
  host.emit("SIGTERM");
  expect(await exitCode).toBe(0);
  expect(lines().map(({ event }) => event)).toEqual(["listening", "stopping", "stopped"]);
  expect(receiver.requests).toEqual([]);
});

it("sends the hosted service every line of stdout, up to the last", async () => {
  const { host, receiver, exitCode, lines } = await startServer({ ...SETTINGS, LOG_TOKEN: "x" });
  await fetch(`http://127.0.0.1:${String(lines()[0]?.port)}/health`);
  host.emit("SIGTERM");
  expect(await exitCode).toBe(0);
  expect(lines().map(({ event }) => event)).toEqual(["listening", "request", "stopping", "stopped"]);
  expect(receiver.lines()).toEqual(lines().map(({ time, ...rest }) => ({ _time: time, ...rest })));
  expect(receiver.requests[0]).toMatchObject({
    path: "/v1/ingest/pharn-observatory",
    headers: { authorization: "Bearer hunter2-token", "content-type": "application/json" },
  });
});

it("sends the same lines to Better Stack when only the settings change", async () => {
  const { host, receiver, exitCode } = await startServer({
    ...SETTINGS,
    LOG_TOKEN: "x",
    LOG_SERVICE: "better-stack",
  });
  host.emit("SIGTERM");
  expect(await exitCode).toBe(0);
  expect(receiver.requests[0]).toMatchObject({ path: "/", lines: [{ dt: expect.any(String) as string }, {}, {}] });
});

it("stops cleanly when the hosted service refuses the lines, and says so on stdout alone", async () => {
  const { host, receiver, exitCode, lines, err } = await startServer({ ...SETTINGS, LOG_TOKEN: "x" }, 401);
  host.emit("SIGTERM");
  expect(await exitCode).toBe(0);
  expect(lines().at(-1)).toMatchObject({ event: "hosted logs failed", status: 401, dropped: 3 });
  expect(receiver.lines().map(({ event }) => event)).not.toContain("hosted logs failed");
  expect(err()).toBe("");
});

it.each([
  ["uncaughtException", "uncaught exception"],
  ["unhandledRejection", "unhandled rejection"],
])("logs an %s once, without its message, and exits with 1", async (emitted, event) => {
  const { host, receiver, exitCode, lines, err } = await startServer({ ...SETTINGS, LOG_TOKEN: "x" });
  host.emit(emitted, Object.assign(new TypeError("secret of ada@example.com"), { code: "ERR_X" }));
  // Neither a second error nor a stop signal during the flush changes anything.
  host.emit("uncaughtException", new Error("second"));
  host.emit("SIGTERM");
  expect(await exitCode).toBe(1);

  const crashes = lines().filter((line) => line.event !== "listening" && line.level === "error");
  expect(crashes).toEqual([
    { time: expect.any(String) as string, level: "error", event, error: "TypeError", code: "ERR_X" },
  ]);
  expect(receiver.lines().filter((line) => line.level === "error")).toMatchObject([{ event }]);
  expect(JSON.stringify([lines(), receiver.lines()])).not.toContain("secret");
  expect(err()).toBe("");
});

it("exits with 1 even when the crash cannot be logged", async () => {
  const { host, exitCode } = await startServer(SETTINGS);
  host.stdout.write = () => {
    throw new Error("EPIPE");
  };
  host.emit("unhandledRejection", "no error at all");
  expect(await exitCode).toBe(1);
});
