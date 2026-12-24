import { once } from "node:events";
import { eq, sql, type SQL } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { OrganizationId } from "../domain/organization-id.js";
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

/** The service's database. Each query goes through `forOrganization`; only `ping`, which reads no table, does not. */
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
    });
    this.#drizzle = drizzle(this.#client);
  }

  forOrganization(organizationId: OrganizationId): OrganizationScope {
    return new OrganizationScope(this.#drizzle, organizationId);
  }

  /** Resolves when the database answers a query, and rejects when it has not within `timeoutMs`. */
  async ping(timeoutMs: number): Promise<void> {
    const signal = AbortSignal.timeout(timeoutMs);
    // The signal alone sets no limit: the driver waits for a silent server to confirm the cancel.
    const timeout = once(signal, "abort").then(() => {
      signal.throwIfAborted();
    });
    await Promise.race([this.#client`select 1`.signal(signal), timeout]);
  }

  async close(): Promise<void> {
    await this.#client.end({ timeout: 5 });
  }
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

  /** The parentheses keep a raw `or` in `where` from widening the organization filter. */
  #own(table: TenantTable, where?: SQL): SQL {
    const own = eq(table.organizationId, this.#organizationId);
    return where === undefined ? own : sql`${own} and (${where})`;
  }
}

export type { OrganizationScope };
