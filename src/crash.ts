import { currentRequestId } from "./api/request-log.js";
import { describeError, type Logger } from "./domain/log.js";
import type { Host } from "./server.js";

/**
 * Logs the first error that nothing caught, unhandled rejections included, then exits with 1. Node would print its
 * message, stack and paths. `flush` sends the line to the hosted service first, when there is one. Returns whether such
 * an error came.
 */
export function onCrash(host: Host, log: Logger, flush: () => Promise<void> | undefined): () => boolean {
  let crashed = false;
  const exit = () => host.exit(1);
  host.on("uncaughtException", (error) => {
    // A later error changes nothing, such as a broken stderr or one during the flush.
    if (crashed) return;
    crashed = true;
    try {
      log.error("crashed", { requestId: currentRequestId(), ...describeError(error) });
    } catch {
      // Thrown on, it would make Node print it after all.
    }
    const flushed = flush();
    if (flushed) void flushed.then(exit, exit);
    else exit();
  });
  return () => crashed;
}
