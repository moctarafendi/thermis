// ESLint for the server code: API, login app, shared packages, tools (gateway, SAML bridge, mock IdP)
// and scripts. The portal has its own config (apps/frontend-portal/eslint.config.mjs, Next.js rules).
//   yarn lint:server
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "apps/frontend-portal/**",
      "**/node_modules/**",
      "**/dist/**",
      "**/generated/**",
      "scripts/loadtest/**/*.k6.js", // k6 runtime (open(), __ENV), not Node
      "scripts/loadtest/results/**",
      "**/*.sh", // shell scripts (e.g. scripts/vendor/*.test.sh match **/*.test.* below)
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node }, ecmaVersion: "latest", sourceType: "module" },
    rules: {
      // `_name` marks an intentionally unused binding (destructuring to drop a field, unused params).
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_", caughtErrors: "none" },
      ],
    },
  },
  {
    // Tests may use `any` for fakes and partial objects.
    files: ["**/test/**", "**/*.test.*"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
);
