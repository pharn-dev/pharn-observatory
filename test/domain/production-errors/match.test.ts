import { describe, expect, it } from "vitest";

import type { ErrorFrame } from "../../../src/domain/production-errors/payload.js";
import {
  MATCH_OUTCOMES,
  type ChangedFile,
  type MatchInput,
  type LandedChange,
  firstMatchableFrame,
  matchFrameToChange,
  needsRematch,
  RETRY_AFTER_MS,
} from "../../../src/domain/production-errors/match.js";

/*
 * The pure matcher:
 * the newest landed change that added the frame's line, as long as no later
 * landed change touched the file. One fixture per outcome, a renamed file, an
 * error whose frames are all outside the repository, and a generated table
 * that checks a match is never claimed past a later change that touched the file.
 */

const sha = (seed: string) => seed.repeat(40).slice(0, 40);

const FRAME: ErrorFrame = {
  inApp: true,
  path: "src/billing/charge.ts",
  line: 42,
  column: 7,
  function: "charge",
};

function file(path: string, addedLines: [number, number][], extra: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path,
    oldPath: null,
    status: "modified",
    addedLines,
    hunks: addedLines.map(([start, end]) => [start, 0, start, end - start + 1]),
    linesTruncated: false,
    ...extra,
  };
}

/**
 * A connected chain, newest first: change i has the head of change i+1 as its base. Each entry
 * is the files of a change; the newest change's head is `sha("a")`.
 */
function chain(...changes: (ChangedFile[] | Partial<LandedChange>)[]): LandedChange[] {
  const heads = changes.map((_, index) => sha(String.fromCharCode(97 + index)));
  return changes.map((entry, index) => {
    const base: LandedChange = {
      id: `change-${index}`,
      headSha: heads[index] as string,
      baseSha: heads[index + 1] ?? sha("z"),
      filesListed: true,
      filesTruncated: false,
      files: [],
    };
    return Array.isArray(entry) ? { ...base, files: entry } : { ...base, ...entry, id: base.id };
  });
}

function input(overrides: Partial<MatchInput> = {}): MatchInput {
  return {
    frames: [FRAME],
    commitSha: sha("a"),
    changes: [],
    historyEnd: "start_of_history",
    ...overrides,
  };
}

