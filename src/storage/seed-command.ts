import { eq } from "drizzle-orm";
import { toOrganizationId } from "../domain/organization-id.js";
import { runOnDatabase, type Print } from "./command.js";
import { Database } from "./database.js";
import { projects } from "./schema/projects.js";

const ORGANIZATION = "org_test";
const PROJECT = "project_test";

/** Runs `pnpm db:seed`: one organization with one project, both made up. A second run changes nothing. */
export async function runSeedCommand(url: string | undefined, print: Print, env?: NodeJS.ProcessEnv): Promise<number> {
  const seed = async (databaseUrl: string) => {
    const database = new Database(databaseUrl);
    try {
      const organization = database.forOrganization(toOrganizationId(ORGANIZATION));
      await organization.register();
      const existing = await organization.select(projects, eq(projects.id, PROJECT));
      if (existing.length === 0) await organization.insert(projects, [{ id: PROJECT }]);
    } finally {
      await database.close();
    }
    print(`The database has the organization ${ORGANIZATION} with the project ${PROJECT}.`);
    return 0;
  };
  return runOnDatabase(url, print, seed, env);
}
