import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { generateIngestKey, KEY_ENVIRONMENTS, MAX_LIVE_KEYS } from "../domain/ingest-key.js";
import type { Database } from "../storage/database.js";
import { callerToken, requirePermission, type CallerEnv } from "./auth.js";
import { Refusal } from "./refusal.js";

const MAX_LISTED = 200;

const NEW_KEY = z.strictObject({ githubRepoId: z.int().positive(), environment: z.enum(KEY_ENVIRONMENTS) });

const badBody = () => new Refusal(400, { code: "BODY" });

const limitBody = bodyLimit({
  maxSize: 1024,
  onError: () => {
    throw badBody();
  },
});

/**
 * The ingest keys of the caller's organization, for the key page of pharn-api. Before pharn-api asks for a key, it checks
 * that the repository belongs to the organization: this service has no list of repositories.
 */
export function ingestKeyRoutes(database: Database): Hono<CallerEnv> {
  const mayManage = requirePermission("ingest:manage");
  return new Hono<CallerEnv>()
    .get("/", callerToken, mayManage, async (c) =>
      c.json({ keys: await database.forOrganization(c.var.caller.organizationId).listIngestKeys(MAX_LISTED) }),
    )
    .post("/", callerToken, mayManage, limitBody, async (c) => {
      const body = NEW_KEY.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) throw badBody();
      const { key, ...stored } = generateIngestKey();
      const scope = database.forOrganization(c.var.caller.organizationId);
      const id = await scope.createIngestKey({ ...stored, ...body.data }, MAX_LIVE_KEYS);
      if (id === undefined) throw new Refusal(409, { code: "KEY_COUNT" });
      // The only answer that ever has the key.
      c.header("Cache-Control", "no-store");
      return c.json({ id, key, visiblePrefix: stored.visiblePrefix }, 201);
    })
    .post("/:keyId/revoke", callerToken, mayManage, async (c) => {
      const id = c.req.param("keyId");
      const scope = database.forOrganization(c.var.caller.organizationId);
      const revoked = z.uuid().safeParse(id).success && (await scope.revokeIngestKey(id));
      if (!revoked) throw new Refusal(404, { code: "INGEST_KEY" });
      return c.body(null, 204);
    });
}
