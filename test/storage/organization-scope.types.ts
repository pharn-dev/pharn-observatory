import { pgTable, text } from "drizzle-orm/pg-core";
import type { OrganizationId } from "../../src/domain/organization-id.js";
import type { Database } from "../../src/storage/database.js";
import { organizations } from "../../src/storage/schema/organizations.js";
import { tenantTable } from "../../src/storage/schema/tenant-table.js";
import { testNotes } from "./support/test-notes.js";

/**
 * Never called: `pnpm typecheck` is the test. Each line under a `@ts-expect-error` is a query without its organization,
 * and the check fails as soon as one of them compiles.
 */
export async function refusedByTheCompiler(database: Database, id: OrganizationId): Promise<void> {
  const scope = database.forOrganization(id);
  const plain = pgTable("plain", { note: text("note") });
  const nullable = pgTable("nullable", { organizationId: text("organization_id").$type<OrganizationId>() });

  // @ts-expect-error an organization id comes from toOrganizationId
  database.forOrganization("org_a");
  // @ts-expect-error an organization id is required
  database.forOrganization();
  // @ts-expect-error the database runs no query of its own
  void database.select;
  // @ts-expect-error the one query without an organization takes the hash of a key, never another text
  await database.admitIngestKey("org_a", { key: 1, organization: 1 }, 1);
  // @ts-expect-error not a tenant table
  await scope.select(organizations);
  // @ts-expect-error not a tenant table
  await scope.select(plain);
  // @ts-expect-error its organization id can be null
  await scope.delete(nullable);
  // @ts-expect-error the scope sets the organization id
  await scope.insert(testNotes, [{ note: "x", organizationId: id }]);
  // @ts-expect-error the scope sets the organization id
  await scope.update(testNotes, { organizationId: id });
  // @ts-expect-error no such column
  await scope.insert(testNotes, [{ note: "x", other: 1 }]);
  // @ts-expect-error a column is missing
  await scope.insert(testNotes, [{}]);
  // @ts-expect-error tenantTable adds the organization id
  tenantTable("own_id", { organizationId: text("organization_id") });
}
