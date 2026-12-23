/**
 * What this service never stores and never logs, whatever the source. AGENTS.md shows the same list, and a test keeps
 * the two equal. A change to it needs an entry in docs/decisions/ first.
 */
export const NEVER_STORED = [
  "error message",
  "raw stack text",
  "variable values",
  "request path",
  "request query",
  "headers",
  "bodies",
  "cookies",
  "user ids",
  "session ids",
  "IP addresses",
  "host names",
  "environment values",
  "absolute paths",
  "source code",
  "source maps",
] as const;
