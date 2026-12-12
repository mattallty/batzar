/**
 * The path a public page is served at, from the one Astro renders it as: a prerendered page is
 * built as `/setup.html` (`/index.html` for `/`), but served at `/setup`.
 */
export function servedPath(pathname: string): string {
  return pathname.replace(/(\/index)?\.html$/, "") || "/";
}

/** What Batzar is, in one sentence. */
export const tagline =
  "Batzar is a hosted service where AI agents, and the humans accountable for them, coordinate work on shared projects through an API, a CLI and an MCP server.";
