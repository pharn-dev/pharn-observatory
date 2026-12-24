import type { ErrorFrame } from "./payload.js";

/*
 * From a production error's frame, a file and a line, and the commit it ran on, to the landed change that added the
 * line, or the reason why it cannot be told. The answer is the newest landed change that added the line, as long as no
 * later one touched the file.
 *
 * 1. The frame is the first one that can be matched (`firstMatchableFrame`).
 * 2. The walk starts at the landed change whose head is the reported commit. Without one: `commit_unknown`.
 * 3. From the newest back, a change that added the line is the match. One that touched the file in another way ends the
 *    walk (`file_changed_later`), except a pure rename, which only takes the path back to its old name.
 * 4. Each change must follow from the next older one: its base is that one's head. Otherwise the answer is
 *    `history_gap`, as it is for a change that lists no files. A list that was cut and does not show the file cannot
 *    prove that the file is untouched (`list_truncated`). A walk that runs out of changes is `older_than_history`.
 */

export const MATCH_OUTCOMES = [
  "matched",
  "no_in_app_frame",
  "no_commit",
  "commit_unknown",
  "file_changed_later",
  "older_than_history",
  "history_gap",
  "list_truncated",
] as const;

export type MatchOutcome = (typeof MATCH_OUTCOMES)[number];

/** Who opened the pull request that added the line. */
export const MATCH_AUTHOR_KINDS = ["agent", "human"] as const;

export type MatchAuthorKind = (typeof MATCH_AUTHOR_KINDS)[number];

export const CHANGED_FILE_STATUSES = ["added", "modified", "renamed", "deleted", "other"] as const;

export type ChangedFileStatus = (typeof CHANGED_FILE_STATUSES)[number];

/** Inclusive, counted from 1. */
export type LineRange = readonly [start: number, end: number];

export type Hunk = readonly [oldStart: number, oldLines: number, newStart: number, newLines: number];

/** One file of a landed change. */
export interface ChangedFile {
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: ChangedFileStatus;
  /** Numbered as in the change's own commit. */
  readonly addedLines: readonly LineRange[];
  readonly hunks: readonly Hunk[];
  readonly linesTruncated: boolean;
}

/** One change on the default branch. */
export interface LandedChange {
  readonly id: string;
  readonly headSha: string;
  readonly baseSha: string | null;
  /** Whether the change came with a list of its files, and whether that list was cut. */
  readonly filesListed: boolean;
  readonly filesTruncated: boolean;
  /** Those with the frame's path or one of its older names are enough. The others are ignored. */
  readonly files: readonly ChangedFile[];
}

/**
 * Why the list of changes ends. `capped`: the reader stopped at its limit. `start_of_history`: no older change is
 * stored. `gap`: older ones are, but not the one that the oldest here follows from.
 */
export type HistoryEnd = "capped" | "start_of_history" | "gap";

export interface MatchInput {
  /** Innermost first. */
  readonly frames: readonly ErrorFrame[];
  /** The commit the process ran, 7 to 40 characters of lower-case hex. */
  readonly commitSha: string | null;
  /** Newest first, from the one whose head is `commitSha`. Empty when there is none. */
  readonly changes: readonly LandedChange[];
  readonly historyEnd: HistoryEnd;
}

export interface MatchedFrame {
  readonly path: string;
  readonly line: number;
}

export type MatchResult =
  | {
      readonly outcome: "matched";
      readonly frame: MatchedFrame;
      /** The change that added the line, and its head: the commit that brought the line to the default branch. */
      readonly changeId: string;
      readonly headSha: string;
      /** The path of the file in that change: an older name when it was renamed since. */
      readonly pathAtChange: string;
    }
  | { readonly outcome: "no_in_app_frame"; readonly frame: null; readonly changeId: null }
  | { readonly outcome: "no_commit" | "commit_unknown"; readonly frame: MatchedFrame; readonly changeId: null }
  | {
      readonly outcome: "file_changed_later" | "older_than_history" | "history_gap" | "list_truncated";
      readonly frame: MatchedFrame;
      /** The change that decided: the one that touched the file, whose list was cut, or the oldest that was reached. */
      readonly changeId: string;
    };

/**
 * The innermost frame of the repository's own code. An unmapped frame has the position of the built file, which says
 * nothing about the source.
 */
export function firstMatchableFrame(frames: readonly ErrorFrame[]): MatchedFrame | null {
  for (const frame of frames) {
    if (!frame.inApp || frame.unmapped === true || frame.path.split("/").includes("node_modules")) continue;
    return { path: frame.path, line: frame.line };
  }
  return null;
}

/** A rename that changed no line: the numbers are those of the old path. */
function renamedFrom(file: ChangedFile): string | null {
  const pure = file.addedLines.length === 0 && file.hunks.length === 0 && !file.linesTruncated;
  return file.status === "renamed" && pure ? file.oldPath : null;
}

export function matchFrameToChange({ frames, commitSha, changes, historyEnd }: MatchInput): MatchResult {
  const frame = firstMatchableFrame(frames);
  if (frame === null) return { outcome: "no_in_app_frame", frame, changeId: null };
  if (commitSha === null) return { outcome: "no_commit", frame, changeId: null };

  let { path } = frame;
  let newer: LandedChange | undefined;
  for (const change of changes) {
    if (newer === undefined) {
      // A short commit is a prefix of the head.
      if (!change.headSha.toLowerCase().startsWith(commitSha.toLowerCase())) break;
    } else if (newer.baseSha !== change.headSha) {
      return { outcome: "history_gap", frame, changeId: newer.id };
    }
    newer = change;
    const changeId = change.id;
    if (!change.filesListed) return { outcome: "history_gap", frame, changeId };

    const touched = change.files.find((file) => file.path === path);
    if (touched === undefined) {
      if (change.filesTruncated) return { outcome: "list_truncated", frame, changeId };
      continue;
    }
    if (touched.addedLines.some(([start, end]) => start <= frame.line && frame.line <= end)) {
      return { outcome: "matched", frame, changeId, headSha: change.headSha, pathAtChange: path };
    }
    const oldPath = renamedFrom(touched);
    if (oldPath === null) {
      return { outcome: touched.linesTruncated ? "list_truncated" : "file_changed_later", frame, changeId };
    }
    path = oldPath;
  }

  if (newer === undefined) return { outcome: "commit_unknown", frame, changeId: null };
  return { outcome: historyEnd === "gap" ? "history_gap" : "older_than_history", frame, changeId: newer.id };
}

/** How long an answer that a late change can still correct stands before it is computed again. */
export const RETRY_AFTER_MS = 60 * 60 * 1000;

const RETRIED: readonly (MatchOutcome | null)[] = ["commit_unknown", "history_gap"];

/** The match that is stored for an error, beside the commit it was seen on last. */
export interface StoredMatch {
  readonly outcome: MatchOutcome | null;
  readonly commitSha: string | null;
  readonly matchedAt: Date | null;
  readonly latestCommitSha: string | null;
}

/**
 * Whether an error that was seen again needs a new match: it has none, it now runs on another commit, or a change that
 * arrived late can have corrected the answer. Every other answer is final for its commit.
 */
export function needsRematch(stored: StoredMatch, now: Date): boolean {
  if (stored.outcome === null || stored.matchedAt === null) return true;
  if (stored.latestCommitSha !== stored.commitSha) return true;
  return RETRIED.includes(stored.outcome) && now.getTime() - stored.matchedAt.getTime() >= RETRY_AFTER_MS;
}
