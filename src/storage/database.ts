import { eq, sql, type SQL } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { OrganizationId } from "../domain/organization-id.js";
import { organizations } from "./schema/organizations.js";
import type { TenantTable } from "./schema/tenant-table.js";

export type Row<T extends TenantTable> = T["$inferSelect"];
export type NewRow<T extends TenantTable> = Omit<T["$inferInsert"], "organizationId">;

/** The service's database. It runs no query itself: each one goes through `forOrganization`. */
export class Database {
  readonly #client: postgres.Sql;
  readonly #drizzle: PostgresJsDatabase;

  constructor(url: string) {
    this.#client = postgres(url);
    this.#drizzle = drizzle(this.#client);
  }

  forOrganization(organizationId: OrganizationId): OrganizationScope {
    return new OrganizationScope(this.#drizzle, organizationId);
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
