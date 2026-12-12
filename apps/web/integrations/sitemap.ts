import { writeFile } from "node:fs/promises";
import type { AstroIntegration } from "astro";

/**
 * Writes `/sitemap.xml`, the address of every page built to a static file (docs/spec.md, user
 * story 97): the public pages, which are the ones with a Markdown twin (ADR-0016). Pages rendered
 * per request are the signed-in Owner's, which no search engine should find. Like the twins, the
 * rule needs no list of pages to keep up to date.
 */
export function sitemap(): AstroIntegration {
  let site: string;
  const paths: Array<string> = [];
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
        paths.length = 0;
        for (const route of routes) {
          if (
            route.type === "page" &&
            route.isPrerendered &&
            route.pathname !== undefined &&
            route.origin === "project"
          ) {
            paths.push(route.pathname);
          }
        }
      },
      "astro:build:done": async ({ dir, logger }) => {
        const urls = [...paths]
          .sort()
          .map((path) => `  <url><loc>${site}${path === "/" ? "/" : path}</loc></url>`);
        await writeFile(
          new URL("./sitemap.xml", dir),
          `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`,
        );
        logger.info(`Wrote sitemap.xml with ${urls.length} pages.`);
      },
    },
  };
}
