import { writeFile } from "node:fs/promises";
import type { AstroIntegration } from "astro";
import { staticPages } from "./static-pages.ts";

/**
 * Writes `/sitemap.xml`, the address of every page built to a static file (docs/spec.md, user
 * story 97): the public pages, chosen by `staticPages`, the rule that gives each one its Markdown
 * twin (ADR-0016). Pages rendered per request are the signed-in Owner's, which no search engine
 * should find. Like the twins, the rule needs no list of pages to keep up to date.
 */
export function sitemap(): AstroIntegration {
  let site: string;
  let paths: Array<string> = [];
  return {
    name: "batzar:sitemap",
    hooks: {
      "astro:config:done": ({ config }) => {
        if (config.site === undefined) {
          throw new Error("batzar:sitemap needs `site` in the Astro configuration.");
        }
        site = config.site.replace(/\/$/, "");
      },
      "astro:routes:resolved": ({ routes }) => {
        paths = staticPages(routes).map((page) => page.pathname);
      },
      "astro:build:done": async ({ dir, logger }) => {
        const urls = [...paths].sort().map((path) => `  <url><loc>${site}${path}</loc></url>`);
        await writeFile(
          new URL("./sitemap.xml", dir),
          `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`,
        );
        logger.info(`Wrote sitemap.xml with ${urls.length} pages.`);
      },
    },
  };
}
