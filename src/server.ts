import { createApp } from "./api/app.js";
import { createCallerVerifier } from "./api/caller-token.js";
import { startHttpServer } from "./api/http-server.js";
import { readConfig } from "./config.js";
import { createLogger, describeError } from "./domain/log.js";
import { Database } from "./storage/database.js";

/** How long open requests have to finish after a stop signal. Closing the database then takes 5 s at most. */
const STOP_TIMEOUT_MS = 10_000;

/** The part of `process` that the server uses. */
export interface Host {
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: { write(text: string): unknown };
  readonly stderr: { write(text: string): unknown };
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

/** Runs the service until SIGINT or SIGTERM and returns its exit code: 0 only after a clean stop. */
export async function runServer(host: Host): Promise<number> {
  const settings = readConfig(host.env);
  if ("problems" in settings) {
    host.stderr.write(`${settings.problems.join("\n")}\nFor local use, copy .env.example to .env.\n`);
    return 1;
  }
  const { config } = settings;
  const log = createLogger((line) => host.stdout.write(`${line}\n`));

  // Before the start, so that no signal is lost. The listeners stay, or a second signal would kill a server that stops.
  const stopSignal = new Promise<void>((resolve) => {
    host.on("SIGINT", resolve);
    host.on("SIGTERM", resolve);
  });

  let database: Database | undefined;
  try {
    database = new Database(config.DATABASE_URL);
    const verifyCaller = createCallerVerifier(config.CALLER_ISSUER, config.CALLER_JWKS_URL);
    const server = await startHttpServer(createApp({ database, log, verifyCaller }), config.PORT);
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
    await database?.close();
  }
}
