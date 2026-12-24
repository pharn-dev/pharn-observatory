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
 * How many requests the counter `c` has for the last 60 seconds. The window slides: the count of this minute, plus the
 * part of the last minute's count that is less than 60 seconds ago.
 */
const recent = (client: Client) => client`
  case
    when c.minute >= date_trunc('minute', now())
      then c.count + floor(c.previous * (1 - extract(epoch from now() - date_trunc('minute', now())) / 60))
    when c.minute = date_trunc('minute', now()) - interval '1 minute'
      then floor(c.count * (1 - extract(epoch from now() - date_trunc('minute', now())) / 60))
    else 0
  end`;

/**
 * Counts one request in the row of `scope`, for each row of `source`. When the row exists, `condition` can refuse that.
 * The `greatest` is for a statement that waited for a lock while the next minute began.
 */
function hit(client: Client, source: string, scope: ReturnType<Client>, condition = client``) {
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
    ${condition}
    returning organization_id`;
}

/**
 * Finds the live key with this hash and counts the request against both limits, in one statement. A request that either
 * limit refuses is counted for neither. `Database.admitIngestKey` says why this has no organization.
 *
 * - `found` locks the key, so its requests come one after the other, even before it has a counter. Every request takes
 *   its key first and the organization's counter after it, so no two can wait for each other.
 * - `counters` locks the counters, and so reads them as the last request left them. It does not compare them with the
 *   limits, because a row that is filtered out is not locked. The key's comes first: when that is at its limit, the
 *   `limit 1` leaves the organization's unlocked, for its other keys.
 * - A counter made after the statement began is missing there. So `key_hit` checks the key's limit again. The
 *   organization's is not checked again: the few requests under way during its first one are let through.
 */
export function admission(client: Client, hash: IngestKeyHash, limits: IntakeLimits) {
  return client<Admission[]>`
    with found as (
      select organization_id, id, github_repo_id, environment from ingest_keys
      where key_hash = ${hash} and revoked_at is null
      for no key update
    ),
    counters as (
      select c.* from intake_counters as c join found using (organization_id)
      where c.scope in (found.id::text, 'organization')
      order by c.scope = 'organization'
      for update of c
    ),
    over_limit as (
      select case c.scope when 'organization' then 'organization' else 'key' end as name from counters as c
      where ${recent(client)} >=
        case c.scope when 'organization' then ${limits.organization}::int else ${limits.key}::int end
      limit 1
    ),
    admitted as (select organization_id, id from found where not exists (select from over_limit)),
    key_hit as (${hit(client, "admitted", client`id::text`, client`where ${limits.key} > ${recent(client)}`)}),
    organization_hit as (${hit(client, "key_hit", client`'organization'`)}),
    used as (
      update ingest_keys as k set last_used_at = now()
      from found join key_hit using (organization_id)
      where k.organization_id = found.organization_id and k.id = found.id
        and (k.last_used_at is null or k.last_used_at <= now() - interval '1 minute')
    )
    select organization_id as "organizationId", github_repo_id::float8 as "githubRepoId", environment,
      case when not exists (select from key_hit) then coalesce((select name from over_limit), 'key') end as refused,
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

/** The live keys, then the revoked ones, each newest first, so that `limit` cuts off no live key. */
export async function listIngestKeys(handle: Handle, organizationId: OrganizationId, limit: number) {
  return handle
    .select(LISTED)
    .from(ingestKeys)
    .where(eq(ingestKeys.organizationId, organizationId))
    .orderBy(desc(isNull(ingestKeys.revokedAt)), desc(ingestKeys.createdAt), desc(ingestKeys.id))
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
