import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@workerforge/config": path.resolve(rootDir, "packages/config/src/index.ts"),
      "@workerforge/shared": path.resolve(rootDir, "packages/shared/src/index.ts"),
      "@workerforge/database": path.resolve(rootDir, "infrastructure/database/src/index.ts"),
      "@workerforge/storage": path.resolve(rootDir, "infrastructure/storage/src/index.ts"),
      "@workerforge/sandbox": path.resolve(rootDir, "infrastructure/sandbox/src/index.ts"),
      "@workerforge/parsers": path.resolve(rootDir, "packages/parsers/src/index.ts"),
      "@workerforge/adapters": path.resolve(rootDir, "packages/adapters/src/index.ts"),
      "@workerforge/target-workers": path.resolve(rootDir, "packages/target-workers/src/index.ts"),
      "@workerforge/ai": path.resolve(rootDir, "packages/ai/src/index.ts"),
      "@workerforge/core": path.resolve(rootDir, "packages/core/src/index.ts"),
      "@workerforge/worker": path.resolve(rootDir, "apps/worker/src/index.ts"),
      "@workerforge/api": path.resolve(rootDir, "apps/api/src/index.ts")
    }
  },
  test: {
    globals: false,
    environment: "node",
    include: [
      "packages/**/*.test.ts",
      "infrastructure/**/*.test.ts",
      "apps/**/*.test.ts",
      "tests/**/*.test.ts"
    ],
    testTimeout: 60000,
    hookTimeout: 30000
  }
});
