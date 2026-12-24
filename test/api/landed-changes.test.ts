import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startIssuer, type Issuer } from "../../dev/issuer.js";
import { toOrganizationId } from "../../src/domain/organization-id.js";
import type { ErrorFrame } from "../../src/domain/production-errors/payload.js";
import { runSeedCommand } from "../../src/storage/seed-command.js";
import { MAX_HISTORY, matchError } from "../../src/storage/matches.js";
import { productionErrorCommits } from "../../src/storage/schema/production-errors.js";
import { NEVER_STORED } from "../../src/domain/never-stored.js";
import { waitForBlocked } from "../storage/support/locks.js";
import { copyKey } from "../storage/support/rows.js";
import { NO_DATABASE, SETUP_TIMEOUT } from "../storage/support/test-database.js";
import { group, payload } from "../support/errors-payload.js";
import { at, landed, landedAt, listing, sha, type FileBody } from "../support/landed-change.js";
import { UNREACHABLE_URL } from "../support/silent-postgres.js";
import { createTestApi, testApi, type TestApi } from "./support/test-api.js";

const PATH = "/v1/landed-changes";
const FIX_PATH = "/v1/fix-pull-requests";

let issuer: Issuer;
beforeAll(async () => {
  issuer = await startIssuer();
});
afterAll(() => issuer.close());

