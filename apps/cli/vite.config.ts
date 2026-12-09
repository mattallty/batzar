import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    // Each test runs the CLI as an Agent runs it, against a stand-in for the API (test/harness.ts).
    include: ["test/**/*.test.ts"],
  },
});
