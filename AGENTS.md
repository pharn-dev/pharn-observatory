# pharn-observatory

The observatory service: it takes production errors as metadata and matches them to the pull request that shipped them. pharn-api is its caller. Decisions are in [docs/decisions](docs/decisions/README.md); read them before you change the stack, the contract or a data rule.

## Commands

Without a global pnpm, write `corepack pnpm` in place of `pnpm`.

| Command                              | What it does                                               |
| ------------------------------------ | ---------------------------------------------------------- |
| `pnpm install`                       | Install the locked dependencies                            |
| `pnpm build`                         | Compile `src` to `dist`                                    |
| `pnpm lint`                          | ESLint, the module boundary included; a warning fails      |
| `pnpm format`                        | Rewrite files with Prettier                                |
| `pnpm format:check`                  | Fail on a file Prettier would change                       |
| `pnpm typecheck`                     | Check the types of `src`, `test` and the Vitest config     |
| `pnpm test`                          | Run the tests once                                         |
| `pnpm test:coverage`                 | Run the tests and write `coverage/lcov.info`               |
| `node scripts/check-action-pins.mjs` | Fail on a GitHub Action that is not pinned to a commit SHA |

Before you open a pull request, run build, lint, format:check, typecheck and test.

## CI

`.github/workflows/ci.yml` runs on every pull request and on every push to `main`, as two jobs:

- **Check and build:** `format:check`, `lint`, `typecheck` and `build`
- **Test and Pharn Guard:** `test:coverage`, then Pharn Guard

Pharn Guard fails a pull request that weakens a test, or whose changed lines in `src` are less than 80% covered (`.pharn/ci.yml`). On `main` it only reports.

To reproduce it, commit your work (Pharn Guard reads commits, not uncommitted edits), run the commands of both jobs, then:

```bash
git fetch origin main
npx pharn-guard@<version> check --base origin/main --test-integrity block
```

`<version>` is the one beside the `pharn-dev/pharn-guard` pin in `ci.yml`.

The job names are required checks: rename one only together with `.github/rulesets/main.json`.

## Module boundary

| Layer         | Holds                                                  | May import                  |
| ------------- | ------------------------------------------------------ | --------------------------- |
| `src/api`     | HTTP routes, caller verification, request validation   | `src/domain`, `src/storage` |
| `src/domain`  | The product's rules and types, with no input or output | itself only                 |
| `src/storage` | The database client, migrations and queries            | `src/domain`                |

- `pnpm lint` enforces the table for relative imports of every kind, and `test/layer-boundary.test.ts` tests that rule. An import in a layer is a package name or a relative path with `..` only at its start; the rule refuses any other spelling.
- The HTTP framework is used only in `src/api`, and the database library only in `src/storage`. Add the lint rule for each with the package.
- No layer imports a file directly under `src`, or one outside it. The same rule refuses both.

## Data rules

**Metadata only.** The service stores where an error happened and how often, never the content around it.

### Never stored

The service never stores and never logs, from any source:

- error message
- raw stack text
- variable values
- request path
- request query
- headers
- bodies
- cookies
- user ids
- session ids
- IP addresses
- host names
- environment values
- absolute paths
- source code
- source maps

This is the list of the product decision of 2026-12-06, upheld by decision D6 of 2026-12-14. `src/domain/never-stored.ts` holds the same list, and a test keeps the two equal. Storing any content, even as an opt-in, needs its own entry in `docs/decisions/` first.

### Organization

Every query filters by organization id. A storage function takes the organization id as an argument, and there is no read across organizations.

### pharn-app

This repository imports no pharn-app code and reads no pharn-app table. It has its own database, and what it needs from outside arrives through its own API. Code that moves here from pharn-app becomes this repository's own.

## Dependencies

- Every version is exact, with no `^` or `~`. `pnpm add` saves it that way (`pnpm-workspace.yaml`).
- TypeScript stays on 6.0.x until typescript-eslint supports a newer one. Then also remove its `ignore` entry in `.github/dependabot.yml`.
- pnpm fails the install when a dependency has an install script nobody reviewed. Read the script before you allow it.

## Repository rules

- All text is in English.
- Formatting belongs to Prettier. Add no formatting rule to ESLint.
- Add a line under Unreleased in `CHANGELOG.md` for a change a reader of the project would notice.
- Do not edit `scripts/check-action-pins.mjs` here: it stays identical to the copy in pharn-loop. The rulesets and security workflows in `.github` change only in a pull request about them.
