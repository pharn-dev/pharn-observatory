import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { IngestKeyHash, KeyEnvironment, NewIngestKey } from "../domain/ingest-key.js";
import type { OrganizationId } from "../domain/organization-id.js";
import type { Client, Handle } from "./database.js";
import { ingestKeys } from "./schema/ingest-keys.js";
import { organizations } from "./schema/organizations.js";

/** Requests a minute, for one key and for all keys of its organization together. */
export interface IntakeLimits {
  readonly key: number;
  readonly organization: number;
}

/** A key that is not revoked, with all that a request made with it may act on. */
export interface IngestKeyOwner {
  readonly organizationId: OrganizationId;
  readonly githubRepoId: number;
  readonly environment: KeyEnvironment;
}

export type Admission = IngestKeyOwner & {
  /** The limit that the request is over, if any. */
  readonly refused: keyof IntakeLimits | null;
  /** Seconds until the next minute starts. */
  readonly retryAfter: number;
};

/**
 * Counts one request in the row of `scope`, for each row of `source`, unless that would pass the limit. The window
 * slides: the count of this minute, plus the part of the last minute's count that is less than 60 seconds ago. A request
 * over the limit is not counted. The `greatest` is for a statement that waited here while the next minute began.
 */
function hit(client: Client, source: string, scope: ReturnType<Client>, limit: number) {
  return client`
    insert into intake_counters as c (organization_id, scope, minute, count, previous)
    select organization_id, ${scope}, date_trunc('minute', now()), 1, 0 from ${client(source)}
    on conflict (organization_id, scope) do update set
      minute = greatest(c.minute, excluded.minute),
      count = case when c.minute >= excluded.minute then c.count + 1 else 1 end,
      previous = case
        when c.minute >= excluded.minute then c.previous
        when c.minute = excluded.minute - interval '1 minute' then c.count
        else 0
      end
    where ${limit} > case
      when c.minute >= excluded.minute
        then c.count + floor(c.previous * (1 - extract(epoch from now() - excluded.minute) / 60))
      when c.minute = excluded.minute - interval '1 minute'
        then floor(c.count * (1 - extract(epoch from now() - excluded.minute) / 60))
      else 0
    end
    returning organization_id`;
}

/**
 * Finds the live key with this hash and counts the request against both limits, in one statement. A key over its own
 * limit takes nothing from its organization's. `Database.admitIngestKey` says why this has no organization.
 */
export function admission(client: Client, hash: IngestKeyHash, limits: IntakeLimits) {
  return client<Admission[]>`
    with found as (
      select organization_id, id, github_repo_id, environment from ingest_keys
      where key_hash = ${hash} and revoked_at is null
    ),
    key_hit as (${hit(client, "found", client`id::text`, limits.key)}),
    organization_hit as (${hit(client, "key_hit", client`'organization'`, limits.organization)}),
    used as (
      update ingest_keys as k set last_used_at = now()
      from found join key_hit using (organization_id)
      where k.organization_id = found.organization_id and k.id = found.id
        and (k.last_used_at is null or k.last_used_at <= now() - interval '1 minute')
    )
    select organization_id as "organizationId", github_repo_id::float8 as "githubRepoId", environment,
      case
        when not exists (select from key_hit) then 'key'
        when not exists (select from organization_hit) then 'organization'
      end as refused,
      ceil(60 - extract(epoch from now() - date_trunc('minute', now())))::int as "retryAfter"
    from found`;
}

/** Everything about a key but its hash. */
const LISTED = {
  id: ingestKeys.id,
  githubRepoId: ingestKeys.githubRepoId,
  environment: ingestKeys.environment,
  visiblePrefix: ingestKeys.visiblePrefix,
  createdAt: ingestKeys.createdAt,
  lastUsedAt: ingestKeys.lastUsedAt,
  revokedAt: ingestKeys.revokedAt,
};

export type NewKeyRow = Omit<NewIngestKey, "key"> & Omit<IngestKeyOwner, "organizationId">;

/** Returns the id of the new key, or undefined when the organization has `maxLive` live keys. */
export async function createIngestKey(
  handle: Handle,
  organizationId: OrganizationId,
  { githubRepoId, environment, keyHash, visiblePrefix }: NewKeyRow,
  maxLive: number,
): Promise<string | undefined> {
  return handle.transaction(async (transaction) => {
    await transaction.insert(organizations).values({ id: organizationId }).onConflictDoNothing();
    // The lock on the organization's row makes two creations at once count one after the other.
    await transaction
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .for("no key update");
    const live = await transaction.$count(
      ingestKeys,
      and(eq(ingestKeys.organizationId, organizationId), isNull(ingestKeys.revokedAt)),
    );
    if (live >= maxLive) return undefined;
    const row = { organizationId, githubRepoId, environment, keyHash, visiblePrefix };
    const [created] = await transaction.insert(ingestKeys).values(row).returning({ id: ingestKeys.id });
    return created?.id;
  });
}

/** Newest first, the revoked ones as well. */
export async function listIngestKeys(handle: Handle, organizationId: OrganizationId, limit: number) {
  return handle
    .select(LISTED)
    .from(ingestKeys)
    .where(eq(ingestKeys.organizationId, organizationId))
    .orderBy(desc(ingestKeys.createdAt), desc(ingestKeys.id))
    .limit(limit);
}

/** Returns false when the organization has no live key with this id. */
export async function revokeIngestKey(handle: Handle, organizationId: OrganizationId, id: string): Promise<boolean> {
  const own = and(eq(ingestKeys.organizationId, organizationId), eq(ingestKeys.id, id), isNull(ingestKeys.revokedAt));
  const result = await handle
    .update(ingestKeys)
    .set({ revokedAt: sql`now()` })
    .where(own);
  return result.count > 0;
}
