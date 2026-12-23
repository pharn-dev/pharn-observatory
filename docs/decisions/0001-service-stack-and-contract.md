# 0001: Service stack and the contract with pharn-api

- **Status:** accepted
- **Date:** 2026-12-23
- **Decided by:** the owner's delegate, who confirmed every recommendation of CORE-1302. The owner can overrule any point.
- **Issue:** CORE-1302

## Context

pharn-observatory is a service of its own, outside pharn-app. Before the first code, it needs a stack, a data store and a stated line between it and pharn-api, the service that owns users, permissions and billing.

## Decision: stack

1. **Language and runtime:** TypeScript in strict mode on Node 24.
2. **Package manager:** pnpm through corepack, at an exact pinned version.
3. **Tests:** Vitest, with lcov coverage that Pharn Guard reads.
4. **Lint and format:** ESLint with typescript-eslint, plus Prettier. ESLint has no formatting rules.
5. **HTTP framework:** Hono.
6. **Migrations and data access:** Drizzle, with migration files in this repository. Local and CI databases start with the Supabase CLI.
7. **Data store:** the service's own Postgres, in its own Supabase project in eu-west-1. It shares no database with pharn-app or pharn-api.
8. **Hosted logs:** Axiom on EU Central 1. Better Stack if a free Axiom organization cannot use that region by default. The never-stored list applies to logs too.
9. **Hosting:** ECS Fargate in eu-west-1. The first deployment comes later (CORE-927).

## Decision: contract

1. **Caller identity:** there is no user login here. pharn-api signs a short-lived JWT for each call, with the audience `observatory`, one organization id, the acting user id and that user's permissions. The service verifies the signature, audience, expiry and issuer, and takes the public keys from pharn-api's key set URL.
2. **Tenancy:** the service filters every read by the organization in the token. It stores no email address and no name.
3. **Ingest keys:** this service owns them, because it is the one that checks them.
4. **Landed changes:** pharn-api pushes one metadata record for each landed change. The service keeps its own copy for the match.
5. **Plans:** pharn-api pushes an organization's effective plan id when it changes.
6. **Erasure:** pharn-api calls a delete endpoint, for an organization or for a repository.
7. **Decision log:** decisions about this service are recorded in `docs/decisions/` in this repository.

## Reasons

- **Node 24 over Bun:** pharn-guard and pharn-loop run on it, and the Pharn production agent needs V8, so the service can later observe itself.
- **Hono over Elysia:** pharn-api uses Hono, and it runs on Node and Bun. Elysia is built for Bun first.
- **ESLint with Prettier over Biome:** Prettier was the owner's requirement, and pharn-app has the same pair.
- **No user login:** a second user store would hold email addresses and names, which this service must not store.
- **Landed changes pushed, not pulled:** a pull would make the match depend on pharn-api being up.

## Consequences

- Each package arrives with the task that needs it: Drizzle with CORE-1337, Hono with CORE-1338, caller verification with CORE-1340, hosted logs with CORE-1341.
- pharn-api and this service run in different clouds, so every call between them needs a timeout.
- Code moved from pharn-app cannot read pharn-app tables. It works on the pushed records.
