import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "apps/*/test/**/*.test.ts",
    ],
    environment: "node",
    server: {
      deps: {
        // node:sqlite is newer than vite's builtin list; load it natively.
        external: ["node:sqlite"],
      },
    },
  },
});