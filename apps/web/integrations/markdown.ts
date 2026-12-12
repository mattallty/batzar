import { readFile, writeFile } from "node:fs/promises";
import type { AstroIntegration } from "astro";
import { NodeHtmlMarkdown } from "node-html-markdown";
import { twinPath } from "../src/markdown.ts";

/** A page built to a static file, which gets a Markdown twin. */
interface StaticPage {
  pathname: string;
  /** The page's source, relative to the project root, such as `src/pages/setup.md`. */
  entrypoint: string;
}

/** What a twin says of its page in `/llms.txt`. */
interface Twin {
  path: string;
  title: string;
  description: string | undefined;
}

/**
 * Writes the Markdown twin of every page built to a static file, for agents (ADR-0016). A page
 * written in Markdown publishes its source; any other has its `<main>` converted, without its
 * islands, which only a browser runs, and without what a page wraps in `<twin-omit>`: what only
 * illustrates the page's text, such as mock terminal output; a copy that only serves a visual
 * effect, such as the second half of a looping marquee; and a trail of links that repeats the
 * navigation, such as breadcrumbs. Each page then announces its twin with
 * `<link rel="alternate" type="text/markdown">`, and `/llms.txt` lists them all after the
 * hand-written text of `src/llms.md`, the setup guide first.
 *
 * Pages rendered per request are the signed-in Owner's (and the claim page): they get no twin.
 */
export function markdown(options: { first: Array<string> }): AstroIntegration {
  let root: URL;
  let site: string;
  const pages: Array<StaticPage> = [];
  return {
    name: "batzar:markdown",
    hooks: {
      "astro:config:done": ({ config }) => {
        root = config.root;
        if (config.site === undefined) {
          throw new Error("batzar:markdown needs `site` in the Astro configuration.");
        }
        site = config.site.replace(/\/$/, "");
      },
      "astro:routes:resolved": ({ routes }) => {
        pages.length = 0;
        for (const route of routes) {
          if (
            route.type === "page" &&
            route.isPrerendered &&
            route.pathname !== undefined &&
            route.origin === "project"
          ) {
            pages.push({ pathname: route.pathname, entrypoint: route.entrypoint });
          }
        }
      },
      "astro:build:done": async ({ dir, logger }) => {
        const twins: Array<Twin> = [];
        for (const page of pages) {
          const twin = twinPath(page.pathname);
          if (twin === undefined) {
            continue;
          }
          const htmlFile = new URL(
            `.${page.pathname === "/" ? "/index" : page.pathname}.html`,
            dir,
          );
          const html = await readFile(htmlFile, "utf8");
          const made = page.entrypoint.endsWith(".md")
            ? fromSource(await readFile(new URL(page.entrypoint, root), "utf8"))
            : fromHtml(html);
          await writeFile(new URL(`.${twin}`, dir), made.markdown);
          await writeFile(htmlFile, announce(html, twin));
          twins.push({ path: twin, title: made.title, description: made.description });
        }
        for (const path of options.first) {
          if (!twins.some((twin) => twin.path === path)) {
            throw new Error(`batzar:markdown: ${path}, which llms.txt lists first, is no twin.`);
          }
        }
        const rank = (twin: Twin) => {
          const index = options.first.indexOf(twin.path);
          return index === -1 ? options.first.length : index;
        };
        twins.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
        const intro = await readFile(new URL("src/llms.md", root), "utf8");
        await writeFile(new URL("./llms.txt", dir), llmsTxt(intro, twins, site));
        logger.info(`Wrote ${twins.length} Markdown twins and llms.txt.`);
      },
    },
  };
}

/** A page written in Markdown: its source without the frontmatter. */
function fromSource(source: string): Omit<Twin, "path"> & { markdown: string } {
  source = source.replaceAll("\r\n", "\n");
  // One-line fields only: a folded or multi-line `title` or `description` is not read.
  const match = /^---\n([\s\S]*?)\n---\n/.exec(source);
  const frontmatter = match?.[1] ?? "";
  const field = (name: string) => {
    const value = new RegExp(`^${name}:\\s*(.+)$`, "m").exec(frontmatter)?.[1]?.trim();
    return value?.replace(/^(["'])(.*)\1$/, "$2");
  };
  return {
    title: field("title") ?? "",
    description: field("description"),
    markdown: `${source.slice(match?.[0].length ?? 0).trim()}\n`,
  };
}

/** A page written in HTML: its `<main>` converted, without islands, scripts, forms or `<twin-omit>`. */
function fromHtml(html: string): Omit<Twin, "path"> & { markdown: string } {
  const main = /<main\b[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? "";
  const markdown = NodeHtmlMarkdown.translate(main, {
    ignore: ["astro-island", "twin-omit", "script", "style", "template", "form", "noscript"],
  });
  const title = /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "";
  const description = /<meta name="description" content="([^"]*)"/.exec(html)?.[1];
  return {
    title: decode(title.replace(/ · Batzar$/, "")),
    description: description === undefined ? undefined : decode(description),
    markdown: `${markdown.trim()}\n`,
  };
}

/** The page's HTML, with the `<link>` that announces its twin. */
function announce(html: string, twin: string): string {
  return html.replace(
    "</head>",
    `<link rel="alternate" type="text/markdown" href="${twin}" /></head>`,
  );
}

/** The few entities Astro writes in a title or an attribute. */
function decode(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** `/llms.txt`: the hand-written introduction, then the list of the twins. */
function llmsTxt(intro: string, twins: Array<Twin>, site: string): string {
  const lines = twins.map(
    (twin) =>
      `- [${twin.title}](${site}${twin.path})${twin.description === undefined ? "" : `: ${twin.description}`}`,
  );
  return `${intro.trim()}\n\n## Pages\n\n${lines.join("\n")}\n`;
}
