import { describe, expect, it } from "vitest";

import { aggregateGroups, MAX_COUNT } from "../../../src/domain/production-errors/aggregate.js";
import { COMMIT_1, COMMIT_2, group, NOW, SIGNATURE_A, SIGNATURE_B } from "../../support/errors-payload.js";

describe("aggregateGroups", () => {
  it("merges groups of one signature: counts added, least first seen, greatest last seen", () => {
    const { errors, commits } = aggregateGroups([
      group({ count: 2, firstSeen: NOW - 50, lastSeen: NOW - 40 }),
      group({
        count: 5,
        firstSeen: NOW - 90,
        lastSeen: NOW - 10,
        origin: "rejection",
        code: undefined,
        class: "RangeError",
        frames: [],
      }),
    ]);
    expect(errors).toEqual([
      {
        signature: SIGNATURE_A,
        className: "RangeError",
        errorCode: null,
        origin: "rejection",
        frames: [],
        count: 7,
        firstSeen: NOW - 90,
        lastSeen: NOW - 10,
      },
    ]);
    expect(commits).toEqual([
      {
        signature: SIGNATURE_A,
        commitSha: COMMIT_1,
        count: 7,
        firstSeen: NOW - 90,
        lastSeen: NOW - 10,
      },
    ]);
  });

  it("keeps the descriptive fields of the group seen last, the later one on a tie", () => {
    const { errors } = aggregateGroups([
      group({ lastSeen: NOW - 5, origin: "handled" }),
      group({ lastSeen: NOW - 50, origin: "rejection" }),
      group({ lastSeen: NOW - 5, origin: "uncaught", code: "E_LATER" }),
    ]);
    expect(errors[0]).toMatchObject({
      origin: "uncaught",
      errorCode: "E_LATER",
      count: 9,
    });
  });

  it("keeps one row per (signature, commit) and counts a group without a commit on its signature only", () => {
    const { errors, commits } = aggregateGroups([
      group({ signature: SIGNATURE_B, commit: COMMIT_2, count: 1 }),
      group({ commit: COMMIT_1, count: 1 }),
      group({ commit: COMMIT_2, count: 2 }),
      group({ commit: undefined, count: 4 }),
    ]);
    expect(errors.map((e) => [e.signature, e.count])).toEqual([
      [SIGNATURE_A, 7],
      [SIGNATURE_B, 1],
    ]);
    expect(commits.map((c) => [c.signature, c.commitSha, c.count])).toEqual([
      [SIGNATURE_A, COMMIT_2, 2],
      [SIGNATURE_A, COMMIT_1, 1],
      [SIGNATURE_B, COMMIT_2, 1],
    ]);
  });

  it("caps a merged count at 2^53 - 1", () => {
    const { errors, commits } = aggregateGroups([group({ count: MAX_COUNT }), group({ count: MAX_COUNT })]);
    expect(errors[0]!.count).toBe(MAX_COUNT);
    expect(commits[0]!.count).toBe(MAX_COUNT);
  });

  it("answers nothing for no groups", () => {
    expect(aggregateGroups([])).toEqual({
      errors: [],
      commits: [],
    });
  });
});
