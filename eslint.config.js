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

/**
 * A package, a Node built-in, or a relative path with ".." only at its start. Node and TypeScript can read any other
 * spelling (an absolute path, a URL, an escape, a query) differently, so the rule refuses it.
 */
const PLAIN_IMPORT = /^(?:node:|\.\/|(?:\.\.\/)+)?[\w@-][\w@.-]*(?:\/[\w@-][\w@.-]*)*$/;

/**
 * Resolves every relative import of a file in a layer and refuses a target outside the layers it may import, a file
 * directly under src included. It is a rule of its own because ESLint keeps only the last options given for a rule: a
 * second use of no-restricted-imports, such as one for a package, would switch the boundary off.
 */
const moduleBoundary = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      denied: "src/{{layer}} may import only {{allowed}} (AGENTS.md, Module boundary).",
      unclear: "Write a package name or a relative path with .. only at its start, as a plain string (AGENTS.md).",
    },
  },
  create(context) {
    const [layer] = path.relative(SRC, context.filename).split(path.sep);
    if (!Object.hasOwn(MAY_IMPORT, layer)) return {};
    const allowed = MAY_IMPORT[layer];

    function check(node, source) {
      if (!source) return;
      if (typeof source.value !== "string" || !PLAIN_IMPORT.test(source.value)) {
        context.report({ node, messageId: "unclear" });
        return;
      }
      if (!/^\.{1,2}(?:\/|$)/.test(source.value)) return;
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
  // Last: turns off every rule that could disagree with Prettier.
  prettier,
]);
