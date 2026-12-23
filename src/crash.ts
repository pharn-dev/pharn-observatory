import { currentRequestId } from "./api/request-log.js";
import { describeError, type Logger } from "./domain/log.js";
import type { LogEvent } from "./domain/redact.js";
import type { Host } from "./server.js";

/**
 * Logs the first error that nothing caught, then flushes the log. `exitCode` resolves with 1 after that. Without these
 * listeners Node would print the error's message and stack to stderr.
 */
export function onCrash(host: Host, log: Logger, flush: () => Promise<void>) {
  let seen = false;
  const { promise: exitCode, resolve } = Promise.withResolvers<number>();
  const exit = () => {
    resolve(1);
  };

  const crash = (event: LogEvent, error: unknown) => {
    // A later error, such as one during the flush, changes nothing.
    if (seen) return;
    seen = true;
    try {
      log.error(event, { requestId: currentRequestId(), ...describeError(error) });
    } catch {
      // An error thrown here would reach stderr after all.
    }
    void flush().then(exit, exit);
  };
  host.on("uncaughtException", (error) => {
    crash("uncaught exception", error);
  });
  host.on("unhandledRejection", (reason) => {
    crash("unhandled rejection", reason);
  });
  return { exitCode, seen: () => seen };
}
