import { integer, text } from "drizzle-orm/pg-core";
import { tenantTable } from "../../../src/storage/schema/tenant-table.js";

/** A tenant table that exists only in the tests. */
export const testNotes = tenantTable("test_notes", {
  id: integer("id").generatedAlwaysAsIdentity().primaryKey(),
  note: text("note").notNull(),
});
