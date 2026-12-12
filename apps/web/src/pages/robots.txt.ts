import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { readIndexing, robotsTxt } from "../indexing.ts";

// Rendered on each request, so that the `INDEXING` setting of the Worker decides it.
export const prerender = false;

export const GET: APIRoute = ({ site, url }) =>
  new Response(robotsTxt(readIndexing(env.INDEXING), new URL("/sitemap.xml", site ?? url).href), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
