// Sends one log line to the hosted log service, the way the server does, and prints it. Fails when the service did not
// take it, or when no token is set. Run it with `pnpm log:check`.
import { randomUUID } from "node:crypto";
import process from "node:process";
import { logTarget, readConfig } from "../dist/config.js";
import { createLogger } from "../dist/domain/log.js";
import { startLogTransport } from "../dist/log-transport.js";

const settings = readConfig(process.env);
const target = settings.config && logTarget(settings.config);
if (target) {
  const print = (line) => process.stdout.write(`${line}\n`);
  // The transport logs only when a line was lost.
  const failures = createLogger((line) => {
    process.exitCode = 1;
    print(line);
  });
  const hosted = startLogTransport(target, failures);
  createLogger((line) => {
    print(line);
    hosted.write(line);
  }).info("log check", { requestId: randomUUID() });
  await hosted.close(15_000);
} else {
  process.stderr.write(`${settings.problems?.join("\n") ?? "LOG_TOKEN is not set."}\n`);
  process.exitCode = 1;
}
