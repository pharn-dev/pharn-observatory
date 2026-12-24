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
import { KEY_ENVIRONMENTS, type KeyEnvironment } from "../../domain/ingest-key.js";
import {
  MATCH_AUTHOR_KINDS,
  MATCH_OUTCOMES,
  type MatchAuthorKind,
  type MatchOutcome,
} from "../../domain/production-errors/match.js";
import { ERROR_ORIGINS, type ErrorFrame, type ErrorOrigin } from "../../domain/production-errors/payload.js";
import { oneOf } from "./one-of.js";
import { tenantTable } from "./tenant-table.js";

/** How often, and between when, over every request that reported it. */
const seen = () => ({
  /** At most 2^53 - 1. */
  count: bigint("count", { mode: "number" }).notNull(),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
});

/**
 * One row for each error signature of a repository in an environment: where it happened and how often. No column can hold
 * what AGENTS.md lists as never stored. The class, code, origin, frames and runtime are those of the latest report.
 */
export const productionErrors = tenantTable(
  "production_errors",
  {
    id: uuid("id").notNull().defaultRandom(),
    /** The repository and the environment are those of the key that reported the error. */
    githubRepoId: bigint("github_repo_id", { mode: "number" }).notNull(),
    environment: text("environment").$type<KeyEnvironment>().notNull(),
    signature: text("signature").notNull(),
    className: text("class_name").notNull(),
    errorCode: text("error_code"),
    origin: text("origin").$type<ErrorOrigin>().notNull(),
    /** Innermost first, at most 10. */
    frames: jsonb("frames").$type<readonly ErrorFrame[]>().notNull(),
    runtimeName: text("runtime_name").notNull(),
    runtimeVersion: text("runtime_version").notNull(),
    ...seen(),
    // The match with the landed change that added the line (src/storage/matches.ts). Until an error is matched they are
    // all NULL, which reads as pending. They repeat the change's facts, so an answer outlives it.
    matchOutcome: text("match_outcome").$type<MatchOutcome>(),
    /** The commit that the match was computed for. */
    matchCommitSha: text("match_commit_sha"),
    /** The frame that was matched. */
    matchPath: text("match_path"),
    matchLine: integer("match_line"),
    /** The landed change that decided. No foreign key: the purge can delete the change before the error. */
    matchChangeId: uuid("match_change_id"),
    // The rest is for `matched` alone. No pull request number means a direct push.
    matchLandedSha: text("match_landed_sha"),
    matchPullRequestNumber: integer("match_pull_request_number"),
    matchAuthorKind: text("match_author_kind").$type<MatchAuthorKind>(),
    matchMergedAt: timestamp("match_merged_at", { withTimezone: true }),
    /** NULL when the change came without coverage for the file. */
    matchLineUncovered: boolean("match_line_uncovered"),
    matchedAt: timestamp("matched_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.id] }),
    uniqueIndex("production_errors_identity_unique").on(
      table.organizationId,
      table.githubRepoId,
      table.environment,
      table.signature,
    ),
    // The purge finds an organization's old rows by it.
    index("production_errors_last_seen_at_idx").on(table.organizationId, table.lastSeenAt),
    // A landed change finds by these the answers that it can correct, and then the errors that have none.
    index("production_errors_commit_unknown_idx")
      .on(table.organizationId, table.githubRepoId, table.matchCommitSha)
      .where(sql`${table.matchOutcome} = 'commit_unknown'`),
    index("production_errors_pending_idx")
      .on(table.organizationId, table.githubRepoId)
      .where(sql`${table.matchOutcome} is null`),
    index("production_errors_match_change_id_idx")
      .on(table.organizationId, table.matchChangeId)
      .where(sql`${table.matchChangeId} is not null`),
    check("production_errors_environment_check", oneOf(table.environment, KEY_ENVIRONMENTS)),
    check("production_errors_origin_check", oneOf(table.origin, ERROR_ORIGINS)),
    check("production_errors_signature_check", sql`${table.signature} ~ '^v1:[0-9a-f]{64}$'`),
    check("production_errors_count_check", sql`${table.count} > 0`),
    check("production_errors_seen_check", sql`${table.firstSeenAt} <= ${table.lastSeenAt}`),
    check("production_errors_match_outcome_check", oneOf(table.matchOutcome, MATCH_OUTCOMES)),
    check("production_errors_match_author_kind_check", oneOf(table.matchAuthorKind, MATCH_AUTHOR_KINDS)),
    check(
      "production_errors_matched_check",
      sql`${table.matchOutcome} <> 'matched' or num_nulls(${table.matchPath}, ${table.matchLine}, ${table.matchLandedSha}) = 0`,
    ),
  ],
);

/** The commits that an error was seen on. A report without a commit counts only on the error. */
export const productionErrorCommits = tenantTable(
  "production_error_commits",
  {
    productionErrorId: uuid("production_error_id").notNull(),
    /** As the process named it: 7 to 40 characters. */
    commitSha: text("commit_sha").notNull(),
    ...seen(),
  },
  (table) => [
    // The name that Drizzle would make is longer than Postgres takes.
    primaryKey({
      name: "production_error_commits_pk",
      columns: [table.organizationId, table.productionErrorId, table.commitSha],
    }),
    foreignKey({
      name: "production_error_commits_error_fk",
      columns: [table.organizationId, table.productionErrorId],
      foreignColumns: [productionErrors.organizationId, productionErrors.id],
    }).onDelete("cascade"),
    index("production_error_commits_last_seen_at_idx").on(table.organizationId, table.lastSeenAt),
    check("production_error_commits_commit_sha_check", sql`${table.commitSha} ~ '^[0-9a-f]{7,40}$'`),
    check("production_error_commits_count_check", sql`${table.count} > 0`),
    check("production_error_commits_seen_check", sql`${table.firstSeenAt} <= ${table.lastSeenAt}`),
  ],
);
