import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@simflow/protocol": resolve(__dirname, "packages/protocol/src/index.ts"),
      "@simflow/db": resolve(__dirname, "packages/db/src/index.ts"),
      "@simflow/adapters": resolve(__dirname, "packages/adapters/src/index.ts"),
      "@simflow/worktree": resolve(__dirname, "packages/worktree/src/index.ts"),
      "@simflow/engine": resolve(__dirname, "packages/engine/src/index.ts"),
      "@simflow/daemon": resolve(__dirname, "packages/daemon/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 20_000,
  },
});
