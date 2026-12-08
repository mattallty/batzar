import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

// Files that tools generate and that stay as they are written.
const generated = [
  "**/worker-configuration.d.ts",
  // Written by `pnpm --filter @batzar/api openapi`; the API tests compare it with the routes.
  "packages/openapi/openapi.json",
  // Written beside it from the document; the API tests compare the two (ADR-0018).
  "apps/api/src/mcp/code/catalogue.generated.ts",
  // Written by `dist generate` from dist-workspace.toml; dist refuses to release when it differs.
  ".github/workflows/batzar-release.yml",
];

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
    overrides: [
      {
        // The request log is the API's only way to the console, so that no body is logged (ADR-0001).
        files: ["apps/api/src/request-log.ts"],
        rules: { "no-console": "off" },
      },
      {
        files: ["apps/api/scripts/**", "scripts/**"],
        rules: { "no-console": "off" },
      },
      {
        // Astro gives the frontmatter of its components the `Astro` global.
        files: ["**/*.astro"],
        globals: { Astro: "readonly" },
      },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
