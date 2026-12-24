import { integer, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { tenantTable } from "./tenant-table.js";

/** How many requests the intake let through, for its limits. One row for each key, and one for the organization. */
export const intakeCounters = tenantTable(
  "intake_counters",
  {
    /** The id of a key, or `organization`. */
    scope: text("scope").notNull(),
    /** The start of the minute that `count` is for. `previous` is the count of the minute before it. */
    minute: timestamp("minute", { withTimezone: true }).notNull(),
    count: integer("count").notNull(),
    previous: integer("previous").notNull(),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.scope] })],
);
