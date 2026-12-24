import { describe, expect, it } from "vitest";
import { fieldCode, FIX_PULL_REQUEST, LANDED_CHANGE } from "../../../src/domain/production-errors/landed-change.js";
import { at, landed, listing, sha } from "../../support/landed-change.js";

const pullRequest = { number: 7, mergedAt: at(1).toISOString(), authorKind: "human", incidentIds: ["inc_1"] };
const change = (overrides = {}) => landed(sha(), sha(), overrides);
const withPullRequest = (overrides: object) => change({ pullRequest: { ...pullRequest, ...overrides } });
const plain = { path: "a.ts", status: "modified", addedLines: [], hunks: [] };
const withFile = (overrides: object) => change({ changes: { files: [{ ...plain, ...overrides }], truncated: false } });

/** The code of what is wrong, or undefined for a body that is fine. */
function check(body: unknown): string | undefined {
  const { error } = LANDED_CHANGE.safeParse(body);
  return error && fieldCode(error);
}

describe("a landed change", () => {
  it("may leave out what is not known", () => {
    expect(LANDED_CHANGE.parse({ ...change({ changes: null }), baseSha: null })).toMatchObject({
      landedAt: at(1),
      pullRequest: null,
      changes: null,
    });
    expect(LANDED_CHANGE.parse(withFile({})).changes?.files).toEqual([
      { ...plain, oldPath: null, linesTruncated: false, uncoveredLines: null },
    ]);
  });

  it.each<[string, unknown]>([
    ["BODY", []],
    ["UNKNOWN_FIELD", { ...change(), coverage: "TN:" }],
    ["PULL_REQUEST_UNKNOWN_FIELD", withPullRequest({ title: "Fix it" })],
    ["CHANGES_UNKNOWN_FIELD", change({ changes: { files: [], truncated: false, patch: "" } })],
    ["CHANGES_FILES_UNKNOWN_FIELD", withFile({ content: "const a = 1" })],
    ["GITHUB_REPO_ID", change({ githubRepoId: 0 })],
    ["HEAD_SHA", change({ headSha: "abc1234" })],
    ["HEAD_SHA", change({ headSha: "A".repeat(40) })],
    ["BASE_SHA", change({ baseSha: undefined })],
    ["LANDED_AT", change({ landedAt: "yesterday" })],
    ["LANDED_AT", change({ landedAt: "0000-01-01T00:00:00Z" })],
    ["LANDED_AT", change({ landedAt: "0000-01-01T00:00:00+01:00" })],
    ["LANDED_AT", change({ landedAt: "1970-01-01T00:00:00+01:00" })],
    ["LANDED_AT", change({ landedAt: "9999-12-31T23:59:59-23:59" })],
    ["PULL_REQUEST_NUMBER", withPullRequest({ number: 0 })],
    ["PULL_REQUEST_MERGED_AT", withPullRequest({ mergedAt: "9999-12-31T23:59:59-23:59" })],
    ["PULL_REQUEST_AUTHOR_KIND", withPullRequest({ authorKind: "someone" })],
    ["PULL_REQUEST_INCIDENT_IDS", withPullRequest({ incidentIds: ["a b"] })],
    ["PULL_REQUEST_INCIDENT_IDS", withPullRequest({ incidentIds: Array(11).fill("a") })],
    ["VERDICT", change({ verdict: "maybe" })],
    ["AGENT_HINT", change({ agentHint: "opened by someone" })],
    ["AGENT_HINT", change({ agentHint: "" })],
    ["AGENT_HINT", change({ agentHint: "a".repeat(65) })],
    ["CHANGES_FILES", change(listing({ path: "a.ts" }, { path: "a.ts" }))],
    ["CHANGES_FILES", change({ changes: { files: Array(3001).fill(plain), truncated: false } })],
    ["CHANGES_TRUNCATED", change({ changes: { files: [] } })],
    ["CHANGES_FILES_STATUS", withFile({ status: "copied" })],
    ["CHANGES_FILES_OLD_PATH", withFile({ oldPath: "/home/someone/a.ts" })],
    ["CHANGES_FILES_ADDED_LINES", withFile({ addedLines: [[5, 4]] })],
    ["CHANGES_FILES_ADDED_LINES", withFile({ addedLines: [[0, 4]] })],
    ["CHANGES_FILES_ADDED_LINES", withFile({ addedLines: Array(1001).fill([1, 1]) })],
    ["CHANGES_FILES_HUNKS", withFile({ hunks: [[1, 2, 3]] })],
    ["CHANGES_FILES_UNCOVERED_LINES", withFile({ uncoveredLines: [2 ** 31] })],
  ])("is refused with %s: %#", (code, body) => {
    expect(check(body)).toBe(code);
  });

  it.each([
    ["1970-01-01T01:00:00+01:00", "1970-01-01T00:00:00.000Z"],
    ["9999-12-31T23:59:59.999Z", "9999-12-31T23:59:59.999Z"],
  ])("may have landed at %s", (landedAt, inUtc) => {
    expect(LANDED_CHANGE.parse(change({ landedAt })).landedAt).toEqual(new Date(inUtc));
  });

  it.each(["claude-code", "_agent", ".agent", "-agent", "7", "a".repeat(64)])("may name the agent %s", (agentHint) => {
    expect(check(change({ agentHint }))).toBeUndefined();
  });

  it.each([
    "a.ts",
    "src/a b/[id]/(x)/ł.ts",
    "..a/b..",
    ".github/ci.yml",
    "a\\b.ts",
    "a:b.ts",
    "a:b/c.ts",
    "é".repeat(512),
  ])("may name the file %s", (path) => {
    expect(check(withFile({ path }))).toBeUndefined();
  });

  it.each([
    "",
    "/home/someone/a.ts",
    "C:\\Users\\someone\\a.ts",
    "C:/Users/someone/a.ts",
    "\\\\host\\share\\a.ts",
    "file:///Users/someone/a.ts",
    "file:/Users/someone/a.ts",
    "file:\\Users\\someone\\a.ts",
    "file:C:/Users/someone/a.ts",
    "https://host.example/a.ts",
    "src//a.ts",
    "src/",
    "./a.ts",
    "src/../../a.ts",
    "..",
    "a\0.ts",
    "\ud800.ts",
    "é".repeat(513),
  ])("may not name a file outside the repository, nor one that cannot be stored: %j", (path) => {
    expect(check(withFile({ path }))).toBe("CHANGES_FILES_PATH");
  });
});

it("an open fix pull request names 1 to 10 incidents, and nothing else about itself", () => {
  const event = { githubRepoId: 777, number: 7, openedAt: at(1).toISOString(), incidentIds: ["inc_1"] };
  expect(FIX_PULL_REQUEST.parse(event)).toEqual({ ...event, openedAt: at(1) });
  for (const wrong of [{ incidentIds: [] }, { incidentIds: Array(11).fill("a") }, { title: "Fix it" }]) {
    expect(FIX_PULL_REQUEST.safeParse({ ...event, ...wrong }).success).toBe(false);
  }
});
