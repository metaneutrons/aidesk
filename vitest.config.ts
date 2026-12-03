import { defineConfig } from "vitest/config";
const globalControlTestFiles = [
  "tests/agent-controls.test.ts",
  "tests/assignment-view.test.ts",
  "tests/audit-log.test.ts",
];
export default defineConfig({
  test: {
    setupFiles: ["tests/setup-env.ts"],
    globalSetup: ["tests/global-setup.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "parallel",
          include: ["tests/**/*.test.ts"],
          exclude: globalControlTestFiles,
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: "workspace-controls",
          include: globalControlTestFiles,
          sequence: { groupOrder: 1 },
          fileParallelism: false,
          maxWorkers: 1,
        },
      },
    ],
    coverage: {
      provider: "v8",
      include: ["src/domain/**/*.ts", "src/server/**/*.ts", "src/server/**/*.tsx"],
      // The entry of the process that reads files runs in a process of its own;
      // the tests of the sandbox exercise it, which this coverage cannot see.
      exclude: ["src/server/extract/child.ts", "**/*.d.ts"],
      thresholds: { statements: 90, branches: 90, functions: 90, lines: 90 },
      reporter: ["text", "json-summary", "lcov"],
    },
  },
});
