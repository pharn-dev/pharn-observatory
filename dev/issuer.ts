import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export interface Issuer {
  /** The `iss` of its tokens. */
  readonly url: string;
  readonly jwksUrl: string;
  /** A valid token for `org_test`, except for what the arguments replace. A claim set to undefined is left out. */
  sign(claims?: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
  /** The same for the token of pharn-api's own calls. */
  signInternal(claims?: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

const KEY_ID = "local";

/**
 * Stands in for pharn-api in development and tests: signs tokens as docs/decisions/0004-caller-token.md and
 * 0007-landed-changes.md say, and serves the key set. The key is made here, at each start, and never leaves this process. `issuer` is an http:// URL of this
 * machine: the tokens carry it exactly as it is written, and the server listens on its port. Without it, on a free one.
 */
export async function startIssuer(issuer?: string): Promise<Issuer> {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const publicJwk = { ...(await exportJWK(publicKey)), kid: KEY_ID, alg: "ES256", use: "sig" };

  const app = new Hono()
    .get("/.well-known/jwks.json", (c) => c.json({ keys: [publicJwk] }))
    .get("/token", async (c) => {
      const organization = c.req.query("organization");
      const permissions = c.req.queries("permission") ?? [];
      const claims = organization === undefined ? {} : { org_id: organization };
      return c.text(await (c.req.query("internal") ? signInternal(claims) : sign({ ...claims, permissions })));
    });
  const listener = getRequestListener(app.fetch);
  const server = createServer((request, response) => void listener(request, response));
  const address = new URL(issuer ?? "http://127.0.0.1:0");
  // `localhost` can mean 127.0.0.1 and ::1. `fetch` tries both, so one is enough.
  server.listen(Number(address.port || 80), address.hostname === "[::1]" ? "::1" : "127.0.0.1");
  await once(server, "listening");
  address.port = String((server.address() as AddressInfo).port);
  const url = issuer ?? address.origin;

  function sign(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const valid = { iss: url, aud: "observatory", sub: "user_test", org_id: "org_test", permissions: [] };
    return new SignJWT({ ...valid, iat: now, exp: now + 300, ...claims })
      .setProtectedHeader({ alg: "ES256", typ: "caller+jwt", kid: KEY_ID, ...header })
      .sign(privateKey);
  }

  const signInternal: Issuer["signInternal"] = (claims, header) =>
    sign({ sub: undefined, permissions: undefined, ...claims }, { typ: "internal+jwt", ...header });

  return {
    url,
    jwksUrl: new URL("/.well-known/jwks.json", address).href,
    sign,
    signInternal,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
