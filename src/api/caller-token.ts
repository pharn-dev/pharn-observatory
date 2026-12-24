import { createRemoteJWKSet, customFetch, errors, jwtVerify, type JWTVerifyGetKey, type JWTVerifyOptions } from "jose";
import { z } from "zod";
import { toOrganizationId, type OrganizationId } from "../domain/organization-id.js";
import { Refusal } from "./refusal.js";

/** Whom a verified token speaks for. The user id is left out: nothing here needs it, and it is never stored or logged. */
export interface Caller {
  readonly organizationId: OrganizationId;
  readonly permissions: ReadonlySet<string>;
}

/** Rejects with a `Refusal`: 401 for a token that is not valid, 503 when the key set cannot be read. */
export type VerifyCaller = (token: string) => Promise<Caller>;

/** The token of docs/decisions/0004-caller-token.md. Times are in seconds. */
const TOKEN = {
  algorithms: ["ES256"],
  typ: "caller+jwt",
  audience: "observatory",
  // jose checks `exp` only when it is there. `maxTokenAge` requires `iat`, and limits the lifetime whatever `exp` says.
  requiredClaims: ["exp"],
  maxTokenAge: 300,
  clockTolerance: 10,
} satisfies JWTVerifyOptions;

const CLAIMS = z.object({
  // jose also takes a list that holds the audience.
  aud: z.literal(TOKEN.audience),
  sub: z.string().min(1),
  org_id: z.string().transform((value, context) => {
    try {
      return toOrganizationId(value);
    } catch {
      context.addIssue("not an organization id");
      return z.NEVER;
    }
  }),
  permissions: z.array(z.string()),
});

/** In milliseconds. An unknown key id fetches the key set again, but not within the cooldown of the last fetch. */
const KEY_SET = { timeoutDuration: 3000, cacheMaxAge: 600_000, cooldownDuration: 30_000 };

/**
 * The cooldown starts only after a fetch that worked. While the key set is down, this alone keeps calls with made-up
 * tokens from each sending a request to it.
 */
const FETCH_INTERVAL_MS = 1000;

/** `fetch`, except that it fails at once within the interval after its last start. */
function spacedFetch(): typeof fetch {
  let next = 0;
  return async (url, init) => {
    const now = performance.now();
    if (now < next) throw Object.assign(new Error("The key set was asked for a moment ago"), { code: "KEY_SET_WAIT" });
    next = now + FETCH_INTERVAL_MS;
    return fetch(url, init);
  };
}

/** Verifies tokens of one issuer with the public keys at `jwksUrl`, which are fetched on first use and cached. */
export function createCallerVerifier(issuer: string, jwksUrl: string): VerifyCaller {
  const keySet = createRemoteJWKSet(new URL(jwksUrl), { ...KEY_SET, [customFetch]: spacedFetch() });

  const findKey: JWTVerifyGetKey = async (header, token) => {
    // Without an id, jose would take the only key of the set, until the day a second one is published.
    if (typeof header.kid !== "string") throw new errors.JWKSNoMatchingKey();
    try {
      return await keySet(header, token);
    } catch (error) {
      if (error instanceof errors.JWKSNoMatchingKey) throw error;
      throw new Refusal(503, { cause: error });
    }
  };

  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, findKey, { ...TOKEN, issuer });
      const claims = CLAIMS.safeParse(payload);
      // The name of the first claim that fails, as in CLAIMS: never its value.
      if (!claims.success) throw new Refusal(401, { code: String(claims.error.issues[0]?.path[0]) });
      const { org_id: organizationId, permissions } = claims.data;
      return { organizationId, permissions: new Set(permissions) };
    } catch (error) {
      if (error instanceof Refusal) throw error;
      // The claim's name is one of those checked above, never text of the token.
      if (error instanceof errors.JWTClaimValidationFailed) throw new Refusal(401, { code: error.claim });
      throw new Refusal(401, { cause: error });
    }
  };
}
