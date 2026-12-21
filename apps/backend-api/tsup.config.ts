import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";

// Workspace packages are bundled (noExternal), but *their* npm dependencies must stay
// external: tsup only externalises this package's own dependencies, and bundling a CJS
// dependency such as undici into the ESM output fails at runtime ("Dynamic require of
// 'assert' is not supported"). They are installed in the image by
// `yarn workspaces focus <workspace> --production`.
const workspaceDeps = ["../../packages/shared", "../../packages/server-kit"].flatMap((dir) =>
  Object.keys(JSON.parse(readFileSync(new URL(`${dir}/package.json`, import.meta.url), "utf8")).dependencies ?? {}).filter(
    (d) => !d.startsWith("@thermis/"),
  ),
);

export default defineConfig({
  entry: ["src/server.ts", "src/scripts/seed.ts", "src/scripts/reconcile.ts", "src/scripts/reset-local-mfa.ts"],
  format: ["esm"],
  platform: "node",
  target: "node22",
  sourcemap: true,
  clean: true,
  // Bundle the workspace package; keep real dependencies external.
  noExternal: ["@thermis/shared", "@thermis/server-kit"],
  external: workspaceDeps,
});
