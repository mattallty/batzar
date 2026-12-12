/**
 * Whether search engines may index the website. The site refuses indexing until the public
 * launch; the `INDEXING` variable of the Worker set to `allowed` lifts the refusal.
 */
export type Indexing = "allowed" | "refused";

/** Reads the `INDEXING` setting. Only `allowed` opens the site, so a typo keeps it closed. */
export function readIndexing(setting: unknown): Indexing {
  return setting === "allowed" ? "allowed" : "refused";
}

/** The `X-Robots-Tag` value for a refusal, or `undefined` when indexing is allowed. */
export function robotsTag(indexing: Indexing): string | undefined {
  return indexing === "refused" ? "noindex, nofollow" : undefined;
}

/** The rule of the `_headers` file that applies the policy to static files, if any. */
export function headersRule(indexing: Indexing): string | undefined {
  const tag = robotsTag(indexing);
  return tag === undefined ? undefined : `/*\n  X-Robots-Tag: ${tag}\n`;
}

/** The body of `/robots.txt`, which names the sitemap at `sitemap` once indexing is allowed. */
export function robotsTxt(indexing: Indexing, sitemap: string): string {
  if (indexing === "refused") {
    return "User-agent: *\nDisallow: /\n";
  }
  return `User-agent: *\nAllow: /\n\nSitemap: ${sitemap}\n`;
}

/** Returns the response with the `X-Robots-Tag` header the indexing policy asks for. */
export function applyIndexing(response: Response, indexing: Indexing): Response {
  const tag = robotsTag(indexing);
  if (tag === undefined) {
    return response;
  }
  // Responses from `fetch` or from the assets binding have immutable headers: copy them.
  const headers = new Headers(response.headers);
  headers.set("X-Robots-Tag", tag);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
