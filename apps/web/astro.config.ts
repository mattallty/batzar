import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";
import { indexing } from "./integrations/indexing.ts";
import { markdown } from "./integrations/markdown.ts";

export default defineConfig({
  // The public address of the site, from which `/llms.txt` links the Markdown twins (ADR-0016).
  site: "https://batzar.io",
  adapter: cloudflare({
    imageService: "passthrough",
    // PROTOTYPE: in `astro dev`, a copy of the Wrangler config that lets Vite serve its own paths.
    ...(process.argv.includes("dev") ? { configPath: "./wrangler.proto-dev.jsonc" } : {}),
  }),
  integrations: [react(), indexing(), markdown({ first: ["/setup.md", "/index.md"] })],
  // Pages are served at `/sign-in`, not `/sign-in/`: static pages are built to `sign-in.html`.
  build: { format: "file" },
  trailingSlash: "never",
  // The site keeps no session; without this the adapter binds a KV namespace for one.
  session: false,
  // PROTOTYPE (website directions): Tailwind CSS 4 for the `/proto` pages.
  vite: { plugins: [tailwindcss()] },
  // PROTOTYPE: the dev toolbar would sit under the prototype switcher.
  devToolbar: { enabled: false },
});
