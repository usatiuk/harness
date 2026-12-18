import { defineConfig } from "vitest/config";

export default defineConfig({
  // Resolve @harness/* to source.
  resolve: {
    conditions: ["development"],
  },
  // .tsx tests need no JSX config: Vitest's oxc transform applies the automatic runtime.
  test: {
    // Concurrent Windows server startups contend for process and filesystem resources.
    maxWorkers: process.platform === "win32" ? 3 : undefined,
    testTimeout: 15_000,
    include: ["packages/*/src/**/*.test.{ts,tsx}"],
    environment: "node",
    passWithNoTests: true,
    server: {
      deps: {
        inline: [/^@harness\//],
      },
    },
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      exclude: ["**/*.test.ts"],
    },
  },
});
