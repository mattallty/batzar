import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import { defineConfig } from "astro/config";
import { indexing } from "./integrations/indexing.ts";

export default defineConfig({
  adapter: cloudflare({ imageService: "passthrough" }),
  integrations: [react(), indexing()],
  // Pages are served at `/sign-in`, not `/sign-in/`: static pages are built to `sign-in.html`.
  build: { format: "file" },
  trailingSlash: "never",
  // The site keeps no session; without this the adapter binds a KV namespace for one.
  session: false,
});
