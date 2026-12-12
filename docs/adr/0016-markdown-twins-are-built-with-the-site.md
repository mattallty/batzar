# Markdown twins are built with the site

Every public page of the website has a Markdown twin, for agents (docs/spec.md, "Website"), and `/llms.txt` lists them. The twins are written when the site is built, by an Astro integration of this repository (`apps/web/integrations/markdown.ts`), and the Worker serves them.

- **Every page built to a static file gets a twin; no page rendered per request does.** The pages rendered per request are the signed-in Owner's (`/account`, `/agents`, `/projects`) and the claim page, which no agent should read in Markdown. The rule needs no list of pages to keep up to date.
- **A page written in Markdown publishes its source**, without its frontmatter: the setup guide (`src/pages/setup.md`) is read by agents exactly as written. **Any other page has its `<main>` converted** with `node-html-markdown`, without its islands, scripts and forms, which only a browser can use, and without what the page wraps in `<twin-omit>`: what only illustrates the page's text, such as mock terminal output or an illustrative feed, a copy that only serves a visual effect, such as the second half of a looping marquee, and a trail of links that repeats the site's navigation, such as the breadcrumbs above a title, so that a twin starts at the page's title. The text an illustration illustrates stays outside it.
- **A twin answers at the page's URL with `.md` appended** (`/index.md` for the home page), and at the page's own URL when `Accept` prefers `text/markdown` to HTML. A browser never names `text/markdown`, so it keeps getting HTML. Both answers carry `Content-Type: text/markdown; charset=utf-8`, and those that depend on `Accept` carry `Vary: Accept`.
- **Each page announces its twin** with `<link rel="alternate" type="text/markdown">`, which the integration writes into the built HTML.
- **`/llms.txt` is built from `src/llms.md`**, written by hand, followed by the list of the twins, the setup guide first, with each page's title and description and the site's address (`site` in `astro.config.ts`).
- **The Worker runs before the static files** (`assets.run_worker_first`), except the bundles under `/_astro/`, so that it can choose between a page and its twin, and apply the indexing policy to both.

## Considered Options

- **Cloudflare's Markdown for Agents**: rejected. It is a setting of the zone that converts HTML at the edge for `Accept: text/markdown`: no `.md` URL, the navigation stripped, and a result that the tests, which run the Worker in workerd, cannot reach.
- **A community integration, such as `@nuasite/llm-enhancements`**: rejected. It moves fast (0.72 at the time of writing) and does more than this needs; the integration of this repository is under 150 lines.
- **Converting every page, the Markdown ones included**: rejected. A page already written in Markdown would come back rewritten, its code blocks and lists reformatted.
- **A twin rendered per request**: rejected. Every public page is static, so its twin can be too, and served without rendering.

## Consequences

- A new static page gets a twin and a line in `/llms.txt` with no further work; it needs a `description` for that line to say what it is.
- `/sitemap.xml` lists the same pages by the same rule, every page built to a static file (`apps/web/integrations/sitemap.ts`), so a new public page is in it with no further work too.
- Every request but those of `/_astro/` now runs the Worker, which counts towards its requests.
- The twins follow the indexing policy of the site: refused until the public launch, like the pages.