describe("matchFrameToChange — one fixture per outcome", () => {
  it("lists every outcome the store accepts", () => {
    expect([...MATCH_OUTCOMES].sort()).toEqual(
      [
        "commit_unknown",
        "file_changed_later",
        "history_gap",
        "list_truncated",
        "matched",
        "no_commit",
        "no_in_app_frame",
        "older_than_history",
      ].sort(),
    );
  });

  it("matches the newest landed change that added the line", () => {
    const changes = chain(
      [file("src/other.ts", [[1, 3]])],
      [file("src/billing/charge.ts", [[40, 45]])],
      [file("src/billing/charge.ts", [[1, 100]])],
    );
    expect(matchFrameToChange(input({ changes }))).toEqual({
      outcome: "matched",
      frame: { path: "src/billing/charge.ts", line: 42 },
      changeId: "change-1",
      headSha: changes[1]?.headSha,
      pathAtChange: "src/billing/charge.ts",
    });
  });

  it("matches the reported commit's own change when it added the line", () => {
    const changes = chain([file("src/billing/charge.ts", [[42, 42]])]);
    expect(matchFrameToChange(input({ changes }))).toMatchObject({
      outcome: "matched",
      changeId: "change-0",
    });
  });

  it("says commit_unknown when no landed change has the reported commit as its head", () => {
    expect(matchFrameToChange(input({ changes: [] }))).toEqual({
      outcome: "commit_unknown",
      frame: { path: "src/billing/charge.ts", line: 42 },
      changeId: null,
    });
    const changes = chain([file("src/billing/charge.ts", [[42, 42]])]);
    expect(matchFrameToChange(input({ changes, commitSha: sha("f") }))).toMatchObject({ outcome: "commit_unknown" });
  });

  it("accepts a short reported commit that is a prefix of the change's head", () => {
    const changes = chain([file("src/billing/charge.ts", [[42, 42]])]);
    expect(matchFrameToChange(input({ changes, commitSha: sha("a").slice(0, 7) }))).toMatchObject({
      outcome: "matched",
    });
  });

  it("says no_commit when the error names no commit", () => {
    const changes = chain([file("src/billing/charge.ts", [[42, 42]])]);
    expect(matchFrameToChange(input({ changes, commitSha: null }))).toEqual({
      outcome: "no_commit",
      frame: { path: "src/billing/charge.ts", line: 42 },
      changeId: null,
    });
  });

  it("says file_changed_later when a newer change touched the file without adding the line", () => {
    const changes = chain([file("src/billing/charge.ts", [[90, 95]])], [file("src/billing/charge.ts", [[40, 45]])]);
    expect(matchFrameToChange(input({ changes }))).toEqual({
      outcome: "file_changed_later",
      frame: { path: "src/billing/charge.ts", line: 42 },
      changeId: "change-0",
    });
  });

  it("treats a deleted or binary row of the file as a touch", () => {
    for (const extra of [{ status: "deleted" as const }, { status: "added" as const }]) {
      const changes = chain([file("src/billing/charge.ts", [], extra)], [file("src/billing/charge.ts", [[1, 100]])]);
      expect(matchFrameToChange(input({ changes }))).toMatchObject({
        outcome: "file_changed_later",
        changeId: "change-0",
      });
    }
  });

  it("says older_than_history when the stored changes end before a match", () => {
    const changes = chain([file("src/other.ts", [[1, 3]])], [file("src/other.ts", [[4, 9]])]);
    expect(matchFrameToChange(input({ changes }))).toEqual({
      outcome: "older_than_history",
      frame: { path: "src/billing/charge.ts", line: 42 },
      changeId: "change-1",
    });
    expect(matchFrameToChange(input({ changes, historyEnd: "capped" }))).toMatchObject({
      outcome: "older_than_history",
    });
  });

  it("says history_gap when two neighboring changes do not connect", () => {
    const changes = chain([file("src/other.ts", [[1, 3]])], [file("src/billing/charge.ts", [[42, 42]])]);
    const broken = [changes[0] as LandedChange, { ...(changes[1] as LandedChange), headSha: sha("9") }];
    expect(matchFrameToChange(input({ changes: broken }))).toEqual({
      outcome: "history_gap",
      frame: { path: "src/billing/charge.ts", line: 42 },
      changeId: "change-0",
    });
  });

  it("says history_gap when the change before the oldest stored one is missing but older changes exist", () => {
    const changes = chain([file("src/other.ts", [[1, 3]])]);
    expect(matchFrameToChange(input({ changes, historyEnd: "gap" }))).toMatchObject({
      outcome: "history_gap",
      changeId: "change-0",
    });
  });

  it("says history_gap for a change without a list of files", () => {
    const changes = chain([file("src/other.ts", [[1, 3]])], { filesListed: false }, [
      file("src/billing/charge.ts", [[42, 42]]),
    ]);
    expect(matchFrameToChange(input({ changes }))).toMatchObject({
      outcome: "history_gap",
      changeId: "change-1",
    });
  });

  it("says list_truncated when a cut list does not show the file", () => {
    const changes = chain({ filesTruncated: true, files: [file("src/x.ts", [[1, 1]])] }, [
      file("src/billing/charge.ts", [[42, 42]]),
    ]);
    expect(matchFrameToChange(input({ changes }))).toMatchObject({
      outcome: "list_truncated",
      changeId: "change-0",
    });
  });

  it("says list_truncated when the file's ranges were cut and the line is not in the kept ones", () => {
    const changes = chain(
      [file("src/billing/charge.ts", [[1, 3]], { linesTruncated: true })],
      [file("src/billing/charge.ts", [[42, 42]])],
    );
    expect(matchFrameToChange(input({ changes }))).toMatchObject({
      outcome: "list_truncated",
      changeId: "change-0",
    });
  });

  it("still matches a line in the kept ranges of a cut list", () => {
    const changes = chain({
      filesTruncated: true,
      files: [file("src/billing/charge.ts", [[42, 42]], { linesTruncated: true })],
    });
    expect(matchFrameToChange(input({ changes }))).toMatchObject({
      outcome: "matched",
      changeId: "change-0",
    });
  });

  it("follows a pure rename backwards to the old path", () => {
    const changes = chain(
      [file("src/other.ts", [[1, 3]])],
      [
        file("src/billing/charge.ts", [], {
          status: "renamed",
          oldPath: "src/charge.ts",
          hunks: [],
        }),
      ],
      [file("src/billing/charge.ts", [[42, 42]])], // another file, before the rename
      [file("src/charge.ts", [[40, 44]])],
    );
    expect(matchFrameToChange(input({ changes }))).toEqual({
      outcome: "matched",
      frame: { path: "src/billing/charge.ts", line: 42 },
      changeId: "change-3",
      headSha: changes[3]?.headSha,
      pathAtChange: "src/charge.ts",
    });
  });

  it("matches a rename that added the line itself", () => {
    const changes = chain([
      file("src/billing/charge.ts", [[42, 42]], {
        status: "renamed",
        oldPath: "src/charge.ts",
      }),
    ]);
    expect(matchFrameToChange(input({ changes }))).toMatchObject({
      outcome: "matched",
      pathAtChange: "src/billing/charge.ts",
    });
  });

  it("stops at a rename with edits that did not add the line", () => {
    const changes = chain(
      [
        file("src/billing/charge.ts", [[1, 2]], {
          status: "renamed",
          oldPath: "src/charge.ts",
        }),
      ],
      [file("src/charge.ts", [[42, 42]])],
    );
    expect(matchFrameToChange(input({ changes }))).toMatchObject({
      outcome: "file_changed_later",
      changeId: "change-0",
    });
  });

  it("says no_in_app_frame when every frame is outside the repository", () => {
    const frames: ErrorFrame[] = [
      { inApp: false, function: "processTicksAndRejections" },
      { inApp: false },
      {
        inApp: true,
        path: "node_modules/pg/lib/client.js",
        line: 10,
        column: 1,
      },
      {
        inApp: true,
        path: "apps/web/node_modules/@acme/x/index.js",
        line: 3,
        column: 1,
      },
      {
        inApp: true,
        path: ".next/server/chunks/123.js",
        line: 1,
        column: 900,
        unmapped: true,
      },
    ];
    const changes = chain([file("src/billing/charge.ts", [[42, 42]])]);
    expect(matchFrameToChange(input({ frames, changes }))).toEqual({
      outcome: "no_in_app_frame",
      frame: null,
      changeId: null,
    });
    expect(matchFrameToChange(input({ frames: [], changes }))).toMatchObject({
      outcome: "no_in_app_frame",
    });
  });
});

