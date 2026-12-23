import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { beforeAll, describe, expect, it } from "vitest";
import { startLogReceiver } from "./support/log-receiver.js";
import { CALLER_SETTINGS } from "./support/settings.js";
import { UNREACHABLE_URL } from "./support/silent-postgres.js";

/** `node dist/main.js`, as `pnpm start` runs it, with only these variables. */
function start(env: Record<string, string>, args = ["dist/main.js"]) {
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
  return { child, lines: createInterface({ input: child.stdout }), exit: once(child, "close"), err: () => err };
}

describe("the server process", { timeout: 30_000 }, () => {
  beforeAll(() => {
    execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"]);
  }, 60_000);

  it("exits with 1 and names a required variable that is missing", async () => {
    const { exit, err } = start({});
    expect(await exit).toEqual([1, null]);
    expect(err()).toContain("DATABASE_URL is not set");
  });

  it("serves without a database, says that it is not ready, and exits with 0 on SIGTERM", async () => {
    const { child, lines, exit, err } = start({ ...CALLER_SETTINGS, DATABASE_URL: UNREACHABLE_URL, PORT: "0" });
    const events: { event: string; port?: number }[] = [];
    const listening = Promise.withResolvers<number>();
    lines.on("line", (line) => {
      const entry = JSON.parse(line) as (typeof events)[number];
      events.push(entry);
      if (entry.event === "listening") listening.resolve(entry.port ?? 0);
    });
    try {
      const url = `http://127.0.0.1:${String(await listening.promise)}/health`;
      expect((await fetch(url)).status).toBe(200);
      expect((await fetch(`${url}/ready`)).status).toBe(503);
      child.kill("SIGTERM");
      expect(await exit).toEqual([0, null]);
    } finally {
      child.kill("SIGKILL");
    }
    expect(events.map(({ event }) => event)).toEqual(["listening", "request", "request", "stopping", "stopped"]);
    expect(err()).toBe("");
  });

  it.each(["exception", "rejection"])("logs an %s that nothing catches once, with its request id", async (CRASH) => {
    const receiver = await startLogReceiver();
    const { child, lines, exit, err } = start(
      { ...CALLER_SETTINGS, DATABASE_URL: UNREACHABLE_URL, PORT: "0", CRASH, ...receiver.settings },
      ["--import", "./test/support/crash.ts", "dist/main.js"],
    );
    const written: string[] = [];
    const listening = Promise.withResolvers<number>();
    lines.on("line", (line) => {
      written.push(line);
      listening.resolve((JSON.parse(line) as { port?: number }).port ?? 0);
    });
    const requestId = "0b9f6c1e-3c1f-4a52-9d53-0f6f5f0f8a11";
    try {
      const url = `http://127.0.0.1:${String(await listening.promise)}/health/ready`;
      // The server may exit before it answers.
      await fetch(url, { headers: { "X-Request-Id": requestId } }).catch(() => undefined);
      expect(await exit).toEqual([1, null]);
    } finally {
      child.kill("SIGKILL");
      await receiver.close();
    }
    const crash = { level: "error", event: "crashed", requestId, error: "TypeError" };
    // One line is all that stderr has.
    expect(JSON.parse(err())).toEqual({ time: expect.any(String) as string, ...crash });
    expect(receiver.lines().filter(({ event }) => event === "crashed")).toMatchObject([crash]);
    expect(written.join() + err()).not.toMatch(/secret-message|hunter2|crash\.ts/);
  });

  it.each([
    [200, 0],
    [403, 1],
  ])("sends one line with pnpm log:check: a %i gives exit code %i", async (status, code) => {
    const receiver = await startLogReceiver(status);
    const env = { ...CALLER_SETTINGS, DATABASE_URL: UNREACHABLE_URL, ...receiver.settings };
    const { exit, err } = start(env, ["scripts/send-log-line.mjs"]);
    expect(await exit).toEqual([code, null]);
    expect(receiver.lines()).toMatchObject([{ event: "log check", requestId: expect.any(String) as string }]);
    expect(err()).toBe("");
    await receiver.close();
  });

  it("does not pass pnpm log:check without a token", async () => {
    const { exit, err } = start({ ...CALLER_SETTINGS, DATABASE_URL: UNREACHABLE_URL }, ["scripts/send-log-line.mjs"]);
    expect(await exit).toEqual([1, null]);
    expect(err()).toBe("LOG_TOKEN is not set.\n");
  });

  /** Starts the server, stops reading these outputs, as `| head -1` does, and sends a request, which it logs. */
  async function breakOutputs(...outputs: ("stdout" | "stderr")[]) {
    const { child, lines, exit, err } = start({ ...CALLER_SETTINGS, DATABASE_URL: UNREACHABLE_URL, PORT: "0" });
    try {
      const [line] = (await once(lines, "line")) as [string];
      for (const output of outputs) {
        child[output].destroy();
        await once(child[output], "close");
      }
      const { port } = JSON.parse(line) as { port: number };
      // The server may end before its answer arrives.
      await fetch(`http://127.0.0.1:${String(port)}/health`).catch(() => undefined);
      return { code: await exit, err: err() };
    } finally {
      child.kill("SIGKILL");
    }
  }

  it("ends with one log line, without a message or a stack, when stdout breaks", async () => {
    const { code, err } = await breakOutputs("stdout");
    expect(code).toEqual([1, null]);
    expect(JSON.parse(err)).toEqual({
      time: expect.any(String) as string,
      level: "error",
      event: "crashed",
      error: "Error",
      code: "EPIPE",
    });
  });

  it("ends when stderr is broken as well", async () => {
    expect((await breakOutputs("stdout", "stderr")).code).toEqual([1, null]);
  });
});
