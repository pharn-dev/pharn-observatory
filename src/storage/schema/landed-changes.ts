import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  INCIDENT_ID,
  VERDICTS,
  type RecordedFile,
  type Verdict,
} from "../../domain/production-errors/landed-change.js";
import {
  CHANGED_FILE_STATUSES,
  MATCH_AUTHOR_KINDS,
  type ChangedFileStatus,
  type MatchAuthorKind,
} from "../../domain/production-errors/match.js";
import { oneOf } from "./one-of.js";
import { tenantTable } from "./tenant-table.js";

/**
 * One row for each push to the default branch of a repository, as pharn-api sends it. `base_sha` is the head before it,
 * so the rows of a repository form the chain that the match walks.
 */
export const landedChanges = tenantTable(
  "landed_changes",
  {
    id: uuid("id").notNull().defaultRandom(),
    githubRepoId: bigint("github_repo_id", { mode: "number" }).notNull(),
    headSha: text("head_sha").notNull(),
    baseSha: text("base_sha"),
    landedAt: timestamp("landed_at", { withTimezone: true }).notNull(),
    filesListed: boolean("files_listed").notNull(),
    filesTruncated: boolean("files_truncated").notNull(),
    // Pharn Guard's run that decided. Stored for later readers: the match does not use them.
    verdict: text("verdict").$type<Verdict>(),
    agentHint: text("agent_hint"),
    // The merged pull request. All NULL for a direct push.
    pullRequestNumber: integer("pull_request_number"),
    mergedAt: timestamp("merged_at", { withTimezone: true }),
    authorKind: text("author_kind").$type<MatchAuthorKind>(),
    /** What its `Pharn-Incident` trailers name. CORE-507 moves those incidents to `fix_merged`. */
    incidentIds: text("incident_ids").array().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.id] }),
    uniqueIndex("landed_changes_head_sha_unique").on(table.organizationId, table.githubRepoId, table.headSha),
    // A change that arrives late finds the ones that follow from it.
    index("landed_changes_base_sha_idx").on(table.organizationId, table.githubRepoId, table.baseSha),
    // The purge finds an organization's old rows by it.
    index("landed_changes_landed_at_idx").on(table.organizationId, table.landedAt),
    check("landed_changes_head_sha_check", sql`${table.headSha} ~ '^[0-9a-f]{40}$'`),
    check("landed_changes_base_sha_check", sql`${table.baseSha} ~ '^[0-9a-f]{40}$'`),
    check("landed_changes_verdict_check", oneOf(table.verdict, VERDICTS)),
    check("landed_changes_author_kind_check", oneOf(table.authorKind, MATCH_AUTHOR_KINDS)),
    check("landed_changes_pull_request_check", sql`num_nulls(${table.pullRequestNumber}, ${table.mergedAt}) in (0, 2)`),
  ],
);

/** The files of a landed change: names and positions, never a line of a file. */
export const landedChangeFiles = tenantTable(
  "landed_change_files",
  {
    landedChangeId: uuid("landed_change_id").notNull(),
    path: text("path").notNull(),
    /** Only for a rename. */
    oldPath: text("old_path"),
    status: text("status").$type<ChangedFileStatus>().notNull(),
    addedLines: jsonb("added_lines").$type<RecordedFile["addedLines"]>().notNull(),
    hunks: jsonb("hunks").$type<RecordedFile["hunks"]>().notNull(),
    linesTruncated: boolean("lines_truncated").notNull(),
    /** NULL when the change came without coverage for the file. */
    uncoveredLines: integer("uncovered_lines").array(),
  },
  (table) => [
    primaryKey({
      name: "landed_change_files_pk",
      columns: [table.organizationId, table.landedChangeId, table.path],
    }),
    foreignKey({
      name: "landed_change_files_change_fk",
      columns: [table.organizationId, table.landedChangeId],
      foreignColumns: [landedChanges.organizationId, landedChanges.id],
    }).onDelete("cascade"),
    check("landed_change_files_status_check", oneOf(table.status, CHANGED_FILE_STATUSES)),
  ],
);

/** Which incidents an open pull request names, one row for each. CORE-507 moves those incidents to `fix_proposed`. */
export const fixPullRequests = tenantTable(
  "fix_pull_requests",
  {
    incidentId: text("incident_id").notNull(),
    githubRepoId: bigint("github_repo_id", { mode: "number" }).notNull(),
    pullRequestNumber: integer("pull_request_number").notNull(),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // The name that Drizzle would make is longer than Postgres takes.
    primaryKey({
      name: "fix_pull_requests_pk",
      columns: [table.organizationId, table.incidentId, table.githubRepoId, table.pullRequestNumber],
    }),
    // The purge finds an organization's old rows by it.
    index("fix_pull_requests_opened_at_idx").on(table.organizationId, table.openedAt),
    check("fix_pull_requests_incident_id_check", sql`${table.incidentId} ~ ${sql.raw(`'${INCIDENT_ID.source}'`)}`),
    check("fix_pull_requests_number_check", sql`${table.pullRequestNumber} > 0`),
  ],
);