describe("firstMatchableFrame", () => {
  it("takes the innermost in-app, source-mapped frame outside node_modules", () => {
    expect(
      firstMatchableFrame([
        { inApp: false, function: "x" },
        { inApp: true, path: "node_modules/a/b.js", line: 1, column: 1 },
        { inApp: true, path: "dist/a.js", line: 2, column: 1, unmapped: true },
        { inApp: true, path: "src/a.ts", line: 3, column: 4 },
        { inApp: true, path: "src/b.ts", line: 5, column: 6 },
      ]),
    ).toEqual({ path: "src/a.ts", line: 3 });
  });

  it("keeps a path that only contains node_modules inside a segment name", () => {
    expect(firstMatchableFrame([{ inApp: true, path: "src/node_modules_list.ts", line: 9, column: 1 }])).toEqual({
      path: "src/node_modules_list.ts",
      line: 9,
    });
  });
});

/** A small deterministic PRNG (mulberry32), so the table is the same every run. */
function prng(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("a match is never claimed when a later landed change touched the file", () => {
  it("holds over 2000 generated histories", () => {
    const random = prng(503);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    const paths = ["src/a.ts", "src/b.ts", "src/c.ts"] as const;
    let matched = 0;

    for (let trial = 0; trial < 2000; trial += 1) {
      const length = 1 + Math.floor(random() * 8);
      const entries: ChangedFile[][] = [];
      for (let index = 0; index < length; index += 1) {
        const files: ChangedFile[] = [];
        for (const path of paths) {
          if (random() < 0.35) {
            const start = 1 + Math.floor(random() * 60);
            const renamed = random() < 0.15;
            const pure = renamed && random() < 0.5;
            files.push(
              file(path, pure ? [] : [[start, start + Math.floor(random() * 10)]], {
                status: renamed ? "renamed" : pick(["modified", "added"] as const),
                oldPath: renamed ? pick(paths) : null,
                ...(pure ? { hunks: [] } : {}),
              }),
            );
          }
        }
        entries.push(files);
      }
      const changes = chain(...entries);
      const frame = {
        inApp: true as const,
        path: pick(paths),
        line: 1 + Math.floor(random() * 70),
        column: 1,
      };
      const result = matchFrameToChange(input({ frames: [frame], changes, commitSha: changes[0]?.headSha ?? null }));
      if (result.outcome !== "matched") continue;
      matched += 1;

      // Walk the newer changes the way the method defines "touched": the path in
      // effect at each change, renamed backwards only through a pure rename.
      const matchedIndex = changes.findIndex((change) => change.id === result.changeId);
      let path: string = frame.path;
      for (let index = 0; index < matchedIndex; index += 1) {
        const row = changes[index]?.files.find((entry) => entry.path === path);
        if (row === undefined) continue;
        const pureRename =
          row.status === "renamed" &&
          row.oldPath !== null &&
          row.addedLines.length === 0 &&
          row.hunks.length === 0 &&
          !row.linesTruncated;
        expect(pureRename).toBe(true);
        path = row.oldPath as string;
      }
      const added = changes[matchedIndex]?.files.find((entry) => entry.path === path);
      expect(added?.addedLines.some(([start, end]) => start <= frame.line && frame.line <= end)).toBe(true);
    }

    // The table must exercise the match path, not only the refusals.
    expect(matched).toBeGreaterThan(100);
  });
});

describe("needsRematch", () => {
  const now = new Date("2026-12-06T12:00:00.000Z");
  const stored = { outcome: "matched", commitSha: "a", matchedAt: new Date(0), latestCommitSha: "a" } as const;
  const waited = (ms: number) => new Date(now.getTime() - ms);

  it.each([
    ["has no match yet", { outcome: null, matchedAt: null }, true],
    ["is seen on another commit", { latestCommitSha: "b" }, true],
    ["is seen on a commit for the first time", { commitSha: null }, true],
    ["has a final answer for its commit", {}, false],
    ["waits for a late change, for an hour", { outcome: "commit_unknown", matchedAt: waited(RETRY_AFTER_MS) }, true],
    ["waits for a missing change, for an hour", { outcome: "history_gap", matchedAt: waited(RETRY_AFTER_MS) }, true],
    ["waits for less than an hour", { outcome: "commit_unknown", matchedAt: waited(RETRY_AFTER_MS - 1) }, false],
  ] as const)("decides for an error that %s", (_name, change, expected) => {
    expect(needsRematch({ ...stored, ...change }, now)).toBe(expected);
  });
});
