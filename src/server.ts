import type { Writable } from "node:stream";
import { setTimeout } from "node:timers/promises";
import { createApp } from "./api/app.js";
import { createBackground, type Background } from "./api/background.js";
import { createTokenVerifiers } from "./api/caller-token.js";
import { startHttpServer } from "./api/http-server.js";
import { logTarget, readConfig, type Config } from "./config.js";
import { onCrash } from "./crash.js";
import { createLogger, describeError, type Logger } from "./domain/log.js";
import { startLogTransport, type LogTransport } from "./log-transport.js";
import { Database } from "./storage/database.js";

/** How long open requests have to finish after a stop signal. Closing the database then takes 5 s at most. */
const STOP_TIMEOUT_MS = 10_000;

/** How long the match of one error, which is under way in a stop, has to finish. The rest of them are dropped. */
const MATCH_STOP_TIMEOUT_MS = 2000;

/** How long the last log lines have to reach the hosted service. In a stop it starts when the database has closed. */
const HOSTED_LOGS_TIMEOUT_MS = 4000;

/** The part of `process` that the server uses. */
export interface Host {
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: { write(text: string): unknown };
  readonly stderr: { write(text: string): unknown };
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  on(event: "uncaughtException", listener: (error: unknown) => void): unknown;
  exit(code: number): unknown;
}

/** Runs the service until SIGINT or SIGTERM and returns its exit code: 0 only after a clean stop. */
export async function runServer(host: Host): Promise<number> {
  let hosted: LogTransport | undefined;
  const closeHosted = () => hosted?.close(HOSTED_LOGS_TIMEOUT_MS);
  const toStdout = (line: string) => {
    host.stdout.write(`${line}\n`);
  };
  const log = createLogger((line) => {
    toStdout(line);
    hosted?.write(line);
  });
  // On stderr, because a broken stdout is such an error.
  const crashLog = createLogger((line) => {
    hosted?.write(line);
    host.stderr.write(`${line}\n`);
  });
  const crashed = onCrash(host, crashLog, closeHosted);

  const settings = readConfig(host.env);
  if ("problems" in settings) {
    host.stderr.write(`${settings.problems.join("\n")}\nFor local use, copy .env.example to .env.\n`);
    return 1;
  }
  const target = logTarget(settings.config);
  // The transport reports its own trouble to stdout alone, or each failure would make a new line to send.
  if (target) hosted = startLogTransport(target, createLogger(toStdout));

  const exitCode = await serve(host, settings.config, log, closeHosted);
  // A stop signal during the flush of a crash must not turn it into a clean stop.
  return crashed() ? 1 : exitCode;
}

async function serve(
  host: Host,
  config: Config,
  log: Logger,
  closeHosted: () => Promise<void> | undefined,
): Promise<number> {
  // Before the start, so that no signal is lost. The listeners stay, or a second signal would kill a server that stops.
  const stopSignal = new Promise<void>((resolve) => {
    host.on("SIGINT", resolve);
    host.on("SIGTERM", resolve);
  });

  let database: Database | undefined;
  let background: Background | undefined;
  try {
    database = new Database(config.DATABASE_URL);
    const verifiers = createTokenVerifiers(config.CALLER_ISSUER, config.CALLER_JWKS_URL);
    background = createBackground(log);
    const app = createApp({ database, log, verifiers, background });
    const server = await startHttpServer(app, config.PORT);
    log.info("listening", { port: server.port });
    await stopSignal;
    log.info("stopping");
    const finished = await server.stop(STOP_TIMEOUT_MS);
    log[finished ? "info" : "error"](finished ? "stopped" : "stopped with requests cut off");
    return finished ? 0 : 1;
  } catch (error) {
    log.error("failed", { port: config.PORT, ...describeError(error) });
    return 1;
  } finally {
    await background?.stop(MATCH_STOP_TIMEOUT_MS);
    // An error here leaves the hosted logs open, for the line of the crash that it becomes.
    await database?.close();
    // That failed the queries of requests that were cut off. They log their end within this turn.
    await setTimeout(0);
    await closeHosted();
  }
}

/** Resolves when `stream` has passed on everything written to it, or after `timeoutMs`: its reader may have stalled. */
export async function flush(stream: Writable, timeoutMs: number): Promise<void> {
  const written = new Promise<void>((resolve) => {
    stream.write("", () => {
      resolve();
    });
  });
  await Promise.race([written, setTimeout(timeoutMs)]);
}
