# API layer

HTTP routes, caller verification and request validation. `app.ts` registers every route, and each one starts with a declaration of `auth.ts` that says who may call it. May import `src/domain` and `src/storage`; see the module boundary in [AGENTS.md](../../AGENTS.md#module-boundary).
