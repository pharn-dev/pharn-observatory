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

/** Where src may use a package. A package that is not listed here has no rule. */
const PACKAGE_RULES = [
  {
    // What opens a connection. A second connection could run a query without an organization id.
    names: /^(?:postgres|drizzle-orm\/postgres-js)(?:\/|$)/,
    files: ["storage/database.ts", "storage/migrations.ts"],
    messageId: "connection",
  },
  { names: /^(?:drizzle-orm|drizzle-kit)(?:\/|$)/, files: ["storage/"], messageId: "database" },
  {
    // It can also read a token without verifying it.
    names: /^jose(?:\/|$)/,
    files: ["api/caller-token.ts"],
    messageId: "token",
  },
  { names: /^(?:hono|@hono\/[\w.-]+)(?:\/|$)/, files: ["api/"], messageId: "http" },
];

/**
 * A package, a Node built-in, or a relative path with ".." only at its start. Node and TypeScript can read any other
 * spelling (an absolute path, a URL, an escape, a query) differently, so the rule refuses it.
 */
const PLAIN_IMPORT = /^(?:node:|\.\/|(?:\.\.\/)+)?[\w@-][\w@.-]*(?:\/[\w@-][\w@.-]*)*$/;

/**
 * Resolves every relative import of a file in a layer and refuses a target outside the layers it may import, a file
 * directly under src included, and every package outside the files that may use it. It is a rule of its own because ESLint keeps only the last options given for a rule: a
 * second use of no-restricted-imports, such as one for a package, would switch the boundary off.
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
      token: "Only caller-token.ts reads tokens. Take the caller from c.var.caller (AGENTS.md, Server).",
      connection: "Only database.ts and migrations.ts connect. Query through Database.forOrganization (AGENTS.md).",
    },
  },
  create(context) {
    const file = path.relative(SRC, context.filename).split(path.sep).join("/");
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
      const target = path.resolve(path.dirname(context.filename), source.value);
      const [targetLayer] = path.relative(SRC, target).split(path.sep);
      if (allowed.includes(targetLayer)) return;
      const data = { layer, allowed: allowed.map((name) => `src/${name}`).join(", ") };
      context.report({ node, messageId: "denied", data });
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
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/domain/organization-id.js"],
              importNames: ["toOrganizationId"],
              message: "A route takes the organization from c.var.caller (AGENTS.md, Server).",
            },
          ],
        },
      ],
    },
  },
  // Last: turns off every rule that could disagree with Prettier.
  prettier,
]);
