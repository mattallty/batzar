/**
 * The Markdown twins of the website's pages, for agents (ADR-0016). The build writes them as
 * static files next to the pages (`integrations/markdown.ts`); the Worker serves them at the
 * page's URL with `.md` appended, and at the page's own URL when the request asks for Markdown.
 */

/** The `Content-Type` of a Markdown twin and of `/llms.txt`. */
export const markdownType = "text/markdown; charset=utf-8";

/**
 * The path of the Markdown twin of the page at `pathname`, or `undefined` when the path names a
 * file rather than a page. The home page's twin is `/index.md`, since `/.md` is no address.
 */
export function twinPath(pathname: string): string | undefined {
  if (pathname === "/") {
    return "/index.md";
  }
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  // `/index` is no page: `/` is, and its twin is `/index.md`.
  if (last === "" || last.includes(".") || pathname === "/index") {
    return undefined;
  }
  return `${pathname}.md`;
}

/** Whether a response at `pathname` is Markdown: a twin, or `/llms.txt`. */
export function isMarkdownPath(pathname: string): boolean {
  return pathname.endsWith(".md") || pathname === "/llms.txt";
}

/**
 * Whether the `Accept` header asks for Markdown rather than HTML: `text/markdown` is named with a
 * weight above zero, and HTML is not preferred to it. A browser never names `text/markdown`, so
 * it keeps getting HTML.
 */
export function prefersMarkdown(accept: string | null): boolean {
  if (accept === null) {
    return false;
  }
  const weights = new Map<string, number>();
  for (const range of accept.split(",")) {
    const [type = "", ...parameters] = range.split(";").map((part) => part.trim().toLowerCase());
    const q = parameters.find((parameter) => parameter.startsWith("q="));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    if (type !== "" && !weights.has(type)) {
      weights.set(type, Number.isFinite(weight) ? weight : 0);
    }
  }
  const markdown = weights.get("text/markdown");
  if (markdown === undefined || markdown <= 0) {
    return false;
  }
  const html = weights.get("text/html") ?? weights.get("text/*") ?? weights.get("*/*") ?? 0;
  return markdown >= html;
}
