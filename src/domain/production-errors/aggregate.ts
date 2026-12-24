import type { ErrorFrame, ErrorGroup, ErrorOrigin } from "./payload.js";

/** The largest count stored: 2^53 - 1, so that JavaScript reads it back exactly. */
export const MAX_COUNT = Number.MAX_SAFE_INTEGER;

interface Seen {
  readonly count: number;
  readonly firstSeen: number;
  readonly lastSeen: number;
}

/** What a body says about one signature. */
export interface AggregatedError extends Seen {
  readonly signature: string;
  readonly className: string;
  readonly errorCode: string | null;
  readonly origin: ErrorOrigin;
  readonly frames: readonly ErrorFrame[];
}

/** What a body says about one signature on one commit. */
export interface AggregatedCommit extends Seen {
  readonly signature: string;
  readonly commitSha: string;
}

/** Both lists are sorted by their key, so that two bodies at once lock the same rows in the same order. */
export interface AggregatedGroups {
  readonly errors: readonly AggregatedError[];
  readonly commits: readonly AggregatedCommit[];
}

const merge = (a: Seen | undefined, b: Seen): Seen => ({
  count: Math.min((a?.count ?? 0) + b.count, MAX_COUNT),
  firstSeen: Math.min(a?.firstSeen ?? b.firstSeen, b.firstSeen),
  lastSeen: Math.max(a?.lastSeen ?? b.lastSeen, b.lastSeen),
});

const sortedByKey = <T>(entries: ReadonlyMap<string, T>): T[] =>
  [...entries].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, value]) => value);

/**
 * Merges the groups into one entry for each signature, and one for each signature and commit. A body can hold a
 * signature more than once, and one upsert cannot touch a row twice. The class, code, origin and frames are those of the
 * group seen last, or of the later one in the body when two were seen at the same time. A group without a commit counts
 * on its signature only.
 */
export function aggregateGroups(groups: readonly ErrorGroup[]): AggregatedGroups {
  const errors = new Map<string, AggregatedError>();
  const commits = new Map<string, AggregatedCommit>();

  for (const group of groups) {
    const { signature, commit } = group;
    const current = errors.get(signature);
    const described =
      current !== undefined && current.lastSeen > group.lastSeen
        ? current
        : {
            signature,
            className: group.class,
            errorCode: group.code ?? null,
            origin: group.origin,
            frames: group.frames,
          };
    errors.set(signature, { ...described, ...merge(current, group) });

    if (commit === undefined) continue;
    const key = `${signature} ${commit}`;
    commits.set(key, { signature, commitSha: commit, ...merge(commits.get(key), group) });
  }

  return { errors: sortedByKey(errors), commits: sortedByKey(commits) };
}
