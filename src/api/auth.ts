import type { Env, Hono, MiddlewareHandler } from "hono";
import type { IngestKeyOwner } from "../storage/ingest-keys.js";
import type { Caller, InternalCaller, TokenVerifiers } from "./caller-token.js";
import type { AdmitKey } from "./ingest-key.js";
import { Refusal } from "./refusal.js";

export type CallerEnv = { Variables: Pick<TokenVerifiers, "verifyCaller"> & { caller: Caller } };
export type InternalEnv = { Variables: Pick<TokenVerifiers, "verifyInternal"> & { internal: InternalCaller } };
export type IngestKeyEnv = { Variables: { admitKey: AdmitKey; ingestKey: IngestKeyOwner } };

const declarations = new WeakSet<object>();

function declaration<E extends Env>(handler: MiddlewareHandler<E>): MiddlewareHandler<E> {
  declarations.add(handler);
  return handler;
}

/** Declares a route that anyone may call. Only the health endpoints are. */
export const publicRoute = declaration(async (_c, next) => {
  await next();
});

function bearerToken(authorization: string | undefined): string {
  const token = /^Bearer (\S+)$/i.exec(authorization ?? "")?.[1];
  if (token === undefined) throw new Refusal(401, { code: "NO_TOKEN" });
  return token;
}

/** Declares a route that needs a caller token. Its handler finds the verified caller in `c.var.caller`. */
export const callerToken: MiddlewareHandler<CallerEnv> = declaration(async (c, next) => {
  c.set("caller", await c.var.verifyCaller(bearerToken(c.req.header("Authorization"))));
  await next();
});

/**
 * Declares a route for an SDK's ingest key, and holds it to the limits before the body is read. Its handler finds the
 * organization, the repository and the environment of the key in `c.var.ingestKey`: nothing in the request may name them.
 */
export const ingestKey: MiddlewareHandler<IngestKeyEnv> = declaration(async (c, next) => {
  c.set("ingestKey", await c.var.admitKey(c.req.header("Authorization")));
  await next();
});

/**
 * Declares a route for calls that pharn-api makes on its own, for no user. Its handler finds the organization of the
 * verified internal token in `c.var.internal`.
 */
export const internal: MiddlewareHandler<InternalEnv> = declaration(async (c, next) => {
  c.set("internal", await c.var.verifyInternal(bearerToken(c.req.header("Authorization"))));
  await next();
});

/** Gives `callerToken`, `internal` and `ingestKey` their checks. */
export function provideChecks(
  { verifyCaller, verifyInternal }: TokenVerifiers,
  admitKey: AdmitKey,
): MiddlewareHandler<{ Variables: TokenVerifiers & Pick<IngestKeyEnv["Variables"], "admitKey"> }> {
  return async (c, next) => {
    c.set("verifyCaller", verifyCaller);
    c.set("verifyInternal", verifyInternal);
    c.set("admitKey", admitKey);
    await next();
  };
}

/** Goes after `callerToken`, and answers 403 to a caller without the permission. */
export function requirePermission(permission: string): MiddlewareHandler<CallerEnv> {
  return async (c, next) => {
    if (!c.var.caller.permissions.has(permission)) throw new Refusal(403, { code: "PERMISSION" });
    await next();
  };
}

/** Answers 403 unless `organizationId`, from the URL or the body, is the caller's own. */
export function requireOwnOrganization(caller: Caller, organizationId: unknown): void {
  if (organizationId !== caller.organizationId) throw new Refusal(403, { code: "ORGANIZATION" });
}

/**
 * Throws unless each route starts with its one declaration. `middleware` is what the app runs before every route: Hono
 * keeps it in the same list as the routes.
 */
export function requireDeclarations(app: Hono, middleware: readonly MiddlewareHandler[]): void {
  const known = new Set<unknown>(middleware);
  const handlers = app.routes.filter(({ handler }) => !known.has(handler));
  for (const [route, chain] of Map.groupBy(handlers, ({ method, path }) => `${method} ${path}`)) {
    const declared = chain.map(({ handler }) => declarations.has(handler));
    if (declared.indexOf(true) !== 0 || declared.lastIndexOf(true) !== 0) {
      throw new Error(`${route} must start with its one auth declaration (AGENTS.md, Server).`);
    }
  }
}
