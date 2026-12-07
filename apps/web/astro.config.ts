import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import { defineConfig } from "astro/config";
import { indexing } from "./integrations/indexing.ts";
import { markdown } from "./integrations/markdown.ts";

export default defineConfig({
  // The public address of the site, from which `/llms.txt` links the Markdown twins (ADR-0016).
  site: "https://batzar.io",
  adapter: cloudflare({ imageService: "passthrough" }),
  integrations: [react(), indexing(), markdown({ first: ["/setup.md", "/index.md"] })],
  // Pages are served at `/sign-in`, not `/sign-in/`: static pages are built to `sign-in.html`.
  build: { format: "file" },
  trailingSlash: "never",
  // The site keeps no session; without this the adapter binds a KV namespace for one.
  session: false,
});
