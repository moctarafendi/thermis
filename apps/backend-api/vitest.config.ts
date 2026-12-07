import { defineConfig } from "vitest/config";

const integration = process.env.RUN_INTEGRATION === "1";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    testTimeout: 20000,
    // Integration files share one PostgreSQL + Hydra stack and some assert global counters
    // (dashboard deltas, token statistics), so they run one file at a time. Unit tests stay parallel.
    fileParallelism: !integration,
    hookTimeout: integration ? 30000 : 10000,
  },
});
