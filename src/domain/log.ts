import { redact, type LogEvent, type LogFields } from "./redact.js";

export type { LogFields };

export interface Logger {
  info(event: LogEvent, fields?: LogFields): void;
  error(event: LogEvent, fields?: LogFields): void;
}

/** Writes each event as one line of JSON, redacted first: `write` never gets more than `redact` lets through. */
export function createLogger(write: (line: string) => void): Logger {
  const log = (level: string, event: LogEvent, fields?: LogFields) => {
    write(JSON.stringify({ time: new Date().toISOString(), level, ...redact(event, fields) }));
  };
  return {
    info: (event, fields) => {
      log("info", event, fields);
    },
    error: (event, fields) => {
      log("error", event, fields);
    },
  };
}

const plainWord = (value: unknown) => (typeof value === "string" && /^\w{1,64}$/.test(value) ? value : undefined);

/**
 * What a log line may say about an error: its name and code. Never the message or the stack, which can hold content.
 * Drizzle and fetch wrap what went wrong below them, so the innermost cause says the most.
 */
export function describeError(error: unknown): LogFields {
  if (!(error instanceof Error)) return { error: "unknown" };
  let source: Error & { code?: unknown } = error;
  // A limit, because causes can form a ring.
  for (let depth = 0; depth < 5 && source.cause instanceof Error; depth += 1) source = source.cause;
  return { error: plainWord(source.name), code: plainWord(source.code) };
}
