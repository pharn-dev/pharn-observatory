/** Every field a log line may hold besides its time, level and event. None may carry what NEVER_STORED lists. */
const FIELDS = ["requestId", "method", "route", "status", "durationMs", "port", "error", "code"] as const;

export type LogFields = { readonly [name in (typeof FIELDS)[number]]?: string | number | undefined };

export interface Logger {
  info(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

/** Writes each event as one line of JSON. A field that is not in FIELDS is left out, whatever the caller passes. */
export function createLogger(write: (line: string) => void): Logger {
  const log = (level: string, event: string, fields?: LogFields) => {
    const entry = { ...fields, time: new Date().toISOString(), level, event };
    write(JSON.stringify(entry, ["time", "level", "event", ...FIELDS]));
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
 * Drizzle and fetch wrap what went wrong below them, so the innermost cause says the most. When it has no code, the
 * nearest one above it does: jose's code says that the key set timed out, and its cause only that something did.
 */
export function describeError(error: unknown): LogFields {
  if (!(error instanceof Error)) return { error: "unknown" };
  let source: Error & { code?: unknown } = error;
  let code = plainWord(source.code);
  // A limit, because causes can form a ring.
  for (let depth = 0; depth < 5 && source.cause instanceof Error; depth += 1) {
    source = source.cause;
    code = plainWord(source.code) ?? code;
  }
  return { error: plainWord(source.name), code };
}
