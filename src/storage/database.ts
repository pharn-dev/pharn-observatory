import { once } from "node:events";
import { eq, sql, type SQL } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { IngestKeyHash } from "../domain/ingest-key.js";
import type { OrganizationId } from "../domain/organization-id.js";
import type { FixPullRequest, LandedChangeRecord } from "../domain/production-errors/landed-change.js";
import {
  admission,
  createIngestKey,
  listIngestKeys,
  revokeIngestKey,
  type Admission,
  type IntakeLimits,
  type NewKeyRow,
} from "./ingest-keys.js";
import { recordFixPullRequest, recordLandedChange } from "./landed-changes.js";
import { findErrorsToMatch, findPendingErrors, matchError } from "./matches.js";
import {
  ANSWER_TIMEOUT_MS,
  countErrors,
  findError,
  listErrorRepositories,
  listErrors,
  recordErrors,
  WRITE_TIMEOUT_MS,
  type ErrorFilters,
  type ErrorPage,
  type ErrorReport,
} from "./production-errors.js";
import { organizations } from "./schema/organizations.js";
import type { TenantTable } from "./schema/tenant-table.js";

export type Row<T extends TenantTable> = T["$inferSelect"];
export type NewRow<T extends TenantTable> = Omit<T["$inferInsert"], "organizationId">;

// `prefer` and `allow` are missing: both fall back to a connection without encryption.
const ENCRYPTED: unknown[] = ["require", "verify-ca", "verify-full"];

/**
 * Where the driver would connect for `url`, without connecting. Only the driver knows: the query can hold another host,
 * port or user, and `new URL` finds another host in some URLs.
 */
export function connectionTarget(url: string) {
  const { host, port, user, ssl, connection } = postgres(url).options;
  return {
    hosts: host,
    ports: port,
    user: typeof user === "string" ? user : "",
    // An object holds the certificate of `sslrootcert`; the driver then insists on encryption.
    encrypted: typeof ssl === "object" || ENCRYPTED.includes(ssl),
    options: connection.options,
  };
}

export type ConnectionTarget = ReturnType<typeof connectionTarget>;

/** For the queries in the other files of src/storage. Only this file makes them. */
export type Client = postgres.Sql;
export type Handle = PostgresJsDatabase;

/**
 * The service's database. Each query goes through `forOrganization`, except two: `ping`, which reads no table, and
 * `admitIngestKey`.
 */
export class Database {
  readonly #client: postgres.Sql;
  readonly #drizzle: PostgresJsDatabase;

