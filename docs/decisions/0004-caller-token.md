# 0004: The caller token that pharn-api signs

- **Status:** accepted
- **Date:** 2026-12-23
- **Decided by:** the owner's delegate. The owner can overrule any point.
- **Issue:** CORE-1340. The signing side is CORE-1312, in pharn-api.

## Context

[0001](0001-service-stack-and-contract.md) says that pharn-api signs a short-lived JWT for each call and that this service verifies it. pharn-api has no token yet, so this entry fixes its shape for both sides.

## Decision: the token

pharn-api sends it as `Authorization: Bearer <token>`.

| Header | Value                             |
| ------ | --------------------------------- |
| `alg`  | `ES256`, and nothing else         |
| `typ`  | `caller+jwt`                      |
| `kid`  | Required: a key id of the key set |

| Claim         | Value                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------- |
| `iss`         | Exactly the string in `CALLER_ISSUER`; a trailing slash counts                                  |
| `aud`         | `observatory`, as one string: a list is refused, even one that holds it                         |
| `sub`         | The acting user's id. Required, then dropped: no handler sees it, and nothing stores or logs it |
| `org_id`      | One organization id: 1 to 64 letters, digits, `_` and `-`                                       |
| `permissions` | A list of names, which may be empty: that user's observatory permissions in that organization   |
| `iat`, `exp`  | Issue time and expiry, in seconds                                                               |

No other claim is read. The token must not carry a name or an email address.

**Lifetime:** pharn-api signs one token for each call, with `exp` = `iat` + 120 seconds. The service refuses a token more than 300 seconds after `iat`, whatever `exp` says. It tolerates a clock that is 10 seconds off.

In pharn-api, with `jose`:

```ts
const now = Math.floor(Date.now() / 1000);
await new SignJWT({ org_id: organizationId, permissions })
  .setProtectedHeader({ alg: "ES256", typ: "caller+jwt", kid })
  .setIssuer(issuer)
  .setAudience("observatory")
  .setSubject(userId)
  .setIssuedAt(now)
  .setExpirationTime(now + 120)
  .sign(privateKey);
```

## Decision: the key set

1. pharn-api serves a JWKS over `https`, without a redirect. Each key has `kty`, `crv`, `x`, `y`, a unique `kid`, `alg: "ES256"` and `use: "sig"`, and never `d`, the private part.
2. The service keeps it for 10 minutes. An unknown `kid` fetches it again, at most once in 30 seconds. A fetch may take 3 seconds, and after a failed one the next starts at least 1 second later.
3. **To rotate:** publish the new key at least 1 minute before the first token it signs, and remove the old one 5 minutes after its last token. The service can still accept a removed key for 10 minutes; a restart drops it at once.

## Decision: the answers

| Status | Body                          | When                                                              |
| ------ | ----------------------------- | ----------------------------------------------------------------- |
| 401    | `{ "error": "unauthorized" }` | No token, or one that is not valid                                |
| 403    | `{ "error": "forbidden" }`    | A valid token without the permission, or for another organization |
| 503    | `{ "error": "unavailable" }`  | The key set cannot be read, so the token may be fine: try again   |

The body never says more. The log line of the request has a code for the reason, and nothing from the token. For a wrong claim the code is the claim's name.

## Decision: development

`pnpm dev` and the tests run an issuer of their own (`dev/issuer.ts`). Its key is random, new at each start, and never leaves the process, so no key is in the repository. It signs with the string in `CALLER_ISSUER` and serves plain `http://`. The service accepts that only with `NODE_ENV=development`, and only on `127.0.0.1`, `localhost` or `[::1]`: on a network, keys in clear text could be replaced on the way. Without `NODE_ENV` the production rules hold, and the service does not start with an `http://` issuer or key set.

## Reasons

- **ES256 over EdDSA:** Workers and Node both have it in Web Crypto, and it has one name, where libraries write `EdDSA` or `Ed25519` for the other.
- **A `typ` of its own:** another token of the same issuer, such as the one for internal calls (CORE-1307), cannot pass as a caller token.
- **`kid` required:** without it, tokens would pass until the day a second key is published.
- **503 for the key set:** a 401 would tell pharn-api that its token is wrong when it is not.
- **No fixed development key:** anyone could sign with a key from a public repository, so one mistake in the settings would open the service.

## Consequences

- A token can be used again until it expires. The short lifetime is the limit; there is no list of used tokens.
- When pharn-api's key set is down for longer than the 10 minutes, every call with a token gets 503. `/health/ready` does not check the key set, because taking this service out of rotation would not help.
- Permission names are pharn-api's to define. A name that no route asks for is ignored.
