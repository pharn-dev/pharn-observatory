import { setTimeout } from "node:timers/promises";
import { describeError, type Logger } from "../domain/log.js";
import { currentRequestId } from "./request-log.js";

/** The matches that a report leaves behind once it has its answer. */
export interface Background {
  /**
   * Runs `match` after those before it, one at a time, so that together they take one database connection. Its signal
   * aborts `timeoutMs` after this call, the wait included, and at a stop.
   */
  run(timeoutMs: number, match: (signal: AbortSignal) => Promise<void>): void;
  /** Resolves when nothing is left to do. */
  idle(): Promise<void>;
  /** Drops what waits, and gives the match under way `timeoutMs` to end. */
  stop(timeoutMs: number): Promise<void>;
}

/** A match that fails is logged, and the next one runs. */
export function createBackground(log: Logger): Background {
  const stopped = new AbortController();
  let last = Promise.resolve();
  return {
    run(timeoutMs, match) {
      const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(timeoutMs)]);
      last = last.then(async () => {
        if (signal.aborted) return;
        await match(signal).catch((error: unknown) => {
          log.error("match failed", { requestId: currentRequestId(), ...describeError(error) });
        });
      });
    },
    idle: () => last,
    async stop(timeoutMs) {
      stopped.abort();
      await Promise.race([last, setTimeout(timeoutMs, undefined, { ref: false })]);
    },
  };
}
