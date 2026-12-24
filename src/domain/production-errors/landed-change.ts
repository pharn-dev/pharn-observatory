import { z } from "zod";
import { CHANGED_FILE_STATUSES, MATCH_AUTHOR_KINDS } from "./match.js";

/*
 * What pharn-api sends about a repository: docs/decisions/0007-landed-changes.md describes it field by field. Names and
 * positions only. Each object is closed, so a body with a line of code, a title or an author is refused as a whole.
 */

/** Pharn Guard's verdict on the run that decided. */
export const VERDICTS = ["pass", "warn", "fail"] as const;

export type Verdict = (typeof VERDICTS)[number];

/** As CORE-507 issues them. */
export const INCIDENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The largest `integer` of Postgres. */
const MAX_INTEGER = 2_147_483_647;

/** An entry of a Postgres index holds about 2700 bytes, and the path is a part of one. */
const MAX_PATH_BYTES = 1024;

/** A root, also after a drive or a scheme (`C:\`, `file:/`), a NUL, or a segment that is empty, `.` or `..`. */
const NOT_IN_REPOSITORY = /^(?:[^\\/]*:)?[\\/]|\0|(?:^|\/)\.{0,2}(?:\/|$)/;

const line = z.int().min(1).max(MAX_INTEGER);
const count = z.int().min(0).max(MAX_INTEGER);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
/** Postgres cannot store every year that `Date` can. Checked in UTC, because an offset can change the year. */
const time = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .refine((date) => date.getUTCFullYear() >= 1970 && date.getUTCFullYear() <= 9999);
const githubRepoId = z.int().positive();
const incidentIds = z.array(z.string().regex(INCIDENT_ID)).max(10);

const path = z
  .string()
  .refine(
    (value) => Buffer.byteLength(value) <= MAX_PATH_BYTES && value.isWellFormed() && !NOT_IN_REPOSITORY.test(value),
  );

const FILE = z
  .strictObject({
    path,
    oldPath: path.optional(),
    status: z.enum(CHANGED_FILE_STATUSES),
    addedLines: z.array(z.tuple([line, line]).refine(([start, end]) => start <= end)).max(1000),
    hunks: z.array(z.tuple([count, count, count, count])).max(1000),
    linesTruncated: z.boolean().default(false),
    /** The lines that no test ran. Left out when the change came without coverage for the file. */
    uncoveredLines: z.array(line).optional(),
  })
  .transform(({ oldPath = null, uncoveredLines = null, ...file }) => ({ ...file, oldPath, uncoveredLines }));

/** One push to the default branch of a repository. */
export const LANDED_CHANGE = z.strictObject({
  githubRepoId,
  headSha: sha,
  /** The head of the branch before the push. Null when it is not known. */
  baseSha: sha.nullable(),
  landedAt: time,
  /** Null for a direct push. */
  pullRequest: z
    .strictObject({ number: line, mergedAt: time, authorKind: z.enum(MATCH_AUTHOR_KINDS).nullable(), incidentIds })
    .nullable(),
  verdict: z.enum(VERDICTS).nullable(),
  agentHint: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)
    .nullable(),
  /** Null when the run did not list its files. */
  changes: z
    .strictObject({
      files: z
        .array(FILE)
        .max(3000)
        .refine((files) => new Set(files.map((file) => file.path)).size === files.length),
      /** The list was cut, so a file that is not on it may have changed too. */
      truncated: z.boolean(),
    })
    .nullable(),
});

/** An open pull request that names the incidents it fixes. */
export const FIX_PULL_REQUEST = z.strictObject({
  githubRepoId,
  number: line,
  openedAt: time,
  incidentIds: incidentIds.min(1),
});

export type LandedChangeRecord = z.output<typeof LANDED_CHANGE>;
export type RecordedFile = z.output<typeof FILE>;
export type FixPullRequest = z.output<typeof FIX_PULL_REQUEST>;

/**
 * Which field is wrong, for the log: `CHANGES_FILES_PATH`, or `CHANGES_FILES_UNKNOWN_FIELD`. Made of names of the schema
 * alone, so it repeats nothing of the body.
 */
export function fieldCode(error: z.ZodError): string {
  const [issue] = error.issues;
  const names = (issue?.path ?? []).filter((name) => typeof name === "string");
  if (issue?.code === "unrecognized_keys") names.push("unknownField");
  return names.map((name) => name.replace(/[A-Z]/g, "_$&").toUpperCase()).join("_") || "BODY";
}
