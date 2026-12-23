import js from "@eslint/js";
import prettier from "eslint-config-prettier/flat";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

/**
 * Refuses every way a file in one layer can name a file in a denied layer: static, side-effect and type imports,
 * re-exports, dynamic imports and import types, at any depth. The rule of AGENTS.md, "Module boundary".
 */
function mayNotImport(layer, denied, message) {
  const path = `^\\.{1,2}/(?:[^/]+/)*(?:${denied.join("|")})(?:/|$)`;
  // A selector ends its regular expression at the first slash, so a slash is written as an escape there.
  const inSelector = path.replaceAll("/", "\\u002F");
  return {
    files: [`src/${layer}/**`],
    rules: {
      "@typescript-eslint/no-restricted-imports": ["error", { patterns: [{ regex: path, message }] }],
      "no-restricted-syntax": [
        "error",
        { selector: `ImportExpression[source.value=/${inSelector}/]`, message },
        { selector: `TSImportType[source.value=/${inSelector}/]`, message },
        {
          selector: "ImportExpression[source.type!='Literal']",
          message: "Write the path of a dynamic import as a plain string, so the module boundary can be checked.",
        },
      ],
    },
  };
}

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
  { files: ["**/*.js"], extends: [tseslint.configs.disableTypeChecked] },
  mayNotImport("domain", ["api", "storage"], "src/domain imports neither src/api nor src/storage (AGENTS.md)."),
  mayNotImport("storage", ["api"], "src/storage does not import src/api (AGENTS.md)."),
  // Last: turns off every rule that could disagree with Prettier.
  prettier,
]);
