import { sql } from "drizzle-orm";
import { bigint, check, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { KEY_ENVIRONMENTS, type IngestKeyHash, type KeyEnvironment } from "../../domain/ingest-key.js";
import { oneOf } from "./one-of.js";
import { tenantTable } from "./tenant-table.js";

/**
 * The keys that SDKs send errors with, each for one repository and one environment. The key itself is never stored, nor
 * is the user who made it. A revoked key keeps its row, for the list.
 */
export const ingestKeys = tenantTable(
  "ingest_keys",
  {
    id: uuid("id").notNull().defaultRandom(),
    /** GitHub's id. There is no table of repositories: pharn-api knows them. */
    githubRepoId: bigint("github_repo_id", { mode: "number" }).notNull(),
    environment: text("environment").$type<KeyEnvironment>().notNull(),
    keyHash: text("key_hash").$type<IngestKeyHash>().notNull(),
    visiblePrefix: text("visible_prefix").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Moves at most once a minute. */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.id] }),
    // Not by organization: a key is looked up before its organization is known.
    uniqueIndex("ingest_keys_key_hash_unique").on(table.keyHash),
    check("ingest_keys_environment_check", oneOf(table.environment, KEY_ENVIRONMENTS)),
    check("ingest_keys_key_hash_check", sql`${table.keyHash} ~ '^[0-9a-f]{64}$'`),
    check("ingest_keys_visible_prefix_check", sql`${table.visiblePrefix} ~ '^pharn_ik_[A-Za-z0-9_-]{8}$'`),
  ],
);
