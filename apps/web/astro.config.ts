import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";
import { experimental_readRawConfig } from "wrangler";
import { indexing } from "./integrations/indexing.ts";
import { markdown } from "./integrations/markdown.ts";
import { sitemap } from "./integrations/sitemap.ts";

/**
 * Under `astro dev`, the Wrangler configuration with Vite's own paths left out of
 * `run_worker_first`. The Worker runs before the static files (`wrangler.jsonc`), so in development
 * it would also answer `/@vite/client`, the sources and the modules that Vite serves, and no island
 * would hydrate. The copy is written under `.wrangler/`, so that `wrangler.jsonc` stays the one
 * source, and what the deployed Worker serves does not change.
 */
function devConfig(): string {
  const path = fileURLToPath(new URL("wrangler.jsonc", import.meta.url));
  const { rawConfig } = experimental_readRawConfig({ config: path });
  const dir = fileURLToPath(new URL(".wrangler/dev/", import.meta.url));
  // Vite also serves modules by their absolute path, such as `/Users/…/node_modules/…`: leave
  // the first folder of this checkout's path to it too, wherever the checkout is.
  const top = `/${dirname(path).split("/")[1]}/*`;
  const viteOwn = ["!/@*", "!/src/*", "!/node_modules/*", "!/.astro/*", `!${top}`];
  const assets = rawConfig.assets ?? {};
  const first = Array.isArray(assets.run_worker_first) ? assets.run_worker_first : ["/*"];
  const { $schema: _schema, ...rest } = rawConfig;
  const config = {
    ...rest,
    main: resolve(dirname(path), rawConfig.main ?? ""),
    assets: { ...assets, run_worker_first: [...first, ...viteOwn] },
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}wrangler.json`, JSON.stringify(config, null, 2));
  return `${dir}wrangler.json`;
}

// `astro dev`, whatever options come before the command.
const dev = process.argv.slice(2).find((arg) => !arg.startsWith("-")) === "dev";

export default defineConfig({
  // The public address of the site, from which `/llms.txt` links the Markdown twins (ADR-0016).
  site: "https://batzar.io",
  adapter: cloudflare(
    dev
      ? { imageService: "passthrough", configPath: devConfig() }
      : { imageService: "passthrough" },
  ),
  integrations: [
    react(),
    indexing(),
    markdown({ first: ["/setup.md", "/index.md", "/docs.md"] }),
    sitemap(),
  ],
  // Tailwind CSS holds the tokens of the design system (ADR-0031, `src/styles/global.css`).
  vite: { plugins: [tailwindcss()] },
  // Pages are served at `/sign-in`, not `/sign-in/`: static pages are built to `sign-in.html`.
  build: { format: "file" },
  trailingSlash: "never",
  // The site keeps no session; without this the adapter binds a KV namespace for one.
  session: false,
});
