import path from "node:path";
import js from "@eslint/js";
import prettier from "eslint-config-prettier/flat";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

const SRC = path.join(import.meta.dirname, "src");

/** The table of AGENTS.md, "Module boundary": the layers a file in each layer may import. */
const MAY_IMPORT = {
  api: ["api", "domain", "storage"],
  domain: ["domain"],
  storage: ["storage", "domain"],
};

/** For the two rules that keep a route from making an organization id of its own. */
const TAKE_THE_CALLER =
  "Only caller-token.ts makes a caller. Take it from c.var.caller or c.var.internal (AGENTS.md, Server).";

/** Where src may use a package. A package that is not listed here has no rule. */
const PACKAGE_RULES = [
  {
    // What opens a connection. A second connection could run a query without an organization id.
    names: /^(?:postgres|drizzle-orm\/postgres-js)(?:\/|$)/,
    files: ["storage/database.ts", "storage/migrations.ts"],
    messageId: "connection",
  },
  { names: /^(?:drizzle-orm|drizzle-kit)(?:\/|$)/, files: ["storage/"], messageId: "database" },
  // Both can also read a token without verifying it. hono's comes before the rule for the rest of hono: the first counts.
  { names: /^jose(?:\/|$)/, files: ["api/caller-token.ts"], messageId: "token" },
  { names: /^hono\/(?:bearer-auth|jwk|jwt|utils\/jwt)(?:\/|$)/, files: [], messageId: "token" },
  { names: /^(?:hono|@hono\/[\w.-]+)(?:\/|$)/, files: ["api/"], messageId: "http" },
];

/**
 * A package, a Node built-in, or a relative path with ".." only at its start. Node and TypeScript can read any other
 * spelling (an absolute path, a URL, an escape, a query) differently, so the rule refuses it.
 */
const PLAIN_IMPORT = /^(?:node:|\.\/|(?:\.\.\/)+)?[\w@-][\w@.-]*(?:\/[\w@-][\w@.-]*)*$/;

/** The path of a file from src, such as api/app.ts. */
const inSrc = (file) => path.relative(SRC, file).split(path.sep).join("/");

/**
 * Resolves every relative import of a file in a layer and refuses a target outside the layers it may import, a file
 * directly under src included, and every package outside the files that may use it. In src/api it also refuses the
 * module that makes organization ids. It is a rule of its own because ESLint keeps only the last options given for a
 * rule: a second use of no-restricted-imports, such as one for a package, would switch the boundary off.
 */
const moduleBoundary = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      denied: "src/{{layer}} may import only {{allowed}} (AGENTS.md, Module boundary).",
      unclear: "Write a package name or a relative path with .. only at its start, as a plain string (AGENTS.md).",
      database: "Only src/storage may use the database library (AGENTS.md, Module boundary).",
      http: "Only src/api may use the HTTP framework (AGENTS.md, Module boundary).",
      token: "Only caller-token.ts reads tokens, with jose. Take the caller from c.var.caller (AGENTS.md, Server).",
      organization: TAKE_THE_CALLER,
      connection: "Only database.ts and migrations.ts connect. Query through Database.forOrganization (AGENTS.md).",
    },
  },
  create(context) {
    const file = inSrc(context.filename);
    const [layer] = file.split("/");
    // A file directly under src belongs to no layer: only the package rules hold for it.
    const allowed = Object.hasOwn(MAY_IMPORT, layer) ? MAY_IMPORT[layer] : undefined;

    function check(node, source) {
      if (!source) return;
      if (typeof source.value !== "string" || !PLAIN_IMPORT.test(source.value)) {
        context.report({ node, messageId: "unclear" });
        return;
      }
      if (!/^\.{1,2}(?:\/|$)/.test(source.value)) {
        const rule = PACKAGE_RULES.find(({ names }) => names.test(source.value));
        if (
          rule &&
          !rule.files.some(
            (allowedFile) => file === allowedFile || (allowedFile.endsWith("/") && file.startsWith(allowedFile)),
          )
        ) {
          context.report({ node, messageId: rule.messageId });
        }
        return;
      }
      if (!allowed) return;
      const target = inSrc(path.resolve(path.dirname(context.filename), source.value));
      const [targetLayer] = target.split("/");
      if (!allowed.includes(targetLayer)) {
        const data = { layer, allowed: allowed.map((name) => `src/${name}`).join(", ") };
        context.report({ node, messageId: "denied", data });
      } else if (
        layer === "api" &&
        file !== "api/caller-token.ts" &&
        // tsc takes .ts as well, and writes .js. The whole module, because its type is enough for an assertion.
        /^domain\/organization-id\.[jt]s$/.test(target)
      ) {
        context.report({ node, messageId: "organization" });
      }
    }

    return {
      "ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression, TSImportType"(node) {
        check(node, node.source);
      },
      TSExternalModuleReference(node) {
        check(node, node.expression);
      },
    };
  },
};

export default defineConfig([
  globalIgnores([
    "dist/",
    "coverage/",
    // Full checkouts of this repository, nested in a local one.
    ".claude/worktrees/",
    // Kept identical to the copy in pharn-dev/pharn-loop (.github/rulesets/README.md).
    "scripts/check-action-pins.mjs",
  ]),
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    linterOptions: { reportUnusedDisableDirectives: "error" },
  },
  { files: ["**/*.{js,mjs,cjs}"], extends: [tseslint.configs.disableTypeChecked] },
  {
    files: ["src/**"],
    plugins: { local: { rules: { "module-boundary": moduleBoundary } } },
    rules: { "local/module-boundary": "error" },
  },
  {
    files: ["src/api/**"],
    ignores: ["src/api/caller-token.ts"],
    rules: {
      // What states without a check that a value is a caller: x as Caller, or c.req.json<Caller>(). It goes by the name of
      // the type, so it misses an alias of it, `as never`, and a helper in another layer.
      "no-restricted-syntax": [
        "error",
        {
          selector:
            ":matches(TSAsExpression, TSTypeAssertion, TSTypePredicate, CallExpression) > " +
            ":matches(.typeAnnotation, .typeArguments) Identifier[name=/^(?:(?:Internal)?Caller|OrganizationId)$/]",
          message: TAKE_THE_CALLER,
        },
      ],
    },
  },
  // Last: turns off every rule that could disagree with Prettier.
  prettier,
]);
