import { createRemoteJWKSet, customFetch, errors, jwtVerify, type JWTVerifyGetKey, type JWTVerifyOptions } from "jose";
import { z } from "zod";
import { toOrganizationId, type OrganizationId } from "../domain/organization-id.js";
import { Refusal } from "./refusal.js";

/** Whom a verified token speaks for. The user id is left out: nothing here needs it, and it is never stored or logged. */
export interface Caller {
  readonly organizationId: OrganizationId;
  readonly permissions: ReadonlySet<string>;
}

/** pharn-api itself, which acts for one organization and for no user, so it has no permissions. */
export type InternalCaller = Pick<Caller, "organizationId">;

/** Both reject with a `Refusal`: 401 for a token that is not valid, 503 when the key set cannot be read. */
export type VerifyCaller = (token: string) => Promise<Caller>;
export type VerifyInternal = (token: string) => Promise<InternalCaller>;

export interface TokenVerifiers {
  readonly verifyCaller: VerifyCaller;
  readonly verifyInternal: VerifyInternal;
}

/** The token of docs/decisions/0004-caller-token.md. Times are in seconds. */
const TOKEN = {
  algorithms: ["ES256"],
  audience: "observatory",
  // jose checks `exp` only when it is there. `maxTokenAge` requires `iat`, and limits the lifetime whatever `exp` says.
  requiredClaims: ["exp"],
  maxTokenAge: 300,
  clockTolerance: 10,
} satisfies JWTVerifyOptions;

/** What keeps each kind of token from passing as the other. */
const CALLER_TYPE = "caller+jwt";
const INTERNAL_TYPE = "internal+jwt";

/** docs/decisions/0007-landed-changes.md: the claims of the caller token that are not about a user. */
const INTERNAL_CLAIMS = z.object({
  // jose also takes a list that holds the audience.
  aud: z.literal(TOKEN.audience),
  org_id: z.string().transform((value, context) => {
    try {
      return toOrganizationId(value);
    } catch {
      context.addIssue("not an organization id");
      return z.NEVER;
    }
  }),
});

const CALLER_CLAIMS = INTERNAL_CLAIMS.extend({ sub: z.string().min(1), permissions: z.array(z.string()) });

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
export function createTokenVerifiers(issuer: string, jwksUrl: string): TokenVerifiers {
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

  async function verify<T>(token: string, typ: string, schema: z.ZodType<T>): Promise<T> {
    try {
      const { payload } = await jwtVerify(token, findKey, { ...TOKEN, typ, issuer });
      const claims = schema.safeParse(payload);
      // The name of the first claim that fails, as in the schema: never its value.
      if (!claims.success) throw new Refusal(401, { code: String(claims.error.issues[0]?.path[0]) });
      return claims.data;
    } catch (error) {
      if (error instanceof Refusal) throw error;
      // The claim's name is one of those checked above, never text of the token.
      if (error instanceof errors.JWTClaimValidationFailed) throw new Refusal(401, { code: error.claim });
      throw new Refusal(401, { cause: error });
    }
  }

  return {
    async verifyCaller(token) {
      const { org_id: organizationId, permissions } = await verify(token, CALLER_TYPE, CALLER_CLAIMS);
      return { organizationId, permissions: new Set(permissions) };
    },
    async verifyInternal(token) {
      const { org_id: organizationId } = await verify(token, INTERNAL_TYPE, INTERNAL_CLAIMS);
      return { organizationId };
    },
  };
}
