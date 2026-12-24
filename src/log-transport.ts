import type { LogTarget } from "./config.js";
import { describeError, type LogFields, type Logger } from "./domain/log.js";

export interface LogTransport {
  /** Takes a finished line and returns at once. It never throws. */
  write(line: string): void;
  /** Sends what is left, for at most this long. Lines written after that are lost. It never rejects. */
  close(timeoutMs: number): Promise<void>;
}

/** The lines that may wait, besides as many that are being sent. A line is well under 1 KB. */
const MAX_QUEUED = 1000;
const BATCH_DELAY_MS = 1000;
const REQUEST_TIMEOUT_MS = 3000;
const ATTEMPTS = 3;
/** Times the number of the attempt that failed. */
const RETRY_DELAY_MS = 1000;
/** Once the transport closes: from the start of one attempt to the next, as a request that hung has waited already. */
const LAST_RETRY_INTERVAL_MS = 500;
const REPORT_INTERVAL_MS = 60_000;

interface Failure {
  readonly lost: number;
  readonly why: LogFields;
  readonly retry: boolean;
}

/** Axiom answers 200 also when it refused some of the events, and says how many in `failed`. */
function refusedEvents(answer: string): number {
  try {
    const { failed } = JSON.parse(answer) as { failed?: unknown };
    return typeof failed === "number" ? failed : 0;
  } catch {
    return 0;
  }
}

async function post({ url, token }: LogTarget, lines: readonly string[]): Promise<Failure | undefined> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: `[${lines.join(",")}]`,
      // A redirect could take the lines to a host outside the EU.
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const answer = await response.text();
    const { ok, status } = response;
    if (!ok) return { lost: lines.length, why: { status }, retry: status >= 500 || status === 408 || status === 429 };
    const lost = refusedEvents(answer);
    return lost > 0 ? { lost, why: { status }, retry: false } : undefined;
  } catch (error) {
    return { lost: lines.length, why: describeError(error), retry: true };
  }
}

/**
 * Sends lines to a service that takes a JSON array over HTTP, in batches and one request at a time. When the service is
 * down or slow, lines are lost, never requests. `log` gets the count, and must not write to this transport.
 */
export function startLogTransport(target: LogTarget, log: Logger): LogTransport {
  let queued: string[] = [];
  let inFlight: readonly string[] = [];
  let sending: Promise<void> | undefined;
  let closed: Promise<void> | undefined;
  let done = false;
  /** The attempt of the lines in flight. Closing starts the count again, for the lines that join them then. */
  let attempt = 0;
  let endPause = () => {};

  let dropped = 0;
  let why: LogFields = {};
  let nextReport = 0;

  function report(): void {
    if (dropped === 0 || done || (!closed && performance.now() < nextReport)) return;
    nextReport = performance.now() + REPORT_INTERVAL_MS;
    log.error("hosted logs failed", { ...why, dropped });
    dropped = 0;
  }

  function lose(count: number, reason: LogFields): void {
    dropped += count;
    why = reason;
    report();
  }

  /** Ends early when the transport closes, and when its time is up. */
  async function pause(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    endPause = () => {
      resolve(undefined);
    };
    const timer = setTimeout(endPause, ms);
    await promise;
    clearTimeout(timer);
  }

  /** The lines that wait join those in flight. When a batch cannot hold them all, the newest go first. */
  function fillBatch(): void {
    const lines = [...inFlight, ...queued];
    inFlight = lines.slice(-MAX_QUEUED);
    queued = lines.slice(0, -MAX_QUEUED);
  }

  async function deliver(): Promise<void> {
    for (attempt = 1; ; attempt += 1) {
      const next = performance.now() + LAST_RETRY_INTERVAL_MS;
      const failure = await post(target, inFlight);
      if (!failure || done) return;
      if (!failure.retry || attempt === ATTEMPTS) {
        lose(failure.lost, failure.why);
        return;
      }
      await pause(closed ? Math.max(0, next - performance.now()) : RETRY_DELAY_MS * attempt);
      if (done) return;
      // There may be no time for another request, so this one takes the line of a crash along.
      if (closed) fillBatch();
    }
  }

  async function sendAll(): Promise<void> {
    while (queued.length > 0 && !done) {
      if (!closed) await pause(BATCH_DELAY_MS);
      fillBatch();
      await deliver();
      if (done) return;
      inFlight = [];
      // What was lost within the interval of the last report.
      report();
    }
    sending = undefined;
  }

  async function finish(timeoutMs: number): Promise<void> {
    if (sending) {
      // A timer of its own: that of AbortSignal.timeout does not keep the process alive.
      const { promise, resolve } = Promise.withResolvers<undefined>();
      const timer = setTimeout(() => {
        resolve(undefined);
      }, timeoutMs);
      await Promise.race([sending, promise]);
      clearTimeout(timer);
    }
    const left = queued.length + inFlight.length;
    if (left > 0) lose(left, { code: "FLUSH_TIMEOUT" });
    report();
    done = true;
    endPause();
  }

  return {
    write(line) {
      if (done) return;
      if (queued.length === MAX_QUEUED) {
        // The oldest, so that the line of a crash gets through.
        queued.shift();
        lose(1, { code: "QUEUE_FULL" });
      }
      queued.push(line.replace('{"time":', `{"${target.timeField}":`));
      sending ??= sendAll();
    },
    close(timeoutMs) {
      closed ??= Promise.resolve().then(() => finish(timeoutMs));
      attempt = 0;
      endPause();
      return closed;
    },
  };
}
