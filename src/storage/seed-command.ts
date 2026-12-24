import { readFile } from "node:fs/promises";
import { z } from "zod";
import { toOrganizationId } from "../domain/organization-id.js";
import { fieldCode, LANDED_CHANGE } from "../domain/production-errors/landed-change.js";
import { runOnDatabase, type Print } from "./command.js";
import { Database } from "./database.js";
import { projects } from "./schema/projects.js";

const ORGANIZATION = "org_test";
const PROJECT = "project_test";

/** As many as the endpoint matches for one change, without its limit of time. */
const MAX_MATCHES = 100;

/**
 * Runs `pnpm db:seed [file]`: one organization with one project, both made up. `file` is a JSON list of landed changes,
 * each as `POST /v1/landed-changes` takes it, for that organization. A second run changes nothing.
 */
export async function runSeedCommand(
  url: string | undefined,
  print: Print,
  env?: NodeJS.ProcessEnv,
  file?: string,
): Promise<number> {
  const seed = async (databaseUrl: string) => {
    const changes = file === undefined ? [] : await readChanges(file, print);
    if (changes === undefined) return 1;
    const database = new Database(databaseUrl);
    try {
      const organization = database.forOrganization(toOrganizationId(ORGANIZATION));
      await organization.register();
      await organization.insertMissing(projects, { id: PROJECT });
      for (const change of changes) {
        await organization.recordLandedChange(change);
        await organization.matchPendingErrors(change.githubRepoId, MAX_MATCHES, new AbortController().signal);
      }
    } finally {
      await database.close();
    }
    print(`The database has the organization ${ORGANIZATION} with the project ${PROJECT}.`);
    if (file !== undefined) print(`It has the ${String(changes.length)} landed changes of the file.`);
    return 0;
  };
  return runOnDatabase(url, print, seed, env);
}

/** The changes of a file, or undefined when one of them is not valid. Then none is stored. */
async function readChanges(file: string, print: Print) {
  let list: unknown[];
  try {
    list = z.array(z.unknown()).parse(JSON.parse(await readFile(file, "utf8")));
  } catch {
    print("The file cannot be read, or it is not a JSON list.");
    return undefined;
  }
  const results = list.map((change) => LANDED_CHANGE.safeParse(change));
  for (const [index, { error }] of results.entries()) {
    if (error) print(`Change ${String(index + 1)} of the file is not valid: ${fieldCode(error)}.`);
  }
  return results.every(({ success }) => success) ? results.flatMap(({ data }) => data ?? []) : undefined;
}
