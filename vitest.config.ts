import * as path from "node:path";
import { defineConfig } from "vitest/config";

const rootDir = path.resolve(import.meta.dirname);

export default defineConfig({
  resolve: {
    alias: {
      "@self-evolving/core/protocol": path.join(rootDir, "packages/core/src/protocol/index.ts"),
      "@self-evolving/core": path.join(rootDir, "packages/core/src/index.ts"),
      "@self-evolving/agent-harness": path.join(rootDir, "packages/agent-harness/src/index.ts"),
      "@self-evolving/pr-assistant-shared": path.join(rootDir, "packages/pr-assistant/shared/src/index.ts"),
      "@self-evolving/vibe-os-shared": path.join(rootDir, "packages/vibe-os/shared/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    environmentMatchGlobs: [["**/client/test/**", "jsdom"]],
    include: ["packages/**/test/**/*.test.{ts,tsx}"],
    testTimeout: 15000,
  },
});
