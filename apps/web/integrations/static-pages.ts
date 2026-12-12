import type { IntegrationResolvedRoute } from "astro";

/** A page built to a static file, at one fixed path. */
export interface StaticPage {
  pathname: string;
  /** The page's source, relative to the project root, such as `src/pages/setup.md`. */
  entrypoint: string;
}

/**
 * The pages built to a static file: the public pages, which get a Markdown twin (ADR-0016) and an
 * entry in the sitemap, by this one rule. Pages rendered per request are the signed-in Owner's.
 *
 * A prerendered page whose route has no fixed path, such as `[slug].astro`, is refused rather than
 * left out, since the twins and the sitemap would silently miss it: give each page a file of its
 * own, as `src/pages/use-cases/` does, or teach this function the paths `getStaticPaths` builds.
 */
export function staticPages(routes: Array<IntegrationResolvedRoute>): Array<StaticPage> {
  const pages: Array<StaticPage> = [];
  for (const route of routes) {
    if (route.type !== "page" || !route.isPrerendered || route.origin !== "project") {
      continue;
    }
    if (route.pathname === undefined) {
      throw new Error(
        `${route.entrypoint} is prerendered without a fixed path: it would get no Markdown twin and no entry in the sitemap (integrations/static-pages.ts).`,
      );
    }
    pages.push({ pathname: route.pathname, entrypoint: route.entrypoint });
  }
  return pages;
}
