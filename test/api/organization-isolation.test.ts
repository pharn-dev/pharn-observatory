import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startIssuer, type Issuer } from "../../dev/issuer.js";
import { callerToken, requireOwnOrganization } from "../../src/api/auth.js";
import { toOrganizationId } from "../../src/domain/organization-id.js";
import { ddlToAdd } from "../storage/support/schema-ddl.js";
import { NO_DATABASE, SETUP_TIMEOUT } from "../storage/support/test-database.js";
import { testNotes } from "../storage/support/test-notes.js";
import { UNREACHABLE_URL } from "../support/silent-postgres.js";
import { createTestApi, testApi, type TestApi } from "./support/test-api.js";

let issuer: Issuer;
beforeAll(async () => {
  issuer = await startIssuer();
});
afterAll(() => issuer.close());

/** Routes that exist only here: one takes the organization from the token alone, the other also has it in the URL. */
function addNotes({ app, database }: TestApi): void {
  app
    .get("/notes", callerToken, async (c) =>
      c.json(await database.forOrganization(c.var.caller.organizationId).select(testNotes)),
    )
    .get("/organizations/:organizationId/notes", callerToken, async (c) => {
      requireOwnOrganization(c.var.caller, c.req.param("organizationId"));
      return c.json(await database.forOrganization(c.var.caller.organizationId).select(testNotes));
    });
}

const get = async (api: TestApi, path: string, organization: string) =>
  api.request(path, { headers: { Authorization: `Bearer ${await issuer.sign({ org_id: organization })}` } });

it("a token of one organization gets 403 for the URL of another, before any query", async () => {
  const api = testApi(UNREACHABLE_URL, issuer);
  addNotes(api);
  expect((await get(api, "/organizations/org_b/notes", "org_a")).status).toBe(403);
  await api.close();
});

describe.skipIf(NO_DATABASE)("a token of one organization, with a database", () => {
  let api: Awaited<ReturnType<typeof createTestApi>>;
  beforeAll(async () => {
    api = await createTestApi(issuer);
    addNotes(api);
    for (const statement of await ddlToAdd({ testNotes })) await api.testDatabase.client.unsafe(statement);
    for (const id of ["org_a", "org_b"]) {
      const scope = api.database.forOrganization(toOrganizationId(id));
      await scope.register();
      await scope.insert(testNotes, [{ note: `from ${id}` }]);
    }
  }, SETUP_TIMEOUT);
  afterAll(() => api.close());

  it("reads its own rows and none of another", async () => {
    for (const path of ["/notes", "/organizations/org_a/notes"]) {
      const response = await get(api, path, "org_a");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject([{ organizationId: "org_a", note: "from org_a" }]);
    }
    expect(await (await get(api, "/notes", "org_c")).json()).toEqual([]);
    expect((await get(api, "/organizations/org_b/notes", "org_a")).status).toBe(403);
  });
});
