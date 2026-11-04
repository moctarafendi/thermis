import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/server.ts", "src/scripts/seed.ts", "src/scripts/reconcile.ts"],
  format: ["esm"],
  platform: "node",
  target: "node22",
  sourcemap: true,
  clean: true,
  // Bundle the workspace package; keep real dependencies external.
  noExternal: ["@thermis/shared", "@thermis/server-kit"],
});
