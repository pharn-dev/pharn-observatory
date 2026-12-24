import { check, pgTable, text } from "drizzle-orm/pg-core";
import type { OrganizationId } from "../../domain/organization-id.js";
import { PLAN_IDS, type PlanId } from "../../domain/plans.js";
import { oneOf } from "./one-of.js";

/**
 * The organizations this service has rows for. Names and email addresses stay in pharn-api. The plan decides how long
 * errors are kept. `free` keeps them the shortest, and holds until pharn-api sends another.
 */
export const organizations = pgTable(
  "organizations",
  {
    id: text("id").$type<OrganizationId>().primaryKey(),
    planId: text("plan_id").$type<PlanId>().notNull().default("free"),
  },
  (table) => [check("organizations_plan_id_check", oneOf(table.planId, PLAN_IDS))],
).enableRLS();