  constructor(url: string) {
    this.#client = postgres(url, {
      // The driver would print a notice of the server to stdout, among the log lines.
      onnotice: () => undefined,
      // The driver's own wait before it connects again, in seconds, but 1 at most in place of 20. Until then it refuses
      // every query, and /health/ready would answer 503 with the database already up.
      backoff: (attempts) => (0.5 + Math.random() / 2) * Math.min(3 ** attempts / 100, 1),
      // In seconds, for each query. When the server goes silent, a write that was given up would otherwise keep its
      // connection, one of 10, until TCP notices after many minutes.
      query_timeout: 5,
    });
    this.#drizzle = drizzle(this.#client);
  }

  forOrganization(organizationId: OrganizationId): OrganizationScope {
    return new OrganizationScope(this.#drizzle, organizationId);
  }

  /** Resolves when the database answers a query, and rejects when it has not within `timeoutMs`. */
  async ping(timeoutMs: number): Promise<void> {
    await within(timeoutMs, (signal) => this.#client`select 1`.signal(signal));
  }

  /**
   * The one query before an organization is known: it finds the organization, by the hash of an ingest key. It returns
   * that one key's owner, or undefined for a hash that no live key has, and writes only that organization's rows. The
   * same statement counts the request against the limits. Rejects when the database has not answered within `timeoutMs`.
   */
  async admitIngestKey(hash: IngestKeyHash, limits: IntakeLimits, timeoutMs: number): Promise<Admission | undefined> {
    const [admitted] = await within(timeoutMs, (signal) => admission(this.#client, hash, limits).signal(signal));
    return admitted;
  }

  async close(): Promise<void> {
    await this.#client.end({ timeout: 5 });
  }
}

/** Rejects when the query has not ended within `timeoutMs`, and cancels it. */
async function within<T>(timeoutMs: number, query: (signal: AbortSignal) => PromiseLike<T>): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs);
  // The signal alone sets no limit: the driver waits for a silent server to confirm the cancel.
  const timeout = once(signal, "abort").then((): never => {
    throw signal.reason;
  });
  return Promise.race([query(signal), timeout]);
}

/** Every query of one organization. A kind of query it lacks, such as a join, is added here, with its filter. */
class OrganizationScope {
  readonly #drizzle: PostgresJsDatabase;
  readonly #organizationId: OrganizationId;

  constructor(database: PostgresJsDatabase, organizationId: OrganizationId) {
    this.#drizzle = database;
    this.#organizationId = organizationId;
  }

  /** Records the organization, which its rows refer to. Doing it again changes nothing. */
  async register(): Promise<void> {
    await this.#drizzle.insert(organizations).values({ id: this.#organizationId }).onConflictDoNothing();
  }

  async select<T extends TenantTable>(table: T, where?: SQL): Promise<Row<T>[]> {
    return await this.#drizzle
      .select()
      .from(table as TenantTable)
      .where(this.#own(table, where));
  }

  async insert<T extends TenantTable>(table: T, rows: NewRow<T>[]): Promise<void> {
    if (rows.length === 0) return; // Drizzle throws on an empty list.
    const own = rows.map((row) => ({ ...row, organizationId: this.#organizationId }));
    await this.#drizzle.insert(table as TenantTable).values(own);
  }

  /** Inserts the row unless its key is taken, in one statement, so that two callers at once both succeed. */
  async insertMissing<T extends TenantTable>(table: T, row: NewRow<T>): Promise<void> {
    const own = { ...row, organizationId: this.#organizationId };
    await this.#drizzle
      .insert(table as TenantTable)
      .values(own)
      .onConflictDoNothing();
  }

  /** Returns how many rows changed. */
  async update<T extends TenantTable>(table: T, changes: Partial<NewRow<T>>, where?: SQL): Promise<number> {
    const own = { ...changes, organizationId: this.#organizationId };
    const result = await this.#drizzle
      .update(table as TenantTable)
      .set(own)
      .where(this.#own(table, where));
    return result.count;
  }

  /** Returns how many rows were deleted. */
  async delete(table: TenantTable, where?: SQL): Promise<number> {
    const result = await this.#drizzle.delete(table).where(this.#own(table, where));
    return result.count;
  }

  /** Returns the id of the new key, or undefined when the organization has `maxLive` keys that are not revoked. */
  async createIngestKey(key: NewKeyRow, maxLive: number) {
    return createIngestKey(this.#drizzle, this.#organizationId, key, maxLive);
  }

  /** The live keys, then the newest revoked ones, without their hashes. */
  async listIngestKeys(limit: number) {
    return listIngestKeys(this.#drizzle, this.#organizationId, limit);
  }

  /** Returns false when the organization has no live key with this id. */
  async revokeIngestKey(id: string) {
    return revokeIngestKey(this.#drizzle, this.#organizationId, id);
  }

  /**
   * Adds a report to the stored errors. Its commit must begin within `timeoutMs`. Rejects ANSWER_TIMEOUT_MS after that
   * at the latest. A rejected report is stored only when the connection broke during the commit, or when the commit and
   * the network took longer than ANSWER_TIMEOUT_MS.
   */
  async recordErrors(report: ErrorReport, timeoutMs = WRITE_TIMEOUT_MS) {
    const signal = AbortSignal.timeout(timeoutMs);
    return within(timeoutMs + ANSWER_TIMEOUT_MS, () =>
      recordErrors(this.#drizzle, this.#organizationId, report, timeoutMs, signal),
    );
  }

  async listErrors(filters: ErrorFilters, page: ErrorPage) {
    return listErrors(this.#drizzle, this.#organizationId, filters, page);
  }

  /** How many errors fit the filters, `cap` at most. */
  async countErrors(filters: ErrorFilters, cap: number) {
    return countErrors(this.#drizzle, this.#organizationId, filters, cap);
  }

  /** The ids of the repositories with an error since `since`. */
  async listErrorRepositories(since: Date, limit: number) {
    return listErrorRepositories(this.#drizzle, this.#organizationId, since, limit);
  }

  /** One error with its latest commits, `commits` at most. */
  async findError(id: string, commits: number) {
    return findError(this.#drizzle, this.#organizationId, id, commits);
  }

  /**
   * Stores a landed change, once for its repository and head, and makes the errors pending again whose answer it can
   * correct. Registers the organization, which may be new here.
   */
  async recordLandedChange(change: LandedChangeRecord) {
    return recordLandedChange(this.#drizzle, this.#organizationId, change);
  }

  /** Stores which incidents an open pull request names. Registers the organization, which may be new here. */
  async recordFixPullRequest(event: FixPullRequest) {
    return recordFixPullRequest(this.#drizzle, this.#organizationId, event);
  }

  /** Matches those of the errors that need it. None starts once `signal` has aborted: the rest stay as they are. */
  async matchErrors(errorIds: readonly string[], signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await this.#matchEach(await findErrorsToMatch(this.#drizzle, this.#organizationId, errorIds), signal);
  }

  /** Matches the repository's errors that have no answer, `limit` at most. None starts once `signal` has aborted. */
  async matchPendingErrors(githubRepoId: number, limit: number, signal: AbortSignal): Promise<void> {
    await this.#matchEach(await findPendingErrors(this.#drizzle, this.#organizationId, githubRepoId, limit), signal);
  }

  /**
   * One at a time. `signal` does not stop a match under way. That takes milliseconds, unless it waits for a lock, and
   * the driver cancels a statement after 5 s. A match that fails does not hold up the others; the first failure is
   * thrown at the end.
   */
  async #matchEach(errorIds: readonly string[], signal: AbortSignal): Promise<void> {
    const failures: unknown[] = [];
    for (const id of errorIds) {
      if (signal.aborted) break;
      await matchError(this.#drizzle, this.#organizationId, id).catch((error: unknown) => failures.push(error));
    }
    if (failures.length > 0) throw failures[0];
  }

  /** The parentheses keep a raw `or` in `where` from widening the organization filter. */
  #own(table: TenantTable, where?: SQL): SQL {
    const own = eq(table.organizationId, this.#organizationId);
    return where === undefined ? own : sql`${own} and (${where})`;
  }
}

export type { OrganizationScope };
