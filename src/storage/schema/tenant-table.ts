import type { BuildExtraConfigColumns } from "drizzle-orm";
import {
  index,
  pgTable,
  text,
  type AnyPgColumn,
  type PgColumnBuilderBase,
  type PgTable,
  type PgTableExtraConfigValue,
} from "drizzle-orm/pg-core";
import type { OrganizationId } from "../../domain/organization-id.js";
import { organizations } from "./organizations.js";

/** A table whose rows each belong to one organization. */
export type TenantTable = PgTable & { readonly organizationId: AnyPgColumn<{ data: OrganizationId; notNull: true }> };

const organizationId = () =>
  text("organization_id")
    .$type<OrganizationId>()
    .notNull()
    .references(() => organizations.id);

type OrganizationColumn = { organizationId: ReturnType<typeof organizationId> };

/** Defines a tenant table: `columns` plus a non-null, indexed organization id, and row level security with no policy. */
export function tenantTable<TName extends string, TColumns extends Record<string, PgColumnBuilderBase>>(
  name: TName,
  columns: TColumns & { organizationId?: never },
  extras: (
    table: BuildExtraConfigColumns<TName, OrganizationColumn & TColumns, "pg">,
  ) => PgTableExtraConfigValue[] = () => [],
) {
  const all: OrganizationColumn & TColumns = { organizationId: organizationId(), ...columns };
  return pgTable(name, all, (table) => [
    index(`${name}_organization_id_idx`).on(table.organizationId),
    ...extras(table),
  ]).enableRLS();
}
