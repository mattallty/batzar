import { handle } from "@astrojs/cloudflare/handler";
import { apiOf } from "./api.ts";
import { applyIndexing, readIndexing } from "./indexing.ts";
import { isMarkdownPath, markdownType, prefersMarkdown, twinPath } from "./markdown.ts";

/**
 * The Worker entrypoint: Astro's handler, with the indexing policy applied to every response it
 * renders. The Worker runs before the static files, except the bundles under `/_astro/`, which
 * `integrations/indexing.ts` covers.
 *
 * `/auth/*` goes to the API as it came, at its configured address, so that Owner sign-in answers
 * on the website's origin and its cookies belong to the website (ADR-0012, ADR-0022).
 *
 * A request that asks for Markdown gets the page's Markdown twin, when it has one (ADR-0016).
 */
export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/auth/")) {
      return applyIndexing(await apiOf(env, request).fetch(request), "refused");
    }
    const indexing = readIndexing(env.INDEXING);
    // A provider's sign-in of an address with no account comes back here, the address now on the
    // Waitlist (ADR-0033): the person lands where one who joined by the form or by a code does.
    if (url.pathname === "/sign-in" && url.searchParams.get("error") === "waitlisted") {
      return applyIndexing(
        new Response(null, { status: 303, headers: { Location: "/waitlist/joined" } }),
        indexing,
      );
    }
    const twin = twinPath(url.pathname);
    if (twin !== undefined && (request.method === "GET" || request.method === "HEAD")) {
      if (prefersMarkdown(request.headers.get("Accept"))) {
        const markdown = await env.ASSETS.fetch(new URL(twin, url), { method: request.method });
        if (markdown.ok) {
          return applyIndexing(withHeaders(markdown, { vary: true, type: markdownType }), indexing);
        }
      }
    }
    const response = withRefusal(await handle(request, env, context));
    // Only a static twin, which the assets binding serves as text, is relabelled: a page rendered
    // per request under a `.md` address keeps its own type.
    const servedType = response.headers.get("Content-Type") ?? "";
    if (isMarkdownPath(url.pathname) && response.ok && !servedType.startsWith("text/html")) {
      return applyIndexing(withHeaders(response, { vary: false, type: markdownType }), indexing);
    }
    if (twin !== undefined) {
      // The same URL answers HTML or Markdown: a cache must keep them apart.
      return applyIndexing(withHeaders(response, { vary: true }), indexing);
    }
    return applyIndexing(response, indexing);
  },
} satisfies ExportedHandler<Env>;

/**
 * The response, with 429 in place of 500 when `src/pages/500.astro` says when to load the page
 * again: the API refused its calls for being too many, and the website did not fail.
 */
function withRefusal(response: Response): Response {
  return response.status === 500 && response.headers.has("Retry-After")
    ? new Response(response.body, { status: 429, headers: response.headers })
    : response;
}

/** The response with `Vary: Accept` if it varies, and the `Content-Type` given if any. */
function withHeaders(response: Response, change: { vary: boolean; type?: string }): Response {
  // Responses from the assets binding have immutable headers: copy them.
  const headers = new Headers(response.headers);
  if (change.vary) {
    headers.append("Vary", "Accept");
  }
  if (change.type !== undefined) {
    headers.set("Content-Type", change.type);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
