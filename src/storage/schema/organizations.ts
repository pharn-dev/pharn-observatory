import { pgTable, text } from "drizzle-orm/pg-core";
import type { OrganizationId } from "../../domain/organization-id.js";

/** The organizations this service has rows for. The id only: names and email addresses stay in pharn-api. */
export const organizations = pgTable("organizations", {
  id: text("id").$type<OrganizationId>().primaryKey(),
}).enableRLS();
