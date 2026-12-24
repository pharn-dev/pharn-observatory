import { createHash } from "node:crypto";

type Range = [start: number, end: number];

export interface FileBody {
  path: string;
  oldPath?: string;
  status?: string;
  addedLines?: Range[];
  hunks?: [number, number, number, number][];
  linesTruncated?: boolean;
  uncoveredLines?: number[];
}

/** One file of a body. Without `hunks`, those of a change that only adds the lines. */
export const file = ({ addedLines = [], ...rest }: FileBody) => ({
  status: "modified",
  addedLines,
  hunks: addedLines.map(([start, end]) => [start, 0, start, end - start + 1]),
  ...rest,
});

let seed = 0;
/** A commit that no other call returns. */
export function sha(): string {
  seed += 1;
  return createHash("sha1")
    .update(`landed-${String(seed)}`)
    .digest("hex");
}

const T0 = Date.parse("2026-11-01T00:00:00.000Z");
export const at = (hours: number) => new Date(T0 + hours * 60 * 60 * 1000);

/** A body of `POST /v1/landed-changes`: a direct push that lists no files, except for what `overrides` says. */
export function landed(headSha: string, baseSha: string | null, overrides: Record<string, unknown> = {}) {
  return {
    githubRepoId: 777,
    headSha,
    baseSha,
    landedAt: at(1).toISOString(),
    pullRequest: null,
    verdict: null,
    agentHint: null,
    changes: { files: [] as ReturnType<typeof file>[], truncated: false },
    ...overrides,
  };
}

export const listing = (...files: FileBody[]) => ({ changes: { files: files.map(file), truncated: false } });
export const landedAt = (hours: number) => ({ landedAt: at(hours).toISOString() });
