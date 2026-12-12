/**
 * The structured data of a public page other than the home page (docs/spec.md, user story 97): a
 * `WebPage` of the site, about Batzar, and the trail of links that leads to it. The home page
 * describes the site and the application themselves, under the `@id`s these refer to.
 */

/** One step of a page's trail, from the home page to the page itself. */
export interface Crumb {
  name: string;
  /** Its path on the site, such as `/docs`, or `/#use-cases` for a part of the home page. */
  path: string;
}

export function pageStructuredData(options: {
  /** The site's address, `site` in `astro.config.ts`. */
  site: URL | string;
  type?: "WebPage" | "CollectionPage";
  title: string;
  description: string;
  /** The steps between the home page and the page, the page last. */
  trail: Array<Crumb>;
}) {
  const site = new URL("/", options.site).href;
  const page = options.trail.at(-1);
  if (page === undefined) {
    throw new Error("A page's trail names at least the page itself.");
  }
  const url = new URL(page.path, site).href;
  const crumbs = [{ name: "Batzar", path: "/" }, ...options.trail];
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": options.type ?? "WebPage",
        "@id": url,
        url,
        name: options.title,
        description: options.description,
        inLanguage: "en",
        isPartOf: { "@id": `${site}#website` },
        about: { "@type": "SoftwareApplication", name: "Batzar", url: site },
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: crumbs.map((crumb, index) => ({
          "@type": "ListItem",
          position: index + 1,
          name: crumb.name,
          item: new URL(crumb.path, site).href,
        })),
      },
    ],
  };
}
