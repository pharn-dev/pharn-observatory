import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import * as schema from "../../../src/storage/schema/index.js";

type Tables = Record<string, unknown>;

/** The statements that take a database from the tables `from` to the tables `to`. */
export async function ddl(from: Tables, to: Tables): Promise<string[]> {
  return generateMigration(generateDrizzleJson(from), generateDrizzleJson(to));
}

/** The statements that add tables which exist only in a test to the service's own. */
export async function ddlToAdd(tables: Tables): Promise<string[]> {
  return ddl(schema, { ...schema, ...tables });
}
