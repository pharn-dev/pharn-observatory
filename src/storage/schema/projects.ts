import { primaryKey, text } from "drizzle-orm/pg-core";
import { tenantTable } from "./tenant-table.js";

/**
 * The projects of each organization. The id only: names stay in pharn-api. The key holds the organization, so that one
 * organization can neither take nor detect a project id of another.
 */
export const projects = tenantTable("projects", { id: text("id").notNull() }, (table) => [
  primaryKey({ columns: [table.organizationId, table.id] }),
]);
