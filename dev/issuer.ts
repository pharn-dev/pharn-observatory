import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export interface Issuer {
  readonly url: string;
  readonly jwksUrl: string;
  /** A valid token for `org_test`, except for what the arguments replace. A claim set to undefined is left out. */
  sign(claims?: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

const KEY_ID = "local";

/**
 * Stands in for pharn-api in development and tests: signs tokens as docs/decisions/0004-caller-token.md says, and serves
 * the key set. The key is made here, at each start, and never leaves this process. Port 0 takes any free port.
 */
export async function startIssuer(port = 0): Promise<Issuer> {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const publicJwk = { ...(await exportJWK(publicKey)), kid: KEY_ID, alg: "ES256", use: "sig" };

  const app = new Hono()
    .get("/.well-known/jwks.json", (c) => c.json({ keys: [publicJwk] }))
    .get("/token", async (c) => {
      const organization = c.req.query("organization");
      const permissions = c.req.queries("permission") ?? [];
      return c.text(await sign({ ...(organization !== undefined && { org_id: organization }), permissions }));
    });
  const listener = getRequestListener(app.fetch);
  const server = createServer((request, response) => void listener(request, response));
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

  function sign(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const valid = { iss: url, aud: "observatory", sub: "user_test", org_id: "org_test", permissions: [] };
    return new SignJWT({ ...valid, iat: now, exp: now + 300, ...claims })
      .setProtectedHeader({ alg: "ES256", typ: "caller+jwt", kid: KEY_ID, ...header })
      .sign(privateKey);
  }

  return {
    url,
    jwksUrl: `${url}/.well-known/jwks.json`,
    sign,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
