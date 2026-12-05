import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

// Files that tools generate and that stay as they are written.
const generated = ["**/worker-configuration.d.ts"];

export default defineConfig({
  fmt: { ignorePatterns: generated },
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [...cloudflare.ignorePatterns, ...generated],
    options: { typeAware: true, typeCheck: true },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