const post = async (api: TestApi, body: unknown, { organization = "org_a", path = PATH } = {}) =>
  api.request(path, {
    method: "POST",
    headers: { Authorization: `Bearer ${await issuer.signInternal({ org_id: organization })}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const answer = async (response: Response) => [response.status, await response.json()];
const lastLine = (api: TestApi) => JSON.parse(api.lines.at(-1) ?? "") as Record<string, unknown>;

describe("a body that is not a landed change", () => {
  let api: TestApi;
  beforeAll(() => {
    api = testApi(UNREACHABLE_URL, issuer);
  });
  afterAll(() => api.close());

  const pullRequest = { number: 7, mergedAt: at(1).toISOString(), authorKind: "human", incidentIds: ["inc_1"] };
  const change = (overrides = {}) => landed(sha(), sha(), overrides);
  const withFile = (overrides: object) =>
    change({
      changes: {
        files: [{ path: "a.ts", status: "modified", addedLines: [], hunks: [], ...overrides }],
        truncated: false,
      },
    });

  it.each<[string, string, unknown]>([
    ["is not JSON", "NOT_JSON", "{"],
    ["is empty", "NOT_JSON", ""],
    ["has a field outside the schema", "UNKNOWN_FIELD", { ...change(), diff: "+ const secret = 1" }],
    ["names an organization", "UNKNOWN_FIELD", { ...change(), organizationId: "org_b" }],
    ["landed in a year that Postgres cannot store", "LANDED_AT", { ...change(), landedAt: "0000-01-01T00:00:00Z" }],
    ["has text in place of lines", "CHANGES_FILES_ADDED_LINES", withFile({ addedLines: ["const secret = 1"] })],
  ])("gets 400 when it %s, and the log says which field", async (_name, code, body) => {
    expect(await answer(await post(api, body))).toEqual([400, { error: "bad_request" }]);
    expect(lastLine(api)).toMatchObject({ level: "info", route: PATH, status: 400, code });
    expect(api.lines.join()).not.toContain("secret");
  });

  it.each([...NEVER_STORED])("gets 400 when it brings along: %s", async (name) => {
    const field = name.replaceAll(" ", "_");
    expect((await post(api, { ...change(), [field]: "secret" })).status).toBe(400);
    expect((await post(api, withFile({ [field]: "secret" }))).status).toBe(400);
  });

  it("gets 400 as a fix pull request that names no incident", async () => {
    const event = { githubRepoId: 777, number: 7, openedAt: at(1).toISOString(), incidentIds: [] };
    expect(await answer(await post(api, event, { path: FIX_PATH }))).toEqual([400, { error: "bad_request" }]);
    expect(lastLine(api)).toMatchObject({ route: FIX_PATH, code: "INCIDENT_IDS" });
  });

  it("gets 400 as a fix pull request that was opened in a year that Postgres cannot store", async () => {
    const event = { githubRepoId: 777, number: 7, openedAt: "9999-12-31T23:59:59-23:59", incidentIds: ["inc_1"] };
    expect(await answer(await post(api, event, { path: FIX_PATH }))).toEqual([400, { error: "bad_request" }]);
    expect(lastLine(api)).toMatchObject({ route: FIX_PATH, code: "OPENED_AT" });
  });

  it.each([
    [PATH, 5 * 1024 * 1024],
    [FIX_PATH, 4096],
  ])("gets 413 at %s over %d bytes", async (path, bytes) => {
    expect(await answer(await post(api, " ".repeat(bytes + 1), { path }))).toEqual([413, { error: "too_large" }]);
    expect(lastLine(api)).toMatchObject({ code: "TOO_LARGE" });
  });

  it("gets 503 when it is fine and the database is not there, so that pharn-api sends it again", async () => {
    expect(await answer(await post(api, change({ pullRequest })))).toEqual([503, { error: "unavailable" }]);
    expect(lastLine(api)).toMatchObject({ level: "error", code: "ECONNREFUSED" });
    const event = { githubRepoId: 777, number: 7, openedAt: at(1).toISOString(), incidentIds: ["inc_1"] };
    expect((await post(api, event, { path: FIX_PATH })).status).toBe(503);
  });

  it.each([PATH, FIX_PATH])("is not even read with a caller token: %s", async (path) => {
    const headers = { Authorization: `Bearer ${await issuer.sign({ permissions: ["ingest:manage"] })}` };
    expect((await api.request(path, { method: "POST", headers, body: "{}" })).status).toBe(401);
    expect(lastLine(api)).toMatchObject({ code: "typ" });
  });
});

describe.skipIf(NO_DATABASE)("landed changes", () => {
  let api: Awaited<ReturnType<typeof createTestApi>>;
  beforeAll(async () => {
    api = await createTestApi(issuer);
  }, SETUP_TIMEOUT);
  afterAll(() => api?.close());
  beforeEach(async () => {
    await api.testDatabase.client`truncate organizations cascade`;
  });

  /** Sends a change, and returns what the service did with it. */
  async function send(body: unknown, organization = "org_a"): Promise<string> {
    const response = await post(api, body, { organization });
    expect(response.status).toBe(200);
    return ((await response.json()) as { result: string }).result;
  }

  /** Sends a chain of changes, oldest first, and returns their heads. */
  async function sendChain(length: number, filesAt: (index: number) => FileBody[] = () => []): Promise<string[]> {
    const heads = Array.from({ length }, sha);
    for (const [index, head] of heads.entries()) {
      await send(landed(head, heads[index - 1] ?? null, { ...listing(...filesAt(index)), ...landedAt(index) }));
    }
    return heads;
  }

  const FRAME: ErrorFrame = { inApp: true, path: "src/charge.ts", line: 42, column: 3 };
  const ADDS_THE_LINE: FileBody = { path: "src/charge.ts", addedLines: [[42, 42]] };

  interface Seen {
    /** The commits it was seen on, each an hour after the one before. */
    readonly commits: readonly string[];
    readonly frames?: readonly ErrorFrame[];
    readonly organization?: string;
  }

  /** Stores an error without matching it, and returns its id. */
  async function addError({ commits, frames = [FRAME], organization = "org_a" }: Seen): Promise<string> {
    const { client } = api.testDatabase;
    await client`insert into organizations (id) values (${organization}) on conflict do nothing`;
    const [row] = await client<{ id: string }[]>`
      insert into production_errors (organization_id, github_repo_id, environment, signature, class_name, origin, frames,
        runtime_name, runtime_version, count, first_seen_at, last_seen_at)
      values (${organization}, 777, 'production', 'v1:' || encode(sha256(gen_random_uuid()::text::bytea), 'hex'),
        'TypeError', 'uncaught', ${client.json(frames)}, 'node', '24.12.0', 1, ${at(0)}, ${at(commits.length)})
      returning id`;
    const id = row?.id ?? "";
    for (const [index, commit] of commits.entries()) await seeOn(id, commit, index + 1, organization);
    return id;
  }

  const seeOn = (id: string, commit: string, hours: number, organization = "org_a") =>
    api.testDatabase.client`insert into production_error_commits
      values (${organization}, ${id}, ${commit}, 1, ${at(0)}, ${at(hours)})`;

  const match = (ids: string[], organization = "org_a", signal = new AbortController().signal) =>
    api.database.forOrganization(toOrganizationId(organization)).matchErrors(ids, signal);

  interface Statement {
    readonly query: string;
    readonly params: unknown[];
  }

  /** Drizzle on a connection of its own, because it changes how its client reads times. */
  async function withDrizzle(use: (handle: PostgresJsDatabase, statements: Statement[]) => Promise<void>) {
    const client = postgres(api.testDatabase.url, { max: 1 });
    const statements: Statement[] = [];
    try {
      const logger = { logQuery: (query: string, params: unknown[]) => statements.push({ query, params }) };
      await use(drizzle(client, { logger }), statements);
    } finally {
      await client.end();
    }
  }

  /** The match of an error as it is stored, with the head of the change that decided. */
  async function stored(id: string) {
    const [row] = await api.testDatabase.client`
      select e.match_outcome as outcome, e.match_commit_sha as commit, e.match_path as path, e.match_line as line,
        e.match_landed_sha as landed, e.match_pull_request_number as "pullRequest", e.match_author_kind as author,
        e.match_merged_at as "mergedAt", e.match_line_uncovered as uncovered, e.matched_at as "matchedAt",
        c.head_sha as decided
      from production_errors e
      left join landed_changes c on c.organization_id = e.organization_id and c.id = e.match_change_id
      where e.id = ${id}`;
    return row;
  }

  async function matched(seen: Seen) {
    const id = await addError(seen);
    await match([id], seen.organization);
    return stored(id);
  }

  /** pharn-app's production-error-match.db.test.ts, with its landed runs sent through the endpoint. */
  describe("match an error as in pharn-app", () => {
    it("with the pull request, its author kind, when it merged and the coverage", async () => {
      const [h1, h2, h3] = [sha(), sha(), sha()];
      await send(landed(h1, null, landedAt(1)));
      const pullRequest = { number: 77, mergedAt: at(2).toISOString(), authorKind: "agent", incidentIds: [] };
      await send(
        landed(h2, h1, {
          ...landedAt(2),
          ...listing(
            { path: "src/charge.ts", addedLines: [[40, 45]], uncoveredLines: [41, 42] },
            { path: "src/another.ts", uncoveredLines: [42] },
          ),
          pullRequest,
        }),
      );
      await send(landed(h3, h2, { ...landedAt(3), ...listing({ path: "src/other.ts", addedLines: [[1, 9]] }) }));
      expect(await matched({ commits: [h1, h3] })).toEqual({
        outcome: "matched",
        commit: h3,
        path: "src/charge.ts",
        line: 42,
        landed: h2,
        decided: h2,
        pullRequest: 77,
        author: "agent",
        mergedAt: at(2),
        uncovered: true,
        matchedAt: expect.any(Date) as Date,
      });
    });

    it("with a direct push, whose coverage is not known", async () => {
      const head = sha();
      await send(landed(head, null, listing({ path: "src/charge.ts", addedLines: [[1, 50]] })));
      expect(await matched({ commits: [head] })).toMatchObject({
        outcome: "matched",
        landed: head,
        pullRequest: null,
        author: null,
        mergedAt: null,
        uncovered: null,
      });
    });

    it("through a rename, back to the old name of the file", async () => {
      const heads = await sendChain(
        3,
        (index) =>
          [
            [{ path: "src/old-charge.ts", addedLines: [[30, 50]], uncoveredLines: [1] } satisfies FileBody],
            [{ path: "src/charge.ts", oldPath: "src/old-charge.ts", status: "renamed" }],
            [{ path: "src/unrelated.ts", addedLines: [[1, 1]] } satisfies FileBody],
          ][index] ?? [],
      );
      expect(await matched({ commits: [heads[2] ?? ""] })).toMatchObject({
        outcome: "matched",
        decided: heads[0],
        path: "src/charge.ts",
        uncovered: false,
      });
    });

    it("through 10 renames and no more", async () => {
      // The file has 13 names: the first change adds it, and each later one renames it.
      const name = (index: number) => `src/name-${String(index)}.ts`;
      const heads = await sendChain(13, (index) => [
        index === 0
          ? { path: name(0), addedLines: [[42, 42]] }
          : { path: name(index), oldPath: name(index - 1), status: "renamed" },
      ]);
      const outcome = async (index: number) =>
        (await matched({ commits: [heads[index] ?? ""], frames: [{ ...FRAME, path: name(index) }] }))
          ?.outcome as string;
      expect([await outcome(10), await outcome(12)]).toEqual(["matched", "older_than_history"]);
    });

    it("or say why not: file_changed_later, older_than_history, no_in_app_frame and history_gap", async () => {
      const [h0, , h2 = ""] = await sendChain(3, (index) =>
        index === 0 ? [ADDS_THE_LINE] : index === 2 ? [{ path: "src/charge.ts", addedLines: [[90, 91]] }] : [],
      );
      expect(await matched({ commits: [h2] })).toMatchObject({
        outcome: "file_changed_later",
        decided: h2,
        landed: null,
      });
      expect(await matched({ commits: [h2], frames: [{ ...FRAME, path: "src/never.ts" }] })).toMatchObject({
        outcome: "older_than_history",
        decided: h0,
      });
      const outside: ErrorFrame[] = [
        { inApp: false, function: "run" },
        { inApp: true, path: "node_modules/x/y.js", line: 1, column: 1 },
      ];
      expect(await matched({ commits: [h2], frames: outside })).toMatchObject({
        outcome: "no_in_app_frame",
        path: null,
        line: null,
        decided: null,
      });
      // Its base is the head of no stored change, and older ones are stored.
      const orphan = sha();
      await send(landed(orphan, sha(), landedAt(10)));
      expect(await matched({ commits: [orphan] })).toMatchObject({ outcome: "history_gap", decided: orphan });
    });

    it("or say history_gap for a change that lists no files, and list_truncated for a cut list", async () => {
      const [h1, h2, h3, h4] = [sha(), sha(), sha(), sha()];
      await send(landed(h1, null, { ...landedAt(1), ...listing(ADDS_THE_LINE) }));
      await send(landed(h2, h1, { ...landedAt(2), changes: null }));
      const cut = { changes: { ...listing({ path: "src/x.ts", addedLines: [[1, 1]] }).changes, truncated: true } };
      await send(landed(h3, h1, { ...landedAt(3), ...cut }));
      await send(landed(h4, h2, landedAt(4)));
      expect(await matched({ commits: [h4] })).toMatchObject({ outcome: "history_gap", decided: h2 });
      expect(await matched({ commits: [h3] })).toMatchObject({ outcome: "list_truncated", decided: h3 });
    });

    it("by a short commit, and say no_commit without one", async () => {
      const head = sha();
      await send(landed(head, null, listing(ADDS_THE_LINE)));
      const short = head.slice(0, 7);
      expect(await matched({ commits: [short] })).toMatchObject({ outcome: "matched", commit: short, landed: head });
      expect(await matched({ commits: [] })).toMatchObject({ outcome: "no_commit", commit: null });
    });

    it("but not by a short commit that two heads start with", async () => {
      for (const last of ["0", "1"]) await send(landed("abcdef0".padEnd(40, last), null, listing(ADDS_THE_LINE)));
      expect(await matched({ commits: ["abcdef0"] })).toMatchObject({ outcome: "commit_unknown" });
    });

    it("in as many statements for a long history as for a short one", { timeout: 60_000 }, async () => {
      await withDrizzle(async (handle, statements) => {
        const count = async (length: number) => {
          const heads = await sendChain(length, (index) => (index === 0 ? [ADDS_THE_LINE] : []));
          const id = await addError({ commits: [heads.at(-1) ?? ""] });
          statements.length = 0;
          const outcome = await matchError(handle, toOrganizationId("org_a"), id);
          return [outcome, statements.length];
        };
        expect(await count(3)).toEqual(["matched", 6]);
        expect(await count(MAX_HISTORY)).toEqual(["matched", 6]);
        expect(await count(MAX_HISTORY + 1)).toEqual(["older_than_history", 5]);
      });
    });

    it("with the newest change that touched a path, also by its older name, within the organization", async () => {
      const math: FileBody = {
        path: "src/math.js",
        addedLines: [
          [4, 9],
          [20, 20],
        ],
        hunks: [[3, 2, 3, 8]],
      };
      const files: FileBody[][] = [
        [{ path: "src/a.ts", addedLines: [[1, 9]] }],
        [math, { path: "src/b.ts", oldPath: "src/a.ts", status: "renamed" }, { path: "logo.png", status: "added" }],
        [math],
      ];
      const [first = "", older = "", newer = ""] = await sendChain(3, (index) => files[index] ?? []);
      // The other organization has the same repository and commit, and there the commit touched the other file.
      const foreign = { ...landedAt(2), ...listing({ path: "src/b.ts", addedLines: [[5, 5]] }) };
      await send(landed(newer, older, foreign), "org_b");

      const answerFor = (path: string, commit: string, organization = "org_a") =>
        matched({ commits: [commit], frames: [{ ...FRAME, path, line: 5 }], organization });
      expect(await answerFor("src/math.js", newer)).toMatchObject({ outcome: "matched", landed: newer });
      expect(await answerFor("src/math.js", older)).toMatchObject({ outcome: "matched", landed: older });
      expect(await answerFor("src/b.ts", newer)).toMatchObject({ outcome: "matched", landed: first, path: "src/b.ts" });
      expect(await answerFor("src/b.ts", newer, "org_b")).toMatchObject({ outcome: "matched", landed: newer });
      expect(await answerFor("src/math.js", newer, "org_b")).toMatchObject({ outcome: "older_than_history" });
    });

    it("with the files read by their primary key", { timeout: 30_000 }, async () => {
      const { client } = api.testDatabase;
      // With few rows any index costs the same. These make it expensive to read all files of the organization.
      const many = Array.from({ length: 3000 }, (_, index) => ({ path: `src/${String(index)}.ts` }));
      await send(landed(sha(), null, listing(...many)));
      const heads = await sendChain(3, () => [{ path: "src/other.ts", addedLines: [[1, 1]] }]);
      await client`analyze landed_change_files`;
      const id = await addError({ commits: [heads.at(-1) ?? ""] });
      await withDrizzle(async (handle, statements) => {
        expect(await matchError(handle, toOrganizationId("org_a"), id)).toBe("older_than_history");
        // The one of readFiles. Only an answer of `matched` has a second one, for the coverage.
        const reads = statements.filter(({ query }) => query.includes('"landed_change_files"'));
        expect(reads).toHaveLength(1);
        const plan = await client.begin(async (transaction) => {
          await transaction`set local enable_seqscan = off`;
          const rows = await transaction.unsafe(`explain ${reads[0]?.query ?? ""}`, reads[0]?.params as string[]);
          return rows.map((row) => String(row["QUERY PLAN"])).join("\n");
        });
        // Once for the older names of the file, and once for what the changes did to it.
        expect(plan.match(/landed_change_files_pk/g)).toHaveLength(2);
        expect(plan).not.toContain("Seq Scan on landed_change_files");
      });
    });

    it("no longer by a short commit once a second head starts with it", async () => {
      const [first, second] = ["abcdef0".padEnd(40, "0"), "abcdef0".padEnd(40, "1")] as const;
      await send(landed(first, null, listing(ADDS_THE_LINE)));
      const short = await addError({ commits: ["abcdef0"] });
      const longer = await addError({ commits: [first.slice(0, 8)] });
      const full = await addError({ commits: [first] });
      await match([short, longer, full]);
      const before = [await stored(longer), await stored(full)];
      const byTheFirst = { outcome: "matched", landed: first };
      expect([await stored(short), ...before]).toMatchObject([byTheFirst, byTheFirst, byTheFirst]);

      await send(landed(second, first, landedAt(2)));
      expect(await stored(short)).toMatchObject({ outcome: "commit_unknown", landed: null, decided: null });
      expect([await stored(longer), await stored(full)]).toEqual(before);
    });

    it("again when the change of its commit arrives, by the full commit and by a short one", async () => {
      const [h1, h2] = [sha(), sha()];
      await send(landed(h1, null, { ...landedAt(1), ...listing(ADDS_THE_LINE) }));
      const waiting = await addError({ commits: [h2] });
      const short = await addError({ commits: [h2.slice(0, 10)] });
      const unrelated = await addError({ commits: [sha()] });
      await match([waiting, short, unrelated]);
      for (const id of [waiting, short, unrelated])
        expect(await stored(id)).toMatchObject({ outcome: "commit_unknown" });

      await send(landed(h2, h1, landedAt(2)));
      expect(await stored(waiting)).toMatchObject({ outcome: "matched", landed: h1 });
      expect(await stored(short)).toMatchObject({ outcome: "matched", landed: h1 });
      expect(await stored(unrelated)).toMatchObject({ outcome: "commit_unknown" });
    });

    it("again after a report only when it runs on another commit, has no answer or is due", async () => {
      const [h1, h2] = [sha(), sha()];
      await send(landed(h1, null, { ...landedAt(1), ...listing(ADDS_THE_LINE) }));
      await send(landed(h2, h1, { ...landedAt(2), ...listing({ path: "src/charge.ts", addedLines: [[1, 2]] }) }));
      const id = await addError({ commits: [h1] });
      await match([id]);
      const first = await stored(id);
      expect(first).toMatchObject({ outcome: "matched" });
      await match([id]);
      expect(await stored(id)).toEqual(first);
      await seeOn(id, h2, 4);
      await match([id]);
      expect(await stored(id)).toMatchObject({ outcome: "file_changed_later", commit: h2 });

      await api.testDatabase.client`update production_errors set match_outcome = null`;
      await match([id], "org_a", AbortSignal.abort());
      expect(await stored(id)).toMatchObject({ outcome: null });
    });

    it("and keep the answer when the change is gone", async () => {
      const head = sha();
      await send(landed(head, null, listing(ADDS_THE_LINE)));
      const id = await addError({ commits: [head] });
      await match([id]);
      await api.testDatabase.client`delete from landed_changes`;
      expect(await api.testDatabase.client`select from landed_change_files`).toHaveLength(0);
      expect(await stored(id)).toMatchObject({ outcome: "matched", landed: head, decided: null });
    });

    it("and keep the answer of a short commit when its change comes again after the purge", async () => {
      const head = sha();
      await send(landed(head, null, listing(ADDS_THE_LINE)));
      const id = await addError({ commits: [head.slice(0, 7)] });
      await match([id]);
      await api.testDatabase.client`delete from landed_changes`;
      const before = await stored(id);
      expect(before).toMatchObject({ outcome: "matched", landed: head });
      expect(await send(landed(head, null, { changes: null }))).toBe("stored");
      expect(await stored(id)).toEqual(before);
    });
  });

  /** What pharn-app's run-changed-files.db.test.ts expects of the rows. */
  describe("are stored", () => {
    const files = async () => [
      ...(await api.testDatabase.client`
        select path, old_path, status, added_lines, hunks, lines_truncated, uncovered_lines
        from landed_change_files order by path`),
    ];
    const changes = async () => [
      ...(await api.testDatabase.client`select * from landed_changes order by landed_at, head_sha`),
    ];

    it("with one row for each file, once for a record that comes twice", async () => {
      const body = landed(sha(), null, {
        ...listing(
          {
            path: "src/math.js",
            addedLines: [
              [4, 9],
              [20, 20],
            ],
            hunks: [[3, 2, 3, 8]],
            uncoveredLines: [5],
          },
          { path: "src/b.ts", oldPath: "src/a.ts", status: "renamed" },
          { path: "logo.png", status: "added", linesTruncated: true },
        ),
        pullRequest: { number: 7, mergedAt: at(1).toISOString(), authorKind: "human", incidentIds: ["inc_1", "inc-2"] },
        verdict: "warn",
        agentHint: "claude-code",
      });
      expect(await send(body)).toBe("stored");
      const before = await changes();
      expect(before).toMatchObject([
        {
          organization_id: "org_a",
          github_repo_id: "777",
          head_sha: body.headSha,
          base_sha: null,
          landed_at: at(1),
          files_listed: true,
          files_truncated: false,
          verdict: "warn",
          agent_hint: "claude-code",
          pull_request_number: 7,
          merged_at: at(1),
          author_kind: "human",
          incident_ids: ["inc_1", "inc-2"],
        },
      ]);
      const plain = { old_path: null, hunks: [], added_lines: [], lines_truncated: false, uncovered_lines: null };
      const rows = [
        { ...plain, path: "logo.png", status: "added", lines_truncated: true },
        { ...plain, path: "src/b.ts", old_path: "src/a.ts", status: "renamed" },
        {
          ...plain,
          path: "src/math.js",
          status: "modified",
          added_lines: [
            [4, 9],
            [20, 20],
          ],
          hunks: [[3, 2, 3, 8]],
          uncovered_lines: [5],
        },
      ];
      expect(await files()).toEqual(rows);

      expect(await send(body)).toBe("unchanged");
      expect(await changes()).toEqual(before);
      expect(await files()).toEqual(rows);
    });

    it("once when the same record comes many times at once", async () => {
      const body = landed(sha(), null, listing(ADDS_THE_LINE));
      const results = await Promise.all(Array.from({ length: 8 }, () => send(body)));
      expect(results.sort()).toEqual(["stored", ...Array<string>(7).fill("unchanged")]);
      expect([(await changes()).length, (await files()).length]).toEqual([1, 1]);
    });

    it("without files when the run listed none, and with those of a cut list", async () => {
      await send(landed(sha(), null, { ...landedAt(1), changes: null }));
      await send(
        landed(sha(), null, { ...landedAt(2), changes: { ...listing(ADDS_THE_LINE).changes, truncated: true } }),
      );
      expect(await changes()).toMatchObject([
        { files_listed: false, files_truncated: false },
        { files_listed: true, files_truncated: true },
      ]);
      expect(await files()).toHaveLength(1);
    });

    it("with the most files that a record can have", { timeout: 30_000 }, async () => {
      const many = Array.from({ length: 3000 }, (_, index) => ({ path: `src/${String(index)}.ts` }));
      await send(landed(sha(), null, listing(...many)));
      expect(await files()).toHaveLength(3000);
    });

    it("with what a second record knows better, and with nothing that it knows worse", async () => {
      const head = sha();
      const pullRequest = { number: 7, mergedAt: at(1).toISOString(), authorKind: null, incidentIds: [] };
      const uncovered = listing({ ...ADDS_THE_LINE, uncoveredLines: [42] });
      expect(await send(landed(head, null, { changes: null }))).toBe("stored");
      const id = await addError({ commits: [head] });
      await match([id]);
      expect(await stored(id)).toMatchObject({ outcome: "history_gap" });

      expect(await send(landed(head, null, listing(ADDS_THE_LINE)))).toBe("completed");
      expect(await stored(id)).toMatchObject({ outcome: "matched", pullRequest: null, uncovered: null });
      expect(await send(landed(head, null, { ...uncovered, pullRequest }))).toBe("completed");
      expect(await stored(id)).toMatchObject({ pullRequest: 7, author: null, uncovered: true });
      const agent = { ...pullRequest, authorKind: "agent", incidentIds: ["inc_1"] };
      expect(await send(landed(head, null, { changes: null, pullRequest: agent }))).toBe("completed");
      expect(await stored(id)).toMatchObject({ author: "agent", uncovered: true });

      const another = { ...pullRequest, number: 8, authorKind: "human" };
      for (const worse of [{ changes: null }, listing(ADDS_THE_LINE), { ...uncovered, pullRequest: another }]) {
        expect(await send(landed(head, null, worse))).toBe("unchanged");
      }
      expect(await changes()).toMatchObject([
        { pull_request_number: 7, author_kind: "agent", incident_ids: ["inc_1"] },
      ]);
      expect(await stored(id)).toMatchObject({ outcome: "matched", pullRequest: 7, author: "agent", uncovered: true });
    });

    it("without taking an answer back for what no match reads", async () => {
      const head = sha();
      const pullRequest = { number: 7, mergedAt: at(1).toISOString(), authorKind: "human", incidentIds: [] };
      await send(landed(head, null, { ...listing(ADDS_THE_LINE), pullRequest }));
      const id = await addError({ commits: [head] });
      await match([id]);
      const before = await stored(id);
      expect(before).toMatchObject({ outcome: "matched", pullRequest: 7 });

      const named = { ...pullRequest, incidentIds: ["inc_1"] };
      const more = { changes: null, verdict: "pass", agentHint: "claude-code", pullRequest: named };
      expect(await send(landed(head, null, more))).toBe("completed");
      expect(await changes()).toMatchObject([
        { verdict: "pass", agent_hint: "claude-code", incident_ids: ["inc_1"], files_listed: true },
      ]);
      // With the time of the match, which a new match would change.
      expect(await stored(id)).toEqual(before);
    });

    it("with the base that its list of files was made from", async () => {
      const [head, older, newer] = [sha(), sha(), sha()];
      const base = async () => (await changes())[0]?.base_sha as unknown;
      await send(landed(head, older, { changes: null }));
      await send(landed(head, newer, listing(ADDS_THE_LINE)));
      expect(await base()).toBe(newer);
      expect(await send(landed(head, older, { changes: null }))).toBe("unchanged");
      expect(await base()).toBe(newer);
    });
  });

  it("never change a match of another organization, nor give it one", async () => {
    const [h1, h2] = [sha(), sha()];
    await send(landed(h1, null, { ...landedAt(1), ...listing(ADDS_THE_LINE) }));
    const own = await addError({ commits: [h2] });
    // The other organization has the same repository, commit and frame.
    const seen = { commits: [h2], organization: "org_b" };
    const foreign = await addError(seen);
    const pending = await addError(seen);
    await match([own]);
    await match([foreign], "org_b");
    const before = [await stored(foreign), await stored(pending)];
    expect(before).toMatchObject([{ outcome: "commit_unknown" }, { outcome: null }]);

    await send(landed(h2, h1, landedAt(2)));
    expect(await stored(own)).toMatchObject({ outcome: "matched" });
    expect([await stored(foreign), await stored(pending)]).toEqual(before);

    // Its own record does, and finds none of the history of the first.
    await send(landed(h2, h1, landedAt(2)), "org_b");
    expect(await stored(foreign)).toMatchObject({ outcome: "older_than_history" });
    const scope = api.database.forOrganization(toOrganizationId("org_b"));
    await scope.matchErrors([own], new AbortController().signal);
    expect(await stored(own)).toMatchObject({ outcome: "matched" });
  });

  it("match the errors that had no answer yet", async () => {
    const head = sha();
    const pending = await addError({ commits: [head] });
    const short = await addError({ commits: [head.slice(0, 7)] });
    const other = await addError({ commits: [sha()] });
    await send(landed(head, null, listing(ADDS_THE_LINE)));
    expect(await stored(pending)).toMatchObject({ outcome: "matched" });
    expect(await stored(short)).toMatchObject({ outcome: "matched" });
    expect(await stored(other)).toMatchObject({ outcome: "commit_unknown" });
  });

  it("give the same answers when they arrive from the newest to the oldest", async () => {
    const heads = [sha(), sha(), sha(), sha()];
    const id = await addError({ commits: [heads[3] ?? ""] });
    const outcomes: unknown[] = [];
    for (const index of [3, 2, 0, 1]) {
      const files = index === 0 ? [ADDS_THE_LINE] : [];
      await send(landed(heads[index] ?? "", heads[index - 1] ?? null, { ...landedAt(index), ...listing(...files) }));
      outcomes.push((await stored(id))?.outcome);
    }
    expect(outcomes.slice(0, 2)).toEqual(["older_than_history", "older_than_history"]);
    expect(outcomes[2]).toBe("history_gap");
    expect(outcomes[3]).toBe("matched");
    expect(await stored(id)).toMatchObject({ landed: heads[0] });
  });

  it("turn older_than_history into history_gap when an older one arrives, and only then", async () => {
    const oldest = sha();
    await send(landed(oldest, sha(), landedAt(5)));
    const id = await addError({ commits: [oldest] });
    await match([id]);
    const before = await stored(id);
    expect(before).toMatchObject({ outcome: "older_than_history", decided: oldest });

    for (const hours of [5, 9]) await send(landed(sha(), null, landedAt(hours)));
    await send(landed(sha(), null, { ...landedAt(4), githubRepoId: 778 }));
    await send(landed(sha(), null, landedAt(4)), "org_b");
    expect(await stored(id)).toEqual(before);
    await send(landed(sha(), null, landedAt(4)));
    expect(await stored(id)).toMatchObject({ outcome: "history_gap", decided: oldest });
  });

  it("leave the answer of a walk that was cut as it is when they are older", { timeout: 60_000 }, async () => {
    const heads = await sendChain(MAX_HISTORY + 1);
    const id = await addError({ commits: [heads.at(-1) ?? ""] });
    await match([id]);
    const before = await stored(id);
    expect(before).toMatchObject({ outcome: "older_than_history", decided: heads[1] });
    await send(landed(sha(), null, landedAt(-1)));
    expect(await stored(id)).toEqual(before);
  });

  it("correct every answer that they led to when a better list comes with another base", async () => {
    const [adds, oldBase, newBase, change, newest] = [sha(), sha(), sha(), sha(), sha()];
    // The times do not have the order of the chain: its oldest change has the latest one.
    await send(landed(adds, null, { ...landedAt(9), ...listing(ADDS_THE_LINE) }));
    await send(landed(oldBase, adds, landedAt(1)));
    const touches = listing({ path: "src/charge.ts", addedLines: [[1, 2]] });
    await send(landed(newBase, oldBase, { ...landedAt(2), ...touches }));
    await send(landed(change, oldBase, landedAt(3)));
    await send(landed(newest, change, landedAt(4)));
    const id = await addError({ commits: [newest] });
    await match([id]);
    expect(await stored(id)).toMatchObject({ outcome: "matched", landed: adds });

    const covered = listing({ path: "src/other.ts", uncoveredLines: [1] });
    expect(await send(landed(change, newBase, { ...landedAt(3), ...covered }))).toBe("completed");
    expect(await stored(id)).toMatchObject({ outcome: "file_changed_later", decided: newBase });
  });

  it("match at most 100 errors for one record, and the rest with the next one", { timeout: 30_000 }, async () => {
    const { client } = api.testDatabase;
    const head = sha();
    const ids: string[] = [];
    for (let index = 0; index < 101; index += 1) ids.push(await addError({ commits: [head] }));
    await client`update production_errors set last_seen_at = ${at(50).toISOString()} where id <> ${ids[0] ?? ""}`;
    for (let start = 0; start < ids.length; start += 50) await match(ids.slice(start, start + 50));
    const outcomes = async () => [
      ...(await client`select match_outcome as outcome, count(*)::int from production_errors group by 1 order by 1`),
    ];
    expect(await outcomes()).toEqual([{ outcome: "commit_unknown", count: 101 }]);

    // The answers of all 101 are taken back at once. The one seen first is left.
    await send(landed(head, null, listing(ADDS_THE_LINE)));
    expect(await outcomes()).toEqual([
      { outcome: "matched", count: 100 },
      { outcome: null, count: 1 },
    ]);
    expect(await stored(ids[0] ?? "")).toMatchObject({ outcome: null, commit: null, matchedAt: null });
    await send(landed(sha(), head, landedAt(2)));
    expect(await outcomes()).toEqual([{ outcome: "matched", count: 101 }]);
  });

  const failures = () =>
    api.lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter(({ event }) => event === "match failed");
  const failure = (code: string) => ({
    time: expect.any(String) as string,
    level: "error",
    event: "match failed",
    requestId: expect.any(String) as string,
    error: "PostgresError",
    code,
  });

  it("are stored with 200 also when a match fails, which holds up no other and is made later", async () => {
    const { client } = api.testDatabase;
    const head = sha();
    const broken = await addError({ commits: [head] });
    const fine = await addError({ commits: [head] });
    await client`update production_errors set last_seen_at = now() where id = ${broken}`;
    await client.unsafe(`create function refuse() returns trigger language plpgsql as $$ begin raise 'no'; end $$;
      create trigger refuse before update on production_errors for each row when (old.id = '${broken}')
        execute function refuse()`);
    const body = landed(head, null, listing(ADDS_THE_LINE));
    const before = failures().length;
    try {
      expect(await send(body)).toBe("stored");
    } finally {
      await client`drop function refuse cascade`;
    }
    expect(failures().slice(before)).toEqual([failure("P0001")]);
    expect([await stored(broken), await stored(fine)]).toMatchObject([{ outcome: null }, { outcome: "matched" }]);
    expect(await send(body)).toBe("unchanged");
    expect(await stored(broken)).toMatchObject({ outcome: "matched" });
  });

  it("are not missed by a match that has read the history when they arrive", async () => {
    const [older, newer] = [sha(), sha()];
    await send(landed(newer, older, landedAt(2)));
    const id = await addError({ commits: [newer] });
    const { matching, sending } = await api.testDatabase.client.begin(async (transaction) => {
      await transaction`lock table landed_change_files in access exclusive mode`;
      const matching = match([id]);
      // The match knows by now that nothing older is stored, and waits for the files.
      await waitForBlocked(transaction, 1);
      const sending = send(landed(older, sha(), { ...landedAt(1), changes: null }));
      await waitForBlocked(transaction, 2);
      return { matching, sending };
    });
    await Promise.all([matching, sending]);
    expect(await stored(id)).toMatchObject({ outcome: "history_gap", decided: older });
  });

  it("give the answer for the latest commit when a match under way has read the one before", async () => {
    const [older, newer] = [sha(), sha()];
    await send(landed(older, null, { ...landedAt(1), ...listing(ADDS_THE_LINE) }));
    await send(landed(newer, older, { ...landedAt(2), ...listing({ path: "src/charge.ts", addedLines: [[1, 2]] }) }));
    const id = await addError({ commits: [older] });
    await match([id]);
    expect(await stored(id)).toMatchObject({ outcome: "matched", commit: older });
    await seeOn(id, newer, 2);
    const { first, second } = await api.testDatabase.client.begin(async (transaction) => {
      await transaction`lock table landed_change_files in access exclusive mode`;
      const first = match([id]);
      // This match is for the newer commit, and now waits for the files.
      await waitForBlocked(transaction, 1);
      // As a report does that saw the error on the older commit again. The stored answer is still the one for that.
      const scope = api.database.forOrganization(toOrganizationId("org_a"));
      await scope.update(productionErrorCommits, { lastSeenAt: at(3) }, eq(productionErrorCommits.commitSha, older));
      const second = match([id]);
      await waitForBlocked(transaction, 2);
      return { first, second };
    });
    await Promise.all([first, second]);
    expect(await stored(id)).toMatchObject({ outcome: "matched", commit: older });
  });

  it("match what Phargus reports, and a failure there is one line of the log", async () => {
    const { client } = api.testDatabase;
    const key = await copyKey(client);
    const head = sha();
    await send(landed(head, null, listing({ path: "src/server/handler.ts", addedLines: [[42, 42]] })));
    const report = async () => {
      const body = JSON.stringify(payload([group({ commit: head })]));
      const headers = { Authorization: `Bearer ${key}` };
      const { status } = await api.request("/api/v1/errors", { method: "POST", headers, body });
      const [row] = await client`select match_outcome as outcome from production_errors`;
      return [status, row?.outcome as unknown];
    };
    const before = failures().length;
    await client`alter table landed_changes rename to hidden`;
    try {
      expect(await report()).toEqual([200, null]);
    } finally {
      await client`alter table hidden rename to landed_changes`;
    }
    expect(failures().slice(before)).toEqual([failure("42P01")]);
    expect(await report()).toEqual([200, "matched"]);
  });

  it("answer the same for the sample file, sent one by one or loaded by pnpm db:seed", async () => {
    const { client, url } = api.testDatabase;
    const report = await readFile("test/fixtures/phargus-0.4.0.json", "utf8");
    const file = "test/fixtures/landed-changes.json";
    const outcomes = async (load: () => Promise<unknown>) => {
      await client`truncate organizations cascade`;
      const key = await copyKey(client, { organization: "org_test", repository: 1 });
      const headers = { Authorization: `Bearer ${key}` };
      expect((await api.request("/api/v1/errors", { method: "POST", headers, body: report })).status).toBe(200);
      await load();
      return [
        ...(await client`
          select match_outcome as outcome, match_pull_request_number as number, match_line_uncovered as uncovered
          from production_errors order by match_outcome`),
      ];
    };
    const expected = [
      { outcome: "matched", number: 41, uncovered: true },
      { outcome: "no_in_app_frame", number: null, uncovered: null },
    ];
    const sent = await outcomes(async () => {
      for (const change of JSON.parse(await readFile(file, "utf8")) as unknown[]) await send(change, "org_test");
    });
    expect(sent).toEqual(expected);
    const seeded = await outcomes(async () => {
      expect(await runSeedCommand(url, () => undefined, {}, file)).toBe(0);
    });
    expect(seeded).toEqual(expected);
  });

  it("have beside them the incidents that open pull requests name, each once", async () => {
    const fix = (incidentIds: string[], organization = "org_a") =>
      post(
        api,
        { githubRepoId: 777, number: 7, openedAt: at(1).toISOString(), incidentIds },
        { path: FIX_PATH, organization },
      );
    // The last one is an old event that comes late.
    for (const incidentIds of [["inc_1"], ["inc_1", "inc_2"], ["inc_1"]]) {
      expect((await fix(incidentIds)).status).toBe(204);
    }
    await fix(["inc_1"], "org_b");
    const rows = await api.testDatabase.client`
      select organization_id, incident_id, github_repo_id::int, pull_request_number, opened_at from fix_pull_requests
      order by organization_id, incident_id`;
    const row = { github_repo_id: 777, pull_request_number: 7, opened_at: at(1) };
    expect([...rows]).toEqual([
      { ...row, organization_id: "org_a", incident_id: "inc_1" },
      { ...row, organization_id: "org_a", incident_id: "inc_2" },
      { ...row, organization_id: "org_b", incident_id: "inc_1" },
    ]);
  });
});
