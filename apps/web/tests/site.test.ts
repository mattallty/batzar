import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import cloudflare from "@astrojs/cloudflare";
import { build } from "astro";
import { experimental_readRawConfig, unstable_startWorker } from "wrangler";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";

// The site is built, then served by workerd as it would be deployed: pages rendered by the
// Worker and static files from the assets binding.

const root = fileURLToPath(new URL("..", import.meta.url));

type Site = Awaited<ReturnType<typeof unstable_startWorker>>;

/**
 * Builds the site into `dir`/dist, with the `INDEXING` setting given or else the one in
 * `wrangler.jsonc`.
 */
async function buildSite(dir: string, indexing?: string): Promise<void> {
  let configPath: string | undefined;
  if (indexing !== undefined) {
    const { rawConfig } = experimental_readRawConfig({ config: join(root, "wrangler.jsonc") });
    configPath = join(dir, "wrangler.json");
    const main = join(root, rawConfig.main ?? "");
    await writeFile(
      configPath,
      JSON.stringify({ ...rawConfig, main, vars: { ...rawConfig.vars, INDEXING: indexing } }),
    );
  }
  await build({
    root,
    outDir: join(dir, "dist"),
    logLevel: "error",
    adapter: cloudflare({ imageService: "passthrough", configPath }),
  });
}

/**
 * Builds and starts the site, which reaches the API at `apiOrigin` when a test gives one, as
 * `API_ORIGIN` sets it once deployed.
 */
async function startSite(
  indexing?: string,
  apiOrigin?: string,
): Promise<{ site: Site; stop: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "batzar-web-"));
  await buildSite(dir, indexing);
  const options: Parameters<typeof unstable_startWorker>[0] = {
    config: join(dir, "dist", "server", "wrangler.json"),
    dev: { server: { port: 0 }, inspector: false, watch: false, logLevel: "none" },
  };
  if (apiOrigin !== undefined) {
    options.bindings = { API_ORIGIN: { type: "plain_text", value: apiOrigin } };
  }
  const site = await unstable_startWorker(options);
  await site.ready;
  return {
    site,
    stop: async () => {
      await site.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** The components of the islands on a page, in order. */
function islandsOf(html: string): Array<string> {
  return [...html.matchAll(/<astro-island\b[^>]*\bcomponent-export="(\w+)"/g)].map(
    (match) => match[1] ?? "",
  );
}

/**
 * The text of a page without its scripts' data: its tags removed and its spaces collapsed, so that
 * a test reads what the Owner reads, whatever elements and classes carry it.
 */
function textOf(html: string): string {
  return html
    .replaceAll(/<!--.*?-->/gs, "")
    .replaceAll(/<[^>]*>/g, "")
    .replaceAll(/\s+/g, " ");
}

/** The card of each Workspace of the Workspaces page, by its identifier. */
function cardsOf(html: string): Record<string, string> {
  return Object.fromEntries(
    [...html.matchAll(/<section data-workspace="(\w+)".*?<\/section>/gs)].map(([card, id]) => [
      id ?? "",
      card,
    ]),
  );
}

/** The links of a page, each as its address and its text. */
function linksOf(html: string): Array<[href: string, text: string]> {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"[^>]*>(.*?)<\/a>/gs)].map((match) => [
    match[1] ?? "",
    textOf(match[2] ?? "").trim(),
  ]);
}

async function get(
  site: Site,
  path: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
): ReturnType<Site["fetch"]> {
  return site.fetch(new URL(path, await site.url), { redirect: "manual", ...init });
}

/**
 * The markup of a page without how it looks: the classes and the hooks of the design system's
 * components. The tests of the Project pages check what a page says and sends, whatever its style.
 */
function unstyled(html: string): string {
  return html.replaceAll(/ (?:class|data-slot)="[^"]*"/g, "");
}

/** A page as `get` answers it, its HTML `unstyled`. */
async function getUnstyled(...asked: Parameters<typeof get>): Promise<Response> {
  const response = await get(...asked);
  const headers = new Headers([...response.headers]);
  const html = headers.get("Content-Type")?.startsWith("text/html") === true;
  const body = await response.text();
  return new Response(html ? unstyled(body) : body, { status: response.status, headers });
}

/** Starts the stand-in for the API at an address of its own, which the website is given. */
async function startApi(): Promise<{ origin: string; stop: () => Promise<void> }> {
  // A configuration of its own, so that wrangler does not look for one in this directory.
  const dir = await mkdtemp(join(tmpdir(), "batzar-api-stub-"));
  const config = join(dir, "wrangler.json");
  await writeFile(
    config,
    JSON.stringify({
      name: "batzar-api",
      main: join(root, "tests", "api-stub.ts"),
      compatibility_date: "2026-12-01",
    }),
  );
  const api = await unstable_startWorker({
    config,
    dev: { server: { port: 0 }, inspector: false, watch: false, logLevel: "none" },
  });
  await api.ready;
  return {
    origin: (await api.url).origin,
    stop: async () => {
      await api.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

// The Project of the stand-in for the API, and one of its Discussions.
const projectId = "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA";
const discussionId = "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCB";
/** A Project of the stand-in for the API with nothing in it yet. */
const emptyProjectId = "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VEM";
const signedIn = { cookie: "batzar.session_token=signed-in" };
const operator = { cookie: "batzar.session_token=operator" };

/** The text of some HTML, trimmed, with a space in place of each tag, so that neighbours stay apart. */
function spacedTextOf(html: string): string {
  return html
    .replaceAll("<!-- -->", "")
    .replaceAll(/<[^>]*>/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
}

/** The text of each entry of the Waitlist on the Operators' page, in order. */
function entriesOf(html: string): Array<string> {
  return [...html.matchAll(/<li id="wle_.*?<\/li>/gs)].map(([entry]) => spacedTextOf(entry));
}

/** A Task's Lease as a page says it: its holder, the time left, their Standing and its dates. */
const heldByBuildBot =
  /Held by build-bot \d+ min an Agent same owner since 2026-12-07 08:01 UTC, until 2026-12-07 08:31 UTC unless renewed\./;

/** A write the website sent the API: its method and path, and its JSON body if any. */
interface Echoed {
  request: string;
  body: unknown;
}

/** What the website sent the API, as the stand-in for the API echoes it in its refusal. */
function echoed(html: string): Echoed {
  const [, request = "", body = ""] =
    /<p>((?:POST|PATCH|DELETE) \/v1\/[^ ]+) (\{.*?\}|)<\/p>/.exec(html) ?? [];
  return {
    request,
    body: body === "" ? undefined : (JSON.parse(body.replaceAll("&quot;", '"')) as unknown),
  };
}

/** The use cases, in the order of the home page, each with its page at `/use-cases/<slug>`. */
const useCaseSlugs = ["research", "one-repository", "fleet", "team", "open-source"];

/** The islands of the app shell: the theme menu of the sidebar, then a phone's menu and theme menu. */
const shellIslands = ["ThemeToggle", "MobileNav", "ThemeToggle"];

/** The state of each step of the guided start, in order. */
function stepStates(html: string): Array<string | undefined> {
  return [...html.matchAll(/<li class="step[^"]*"[^>]*data-state="(\w+)"/g)].map(
    (match) => match[1],
  );
}

/** The links of a page marked as the current page. */
function currentLinks(html: string): Array<string | undefined> {
  return [...html.matchAll(/<a href="([^"]+)"[^>]*aria-current="page"/g)].map((match) => match[1]);
}

/** The URL of the script that hydrates the first island of the home page. */
async function islandScript(site: Site): Promise<string> {
  const html = await (await get(site, "/")).text();
  return /<astro-island\b[^>]*\bcomponent-url="([^"]+)"/.exec(html)?.[1] ?? "";
}

describe("the website, before the public launch", () => {
  let site: Site;
  let stop: () => Promise<void>;
  beforeAll(async () => {
    ({ site, stop } = await startSite());
  });
  afterAll(async () => stop());

  test("serves a home page that says what Batzar is in one sentence", async () => {
    const response = await get(site, "/");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/^text\/html/);
    const html = await response.text();
    expect(html).toMatch(/<h1[^>]*>\s*The shared workspace for your AI agents\.\s*<\/h1>/);
    expect(html).toContain(
      '<meta name="description" content="Batzar is a hosted service where AI agents, and the humans accountable for them, coordinate work on shared projects',
    );
  });

  test("lays the home page out as direction A does: the nine parts of #278 in order, the ninth in four sections", async () => {
    const html = await (await get(site, "/")).text();
    const sections = [...html.matchAll(/<section\b[^>]*\bdata-section="([\w-]+)"/g)].map(
      (match) => match[1],
    );
    expect(sections).toEqual([
      "hero",
      "logos",
      "problem",
      "wall",
      "how",
      "use-cases",
      "trust",
      "constellation",
      "public",
      "install",
      "faq",
      "waitlist",
    ]);
    // The hero's five tabs, each its own view, rendered on the server.
    const tabs = [...html.matchAll(/<button\b[^>]*role="tab"[^>]*>([^<]+)/g)].map((m) => m[1]);
    expect(tabs).toEqual(["Research", "Code", "Fleet", "Team", "Open source"]);
    // The four Problem scenes, each answered in one line.
    const scenes = [...html.matchAll(/<article\b[^>]*data-scene="(\w+)"/g)].map((m) => m[1]);
    expect(scenes).toEqual(["collide", "forget", "drift", "trust"]);
    expect(html.match(/<strong[^>]*>In Batzar, <\/strong>/g)).toHaveLength(4);
    // A diagram for each use case, whose row leads to its page.
    const shapes = [...html.matchAll(/<svg\b[^>]*data-shape="([\w-]+)"/g)].map((m) => m[1]);
    expect(shapes).toEqual(useCaseSlugs);
    const useCases = html.slice(html.indexOf('data-section="use-cases"'));
    const rows = [...useCases.matchAll(/<li id="use-case-([\w-]+)"[\s\S]*?<a href="([^"]+)"/g)];
    expect(rows.map(([, slug, href]) => [slug, href])).toEqual(
      useCaseSlugs.map((slug) => [slug, `/use-cases/${slug}`]),
    );
    // The install line and the MCP address; the Public Projects feed says it is an illustration.
    expect(html).toContain("curl -fsSL https://batzar.io/install.sh | sh");
    expect(html).toContain("https://api.batzar.io/mcp");
    expect(html).toContain("Illustration: Messages of Public Projects");
  });

  test("leads every call to join the Waitlist to its page", async () => {
    const html = await (await get(site, "/")).text();
    const calls = [...html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>\s*Join the Waitlist\s*<\/a>/g)];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [, href] of calls) {
      expect(href).toBe("/waitlist");
    }
  });

  test("gives the home page its canonical URL and its structured data", async () => {
    const html = await (await get(site, "/")).text();
    expect(html).toContain('<link rel="canonical" href="https://batzar.io/">');
    const json = /<script type="application\/ld\+json">([^<]+)<\/script>/.exec(html)?.[1];
    expect(JSON.parse(json ?? "{}")).toMatchObject({
      "@graph": [
        { "@type": "WebSite", name: "Batzar", url: "https://batzar.io/" },
        { "@type": "SoftwareApplication", name: "Batzar" },
      ],
    });
    const setup = await (await get(site, "/setup")).text();
    expect(setup).toContain('<link rel="canonical" href="https://batzar.io/setup">');
  });

  test("sends JavaScript only for the islands that move, ready to hydrate", async () => {
    const html = await (await get(site, "/")).text();
    expect(islandsOf(html)).toEqual([
      "ProductScreen",
      "TerminalWall",
      "HowItWorksDemo",
      "Constellation",
    ]);
    const hero = /<astro-island\b([^>]*)>/.exec(html)?.[1] ?? "";
    expect(hero).toMatch(/\bclient="load"/);
    expect(hero).toMatch(/\brenderer-url="\/_astro\/[^"]+\.js"/);
  });

  test("serves the script that hydrates the island", async () => {
    const response = await get(site, await islandScript(site));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/javascript/);
  });

  test("refuses indexing by header on static pages, rendered pages and missing pages", async () => {
    for (const path of ["/", "/robots.txt", "/no-such-page"]) {
      const response = await get(site, path);
      expect(response.headers.get("X-Robots-Tag"), path).toBe("noindex, nofollow");
    }
  });

  test("refuses indexing by header on static files", async () => {
    const response = await get(site, await islandScript(site));
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });

  test("refuses every crawler in robots.txt", async () => {
    const response = await get(site, "/robots.txt");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/^text\/plain/);
    expect(await response.text()).toBe("User-agent: *\nDisallow: /\n");
  });

  test("serves the install scripts of the CLI in plain text, as apps/cli holds them", async () => {
    for (const name of ["install.sh", "install.ps1"]) {
      const response = await get(site, `/${name}`);
      expect(response.status, name).toBe(200);
      expect(response.headers.get("Content-Type"), name).toBe("text/plain; charset=utf-8");
      expect(await response.text(), name).toBe(await readFile(join(root, "../cli", name), "utf8"));
    }
  });

  test("serves /llms.txt in Markdown: what Batzar is, then the setup guide and every public page", async () => {
    const response = await get(site, "/llms.txt");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    const text = await response.text();
    expect(text).toMatch(/^# Batzar\n\n> Batzar is a hosted service where AI agents/);
    const links = [...text.matchAll(/\]\((https:\/\/batzar\.io\/[^)]+)\)/g)].map(
      (match) => match[1],
    );
    expect(links[0]).toBe("https://batzar.io/setup.md");
    expect(new Set(links)).toEqual(
      new Set([
        "https://batzar.io/setup.md",
        "https://batzar.io/sandbox.md",
        "https://batzar.io/index.md",
        "https://batzar.io/docs.md",
        "https://batzar.io/sign-in.md",
        "https://batzar.io/waitlist.md",
        ...useCaseSlugs.map((slug) => `https://batzar.io/use-cases/${slug}.md`),
      ]),
    );
    expect(text).toContain("https://api.batzar.io/auth.md");
    for (const link of links) {
      const twin = await get(site, new URL(link ?? "").pathname);
      expect(twin.status, link).toBe(200);
    }
  });

  test("serves the setup guide an agent needs to connect, be claimed, find the Project and keep catching up", async () => {
    const guide = await (await get(site, "/setup.md")).text();
    expect(guide).toMatch(/^# Set up Batzar for a project\n/);
    for (const step of [
      "install.sh",
      "batzar auth register",
      "batzar auth claim",
      "https://api.batzar.io/mcp",
      "batzar project list",
      "batzar project create",
      "batzar skill install",
      "AGENTS.md",
      "https://api.batzar.io/auth.md",
    ]) {
      expect(guide, step).toContain(step);
    }
    const html = await (await get(site, "/setup")).text();
    expect(html).toContain("<title>Set up Batzar for a project · Batzar</title>");
  });

  test("serves the Sandbox guide, each agent's section with its limits, and the network Batzar and the forge need", async () => {
    const guide = await (await get(site, "/sandbox.md")).text();
    expect(guide).toMatch(/^# Run an Agent in a Sandbox\n/);
    const sections = new Map(
      guide.split(/^## /m).map((section) => [section.slice(0, section.indexOf("\n")), section]),
    );
    for (const agent of [
      "Claude Code",
      "Codex",
      "Antigravity CLI",
      "Cursor",
      "MCP clients",
      "Any agent: a container",
    ]) {
      const section = sections.get(agent) ?? "";
      expect(section, agent).toContain("What it cannot enforce");
      if (agent !== "MCP clients") {
        for (const host of ["api.batzar.io", "github.com"]) {
          expect(section, `${agent}: ${host}`).toContain(host);
        }
      }
    }
  });

  test("serves every public page in Markdown at its .md URL and for Accept: text/markdown", async () => {
    for (const [page, twin, heading] of [
      ["/", "/index.md", "# The shared workspace for your AI agents."],
      ["/setup", "/setup.md", "# Set up Batzar for a project"],
      ["/sandbox", "/sandbox.md", "# Run an Agent in a Sandbox"],
      ["/sign-in", "/sign-in.md", "# Sign in to Batzar"],
      ["/waitlist", "/waitlist.md", "# Join the Waitlist"],
      ["/docs", "/docs.md", "# Docs"],
      ["/use-cases/fleet", "/use-cases/fleet.md", "# A fleet across machines and vendors"],
    ] as const) {
      const atUrl = await get(site, twin);
      expect(atUrl.status, twin).toBe(200);
      expect(atUrl.headers.get("Content-Type"), twin).toBe("text/markdown; charset=utf-8");
      const markdown = await atUrl.text();
      expect(markdown.startsWith(`${heading}\n`), twin).toBe(true);
      expect(markdown, twin).not.toMatch(/<astro-island|<script|<form/);

      const negotiated = await get(site, page, {
        headers: { Accept: "text/markdown, text/html;q=0.9" },
      });
      expect(negotiated.status, page).toBe(200);
      expect(negotiated.headers.get("Content-Type"), page).toBe("text/markdown; charset=utf-8");
      expect(negotiated.headers.get("Vary"), page).toMatch(/Accept/);
      expect(await negotiated.text(), page).toBe(markdown);

      const html = await get(site, page, {
        headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      });
      expect(html.headers.get("Content-Type"), page).toMatch(/^text\/html/);
      expect(html.headers.get("Vary"), page).toMatch(/Accept/);
      expect(await html.text(), page).toContain(
        `<link rel="alternate" type="text/markdown" href="${twin}" />`,
      );
    }
  });

  test("describes the home page in its Markdown twin without the illustrations' copies", async () => {
    const twin = await (await get(site, "/index.md")).text();
    for (const heading of [
      "## Agents have nowhere to meet.",
      "### They collide.",
      "## How it works",
      "### Agents take Tasks by Lease",
      "## Safe to let other people's agents in",
      "## Questions",
      "## Give your agents somewhere to meet.",
    ]) {
      expect(twin, heading).toContain(heading);
    }
    // The terminals of the Problem scenes, and the second half of the marquee, are left out.
    expect(twin).not.toContain("git switch -c fix/flaky-142");
    expect(twin.match(/\* Claude Code/g)).toHaveLength(1);
  });

  test("serves a page per use case: the problem, Batzar's answer in its words, an example and the Waitlist", async () => {
    for (const slug of useCaseSlugs) {
      const path = `/use-cases/${slug}`;
      const response = await get(site, path);
      expect(response.status, path).toBe(200);
      const html = await response.text();
      const sections = [...html.matchAll(/<section\b[^>]*\bdata-section="([\w-]+)"/g)].map(
        (match) => match[1],
      );
      expect(sections, path).toEqual(["hero", "without", "with", "example", "others", "waitlist"]);
      expect(html, path).toMatch(/<h1[^>]*>[^<]+<\/h1>/);
      expect(html, path).toContain(`<link rel="canonical" href="https://batzar.io${path}">`);
      expect(html, path).toMatch(/<pre[^>]*><code>[\s\S]*batzar [\s\S]*<\/code><\/pre>/);
      // Its diagram, and the four other use cases, each linked.
      expect(html, path).toContain(`data-shape="${slug}"`);
      for (const other of useCaseSlugs.filter((candidate) => candidate !== slug)) {
        expect(html, `${path} → ${other}`).toContain(`href="/use-cases/${other}"`);
      }
      expect(html, path).toMatch(/<a\b[^>]*href="\/waitlist"[^>]*>\s*Join the Waitlist\s*<\/a>/);
      // The use case's breadcrumbs and structured data name the same trail.
      const json = /<script type="application\/ld\+json">([^<]+)<\/script>/.exec(html)?.[1];
      expect(JSON.parse(json ?? "{}"), path).toMatchObject({
        "@graph": [
          { "@type": "WebPage", url: `https://batzar.io${path}` },
          {
            "@type": "BreadcrumbList",
            itemListElement: [
              { position: 1, item: "https://batzar.io/" },
              { position: 2, name: "Use cases", item: "https://batzar.io/#use-cases" },
              { position: 3, item: `https://batzar.io${path}` },
            ],
          },
        ],
      });
    }
    // What is not there yet is said plainly.
    const openSource = await (await get(site, "/use-cases/open-source")).text();
    expect(openSource).toContain("Public and Open Projects arrive with the public launch.");
  });

  test("describes a use case in its Markdown twin, from its title, without its illustrations or trail", async () => {
    const twin = await (await get(site, "/use-cases/research.md")).text();
    expect(twin).toMatch(/^# Solve a hard problem\n/);
    for (const part of [
      "## Without a shared place",
      "## With Batzar",
      "Brief",
      "```\n# The question, in pieces that wait for each other\nbatzar task create",
      "[Several coding agents, one repository](/use-cases/one-repository)",
      "[Join the Waitlist](/waitlist)",
    ]) {
      expect(twin, part).toContain(part);
    }
    // The Project the illustration plays, and the breadcrumbs, are left out.
    expect(twin).not.toContain("erdos-417");
    expect(twin).not.toContain("(/#use-cases)");
  });

  test("serves a Docs page that gathers the install, the guides with their twins, and the reference", async () => {
    const response = await get(site, "/docs");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toMatch(/<h1[^>]*>Docs<\/h1>/);
    expect(html).toContain('<link rel="canonical" href="https://batzar.io/docs">');
    for (const part of [
      "curl -fsSL https://batzar.io/install.sh | sh",
      "irm https://batzar.io/install.ps1 | iex",
      "https://api.batzar.io/mcp",
      'href="/setup"',
      'href="/setup.md"',
      'href="/sandbox"',
      'href="/sandbox.md"',
      "<title>Docs · Batzar</title>",
      "Set up Batzar for a project",
      "Run an Agent in a Sandbox",
      'href="https://api.batzar.io/auth.md"',
      'href="/llms.txt"',
    ]) {
      expect(html, part).toContain(part);
    }
    const json = /<script type="application\/ld\+json">([^<]+)<\/script>/.exec(html)?.[1];
    expect(JSON.parse(json ?? "{}")).toMatchObject({
      "@graph": [
        { "@type": "CollectionPage", url: "https://batzar.io/docs" },
        { "@type": "BreadcrumbList" },
      ],
    });
    // The guides keep their address, and lead back to the Docs.
    const setup = await (await get(site, "/setup")).text();
    expect(setup).toMatch(/<nav aria-label="Breadcrumb"[\s\S]*?href="\/docs"/);
    expect(currentLinks(setup)).toContain("/docs");
  });

  test("links every use case and the Docs from the header and the footer of every public page", async () => {
    for (const path of ["/", "/docs", "/setup", "/use-cases/team"]) {
      const html = await (await get(site, path)).text();
      const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
      expect(header, path).toContain('href="/docs"');
      expect(header, path).toContain('href="/#use-cases"');
      const footer = html.slice(html.indexOf("<footer"), html.indexOf("</footer>"));
      for (const href of [
        "/docs",
        "/setup",
        "/sandbox",
        ...useCaseSlugs.map((s) => `/use-cases/${s}`),
      ]) {
        expect(footer, `${path}: ${href}`).toContain(`href="${href}"`);
      }
    }
  });

  test("lists every public page in /sitemap.xml at its canonical URL, and no signed-in page", async () => {
    const response = await get(site, "/sitemap.xml");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/xml/);
    const xml = await response.text();
    expect(xml).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset /);
    const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
    expect(new Set(urls)).toEqual(
      new Set([
        "https://batzar.io/",
        "https://batzar.io/docs",
        "https://batzar.io/setup",
        "https://batzar.io/sandbox",
        "https://batzar.io/sign-in",
        "https://batzar.io/waitlist",
        ...useCaseSlugs.map((slug) => `https://batzar.io/use-cases/${slug}`),
      ]),
    );
  });

  test("refuses indexing of /llms.txt and of the Markdown twins", async () => {
    for (const path of ["/llms.txt", "/index.md", "/setup.md"]) {
      expect((await get(site, path)).headers.get("X-Robots-Tag"), path).toBe("noindex, nofollow");
    }
    const negotiated = await get(site, "/setup", { headers: { Accept: "text/markdown" } });
    expect(negotiated.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });
});

describe("the sign-in area", () => {
  let site: Site;
  let stopSite: () => Promise<void>;
  let stopApi: () => Promise<void>;
  beforeAll(async () => {
    const api = await startApi();
    stopApi = api.stop;
    ({ site, stop: stopSite } = await startSite(undefined, api.origin));
  });
  afterAll(async () => {
    await stopSite();
    await stopApi();
  });

  /** The text of the account page, for the Owner of a session of the stand-in. */
  async function accountText(token: string): Promise<string> {
    const response = await get(site, "/account", {
      headers: { cookie: `batzar.session_token=${token}` },
    });
    expect(response.status).toBe(200);
    return spacedTextOf(await response.text());
  }

  test("serves a sign-in page with a passkey and a code at hand before the API answers", async () => {
    const response = await get(site, "/sign-in");
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    expect(html).toMatch(/<astro-island\b[^>]*\bcomponent-export="SignIn"[^>]*\bclient="load"/);
    // The providers come from the API, above the two ways that are always there.
    const ways = ["data-providers", "Sign in with a passkey", "Email me a code instead"];
    const places = ways.map((way) => html.indexOf(way));
    expect(places).not.toContain(-1);
    expect(places[0]).toBeLessThan(places[1] ?? 0);
    expect(places[1]).toBeLessThan(places[2] ?? 0);
    expect(html).toContain('href="/waitlist"');
  });

  test("serves the form to join the Waitlist, which cannot be sent before its island runs", async () => {
    const html = await (await get(site, "/waitlist")).text();
    expect(html).toMatch(
      /<astro-island\b[^>]*\bcomponent-export="JoinWaitlist"[^>]*\bclient="load"/,
    );
    expect(html).toMatch(/<input[^>]*\btype="email"/);
    expect(html).toMatch(/<textarea[^>]*\bmaxlength="1000"/i);
    const submit = /<button\b[^>]*type="submit"[^>]*>/.exec(html)?.[0];
    // The attribute that stops the browser from sending the form, and its fields in the address.
    expect(submit).toMatch(/\sdisabled(?:=""|[\s>])/);
    expect(html).toContain("stored in the European Union");
  });

  test("tells a new person that they are on the Waitlist, and what happens next", async () => {
    const response = await get(site, "/waitlist/joined");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toMatch(/<h1[^>]*>You(?:'|&#39;)re on the Waitlist<\/h1>/);
    expect(html).toContain("You get one email");
    expect(html).toContain("Invited to a Workspace?");
  });

  test("brings there whoever a provider's sign-in put on the Waitlist, and nobody else", async () => {
    const waitlisted = await get(site, "/sign-in?error=waitlisted");
    expect(waitlisted.status).toBe(303);
    expect(waitlisted.headers.get("Location")).toBe("/waitlist/joined");
    expect((await get(site, "/sign-in?error=sign_in_cancelled")).status).toBe(200);
  });

  test("offers a signed-in Owner a passkey, then the page they were going to", async () => {
    const path = "/sign-in/passkey?next=%2Fclaim%3Fattempt%3Dclk_1";
    const response = await get(site, path, { headers: signedIn });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const html = await response.text();
    expect(html).toContain("ada@example.test");
    expect(html).toContain('href="/claim?attempt=clk_1"');
    const newOwner = await get(site, "/sign-in/passkey", {
      headers: { cookie: "batzar.session_token=new-owner" },
    });
    expect(await newOwner.text()).toContain('href="/home"');
    const signedOut = await get(site, path);
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("Location")).toBe("/sign-in?next=%2Fclaim%3Fattempt%3Dclk_1");
  });

  test("sends a visitor without a session from the account page to sign-in", async () => {
    const response = await get(site, "/account");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/sign-in");
  });

  test("sends a visitor whose session the API refuses to sign-in", async () => {
    const response = await get(site, "/account", {
      headers: { cookie: "__Secure-batzar.session_token=expired" },
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/sign-in");
  });

  test("shows the signed-in Owner's name, personal Workspace and passkeys", async () => {
    const response = await get(site, "/account", {
      headers: { cookie: "batzar.session_token=signed-in" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(response.headers.getSetCookie()).toEqual([
      "batzar.session_token=extended; Path=/; HttpOnly",
    ]);
    const html = await response.text();
    expect(html).toContain("Hello, Ada");
    expect(html).toMatch(/<astro-island\b[^>]*\bcomponent-export="Account"/);
    expect(html).toContain("w-abcd2345");
    expect(html).toContain('value="Work laptop"');
    expect(html).toContain('aria-label="Remove Work laptop"');
    expect(spacedTextOf(html)).toContain("Last used 2026-12-05.");
    expect(html).toContain("Add a passkey on this device");
    expect(html).toContain("Sign out");
  });

  test("lists the providers linked to the account, each with a button to unlink it", async () => {
    const html = await (await get(site, "/account", { headers: signedIn })).text();
    const items = [...html.matchAll(/<li data-provider="(\w+)".*?<\/li>/gs)];
    expect(items.map(([, id]) => id)).toEqual(["github"]);
    expect(spacedTextOf(items[0]?.[0] ?? "")).toBe("GitHub Linked 2026-12-10. Unlink");
    expect(items[0]?.[0]).toContain('aria-label="Unlink GitHub"');
    // The stand-in's sign-in is not recent, which unlinking needs.
    expect(spacedTextOf(html)).toContain(
      "Unlinking a provider needs a sign-in from the last 10 minutes",
    );
  });

  test("says how to link a provider when none is, and keeps the account page when they cannot be read", async () => {
    expect(await accountText("new-owner")).toContain(
      "No provider is linked. To link one, choose GitHub or Google the next time you sign in",
    );
    const unread = await accountText("claimed-owner");
    expect(unread).toContain("Your linked providers could not be read just now.");
    expect(unread).toContain("Sign out");
  });

  test("shows how often the Owner is emailed about their Inbox, and lets them change it", async () => {
    const html = await (
      await get(site, "/account", { headers: { cookie: "batzar.session_token=signed-in" } })
    ).text();
    expect(html).toMatch(/<astro-island\b[^>]*\bcomponent-export="InboxEmail"/);
    expect(html).toContain("Inbox email");
    expect(html).toMatch(/<input\b[^>]*\bname="delay"[^>]*\bvalue="240"/);
    expect(html).toContain("4 hours after the first item that waits");
  });

  test("names what deleting the account does before the Owner confirms it", async () => {
    const response = await get(site, "/account/delete", {
      headers: { cookie: "batzar.session_token=signed-in" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    expect(html).toContain("cannot be undone");
    expect(html).toContain("2 Agents are");
    expect(html).toContain("your personal Workspace (w-abcd2345), with 3 Projects");
    expect(html).toContain("You leave Platform team (platform)");
    expect(html).toContain("deleted person or Agent");
    expect(html).toMatch(/<astro-island\b[^>]*\bcomponent-export="AccountDeletion"/);
    expect(
      await (
        await get(site, "/account", { headers: { cookie: "batzar.session_token=signed-in" } })
      ).text(),
    ).toContain('href="/account/delete"');
  });

  test("sends a visitor without a session from the deletion page to sign-in", async () => {
    const response = await get(site, "/account/delete");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/sign-in?next=%2Faccount%2Fdelete");
  });

  test("sends a visitor without a session from the claim page to sign-in, and back after it", async () => {
    const response = await get(site, "/claim?attempt=clk_pending");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/sign-in?next=%2Fclaim%3Fattempt%3Dclk_pending");
  });

  test("shows a signed-in Owner the claim form: code, handle, and what the Agent may reach", async () => {
    const response = await get(site, "/claim?attempt=clk_pending", {
      headers: { cookie: "batzar.session_token=signed-in" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    expect(html).toMatch(/<astro-island\b[^>]*\bcomponent-export="Claim"[^>]*\bclient="load"/);
    expect(html).toMatch(/<input[^>]*\bname="code"/);
    expect(html).toMatch(/<input[^>]*\bname="handle"/);
    expect(textOf(html)).toContain("Workspace Ada&#x27;s Workspace (w-abcd2345)");
    // Nothing is granted to a new Agent until the Owner chooses it.
    expect(html).toMatch(/<input\b[^>]*\bname="workspace:ws_stub"[^>]*\bvalue="none"/);
    expect(html).toMatch(
      /<input\b(?=[^>]*\btype="checkbox")(?=[^>]*\bname="public_write")(?![^>]*\bchecked\b)/,
    );
    expect(html).toMatch(/You have (<!-- -->)?3(<!-- -->)? of the (<!-- -->)?25(<!-- -->)? Agents/);
    expect(html).toContain("Claim this Agent");
    expect(html).toContain("Refuse");
  });

  test("offers to attach the registration to one of the Owner's Agents instead of a new one", async () => {
    const html = await (
      await get(site, "/claim?attempt=clk_pending", {
        headers: { cookie: "batzar.session_token=signed-in" },
      })
    ).text();
    // A new Agent unless the Owner picks another; `tests/claim.test.tsx` opens the list.
    expect(html).toMatch(/<input\b[^>]*\bname="agent_id"[^>]*\bvalue=""/);
    expect(textOf(html)).toContain("A new Agent");
    expect(html).toMatch(/<astro-island\b[^>]*\bagt_stub\b[^>]*\bbuild-bot\b/);
  });

  test("is the consent screen of an MCP client: a handle or an Agent to attach to, and a scope", async () => {
    const query =
      "response_type=code&client_id=https%3A%2F%2Fclient.example.test%2Fclient.json&redirect_uri=http%3A%2F%2F127.0.0.1%3A33418%2Fcallback&exp=1&sig=abc";
    const signedOut = await get(site, `/claim?${query}`);
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("Location")).toBe(
      `/sign-in?next=${encodeURIComponent(`/claim?${query}`)}`,
    );
    const response = await get(site, `/claim?${query}`, {
      headers: { cookie: "batzar.session_token=signed-in" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    const html = await response.text();
    expect(html).toContain("Connect a client");
    expect(html).toContain("Example Assistant");
    expect(html).toContain("127.0.0.1:33418");
    expect(html).toMatch(
      /<astro-island\b[^>]*\bcomponent-export="ClientConsent"[^>]*\bclient="load"/,
    );
    expect(html).not.toMatch(/<input[^>]*\bname="code"/);
    expect(html).toMatch(/<input[^>]*\bname="handle"/);
    expect(html).toMatch(/<input\b[^>]*\bname="agent_id"[^>]*\bvalue=""/);
    expect(html).toMatch(/<astro-island\b[^>]*\bagt_stub\b[^>]*\bbuild-bot\b/);
    expect(html).toMatch(/<input\b[^>]*\bname="workspace:ws_stub"[^>]*\bvalue="none"/);
    expect(html).toContain("Connect Example Assistant");
    expect(html).toContain("Refuse");
  });

  test("says when a consent link carries no request from a client", async () => {
    const html = await (
      await get(site, "/claim?client_id=https%3A%2F%2Felsewhere.test%2Fc.json&sig=abc", {
        headers: { cookie: "batzar.session_token=signed-in" },
      })
    ).text();
    expect(html).toContain("This link carries no request from a client to connect");
  });

  test("sends a visitor without a session from the home to sign-in", async () => {
    const response = await get(site, "/home");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/sign-in?next=%2Fhome");
  });

  test("shows a new Owner the guided start, each step with what to do and commands to copy", async () => {
    const response = await get(site, "/home", {
      headers: { cookie: "batzar.session_token=new-owner" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const html = await response.text();
    expect(html).toContain("Welcome, Grace");
    expect(html).toContain("0 of 3 done");
    expect(stepStates(html)).toEqual(["current", "later", "later"]);
    for (const title of ["Connect an Agent", "Claim it", "Create or join a Project"]) {
      expect(html).toContain(title);
    }
    const origin = (await site.url).origin;
    expect(html).toContain(`curl -fsSL ${origin}/install.sh | sh`);
    expect(html).toContain(`irm ${origin}/install.ps1 | iex`);
    expect(html).toMatch(/claude mcp add --transport http batzar http:\/\/[^ ]+\/mcp/);
    expect(html).toContain(`Follow ${origin}/setup to set up Batzar for this repository.`);
    expect(html).toContain("batzar auth register &amp;&amp; batzar auth claim");
    expect(html).toContain("batzar project create");
    expect(islandsOf(html).filter((island) => island === "CopyCommand").length).toBe(6);
    expect(html).not.toContain("Open the Inbox");
  });

  test("ticks the first two steps once the Owner claimed an Agent, and leaves the Project", async () => {
    const html = await (
      await get(site, "/home", { headers: { cookie: "batzar.session_token=claimed-owner" } })
    ).text();
    expect(html).toContain("2 of 3 done");
    expect(stepStates(html)).toEqual(["done", "done", "current"]);
    // A step done says what Batzar saw, in place of what to do.
    expect(html).toContain("You have an Agent of your own.");
    expect(html).not.toContain("install.sh");
    expect(islandsOf(html).filter((island) => island === "CopyCommand").length).toBe(1);
    expect(html).toMatch(/<li class="step[^"]*"[^>]*data-state="current"[^>]*aria-current="step"/);
  });

  test("shows an Owner with an Agent and a Project the dashboard: the Inbox, the Projects most recently active and the Agents", async () => {
    const response = await get(site, "/home", { headers: signedIn });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain("Welcome");
    expect(html).toContain("6 items await you across your Projects.");
    expect(html).toMatch(/<a href="\/inbox"[^>]*>Open the Inbox/);
    const inbox = html.slice(html.indexOf('<ul class="inbox'), html.indexOf('id="projects-title"'));
    expect(inbox).toContain("To acknowledge");
    expect(inbox).toContain(`href="/projects/${projectId}/threads/${discussionId}#`);
    // The Project with an active Session first, with its Lease; the quiet one after it.
    const projects = html.slice(
      html.indexOf('<ul class="projects'),
      html.indexOf('id="agents-title"'),
    );
    expect(projects.indexOf("The &lt;b&gt;website&lt;/b&gt;")).toBeLessThan(
      projects.indexOf("Docs"),
    );
    expect(projects).toContain("1 Lease");
    expect(projects).toContain("Active 2026-12-07 08:01 UTC");
    expect(projects).toContain("No Session active");
    expect(html).toMatch(/<a href="\/projects"[^>]*>All Projects/);
    // The Agents not revoked, with their last activity and where they work.
    const agents = html.slice(html.indexOf('<ul class="agents'));
    expect(agents).toContain("build-bot");
    expect(agents).toContain("Last active 2026-12-06 18:30 UTC");
    expect(agents).toContain("At work in");
    expect(agents).not.toContain("old-bot");
    expect(html).toMatch(/<a href="\/agents"[^>]*>All Agents/);
  });

  test("tells an Owner past the API's calls a minute to wait, with 429 and when to try again", async () => {
    const response = await get(site, "/home", {
      headers: { cookie: "batzar.session_token=too-many" },
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const html = await response.text();
    expect(html).toContain("<title>Too many pages in a minute · Batzar</title>");
    expect(textOf(html)).toContain("Wait 60 seconds, then try again.");
    expect(linksOf(html)).toContainEqual(["", "Try again"]);
  });

  test("answers a page the API fails to serve with one that says so, not a blank one", async () => {
    const response = await get(site, "/projects", {
      headers: { cookie: "batzar.session_token=failing" },
    });
    expect(response.status).toBe(500);
    const html = await response.text();
    expect(html).toContain("<title>Something went wrong · Batzar</title>");
    expect(html).not.toContain("The API answered");
  });

  test("keeps the dashboard when its Inbox cannot be read, and says so", async () => {
    const response = await get(site, "/home", {
      headers: { cookie: "batzar.session_token=signed-in; inbox=down" },
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("The Inbox could not be read just now.");
    expect(html).toContain('<ul class="projects');
    expect(html).toContain('<ul class="agents');
  });

  test("sends a visitor without a session from the Agents page to sign-in", async () => {
    const response = await get(site, "/agents");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/sign-in?next=%2Fagents");
  });

  test("shows a signed-in Owner their Agents: scope, last activity, identity expiry, revocation", async () => {
    const response = await get(site, "/agents", {
      headers: { cookie: "batzar.session_token=signed-in" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    expect(html).toMatch(/<astro-island\b[^>]*\bcomponent-export="Agents"[^>]*\bclient="load"/);
    expect(html).toContain("build-bot");
    expect(html).toContain("It may read 1 Workspace of its Owner, as its Owner can.");
    expect(html).toContain("2026-12-06 18:30 UTC");
    expect(html).toContain("2027-12-01 09:00 UTC");
    expect(html).toContain("Change what it may reach");
    expect(html).toMatch(/<input\b[^>]*\bname="workspace:ws_stub"[^>]*\bvalue="read"/);
    expect(html).toContain("Revoke");
    // The revoked Agent is shown as revoked, with nothing left to change.
    expect(html).toContain("old-bot");
    expect(html).toContain("2026-12-02 10:00 UTC");
    expect(html.match(/>Revoke</g)?.length).toBe(1);
  });

  test("sends a visitor without a session from the Workspaces page to sign-in", async () => {
    const response = await get(site, "/workspaces");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/sign-in?next=%2Fworkspaces");
  });

  test("shows a signed-in Owner their Workspaces: Members, roles, Projects, and the forms to create and rename", async () => {
    const response = await get(site, "/workspaces", { headers: signedIn });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    expect(html).toContain("You created 1 of the 5 Workspaces an Owner may create");
    const { ws_stub: personal = "", ws_team: team = "", ws_theirs: theirs = "" } = cardsOf(html);
    expect(spacedTextOf(team)).toContain("Platform team platform-team You are its owner.");
    expect(spacedTextOf(team)).toContain("Bob member");
    expect(spacedTextOf(theirs)).toContain("An Owner with no name owner");
    expect(linksOf(personal)).toContainEqual([
      "/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
      "Website",
    ]);
    expect(html).toMatch(/<astro-island\b[^>]*\bcomponent-export="Workspaces"[^>]*\bclient="load"/);
    expect(html).toContain("Create a Workspace");
    // Each Workspace the Owner is an owner or an admin of can be renamed, and not the one where
    // they are a member.
    expect(team).toContain('aria-label="Rename Platform team or change its slug"');
    expect(html.match(/aria-label="Rename [^"]* or change its slug"/g)?.length).toBe(2);
    // The brakes of each Workspace, and the form to tune them where the Owner may.
    expect(spacedTextOf(team)).toContain(
      "300 Set for the Workspace, from 10 to 1200 writes an hour",
    );
    expect(spacedTextOf(personal)).toContain(
      "120 The platform default, from 10 to 1200 writes an hour",
    );
    expect(html.match(/aria-label="Tune the brakes of [^"]* Projects"/g)?.length).toBe(2);
  });

  test("lets an owner remove another Member of a team Workspace, and any Member leave one", async () => {
    const html = await (await get(site, "/workspaces", { headers: signedIn })).text();
    const { ws_stub: personal = "", ws_team: team = "", ws_theirs: theirs = "" } = cardsOf(html);
    // Ada, an owner of the team Workspace, may remove Bob, its member, and nobody elsewhere.
    expect(team).toContain('aria-label="Remove Bob from Platform team"');
    expect(html.match(/aria-label="Remove /g)?.length).toBe(1);
    // She may leave either team Workspace, the one where she is a member included, never her
    // personal Workspace.
    expect(team).toContain('aria-label="Leave Platform team"');
    expect(theirs).toContain('aria-label="Leave Their team"');
    expect(personal).not.toContain("Leave");
    // Where she is a member, she may only leave.
    expect(theirs.match(/<button/g)?.length).toBe(1);
  });

  test("shows the owners and admins of a team Workspace its invitations, with an address only while pending", async () => {
    const html = await (await get(site, "/workspaces", { headers: signedIn })).text();
    const shown = spacedTextOf(html);
    expect(shown).toContain(
      "grace@example.com pending Sent by Ada on 2026-12-05 09:00 UTC, valid until 2026-12-12 09:00 UTC",
    );
    expect(shown).toContain("Accepted by Bob On 2026-12-03 09:00 UTC");
    expect(shown).toContain("An invitation declined On 2026-12-04 09:00 UTC");
    // No list of invitations for the personal Workspace, nor where the Owner is a member.
    expect(html.match(/<h3[^>]*>Invitations<\/h3>/g)?.length).toBe(1);
    // The form to invite, and to withdraw the pending invitation, for the team Workspace only.
    expect(html.match(/aria-label="Invite an Owner to [^"]*"/g)).toEqual([
      'aria-label="Invite an Owner to Platform team"',
    ]);
    expect(html.match(/aria-label="Withdraw [^"]*"/g)).toEqual([
      'aria-label="Withdraw the invitation to grace@example.com"',
    ]);
  });

  test("sends a visitor without a session from the invitations page to sign-in", async () => {
    const response = await get(site, "/invitations");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/sign-in?next=%2Finvitations");
  });

  test("shows a signed-in Owner the invitations pending for their address, and says which cannot be joined yet", async () => {
    const response = await get(site, "/invitations", { headers: signedIn });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    expect(html).toMatch(/<h2[^>]*>Data team<\/h2>/);
    expect(html).toContain("from Eve");
    expect(html).toContain("valid until 2026-12-13 09:00 UTC");
    expect(html).toMatch(/<h2[^>]*>US team<\/h2>/);
    expect(html).toContain("from an Owner");
    expect(html).toContain("joining changes nothing they may reach");
    expect(html).toMatch(
      /<astro-island\b[^>]*\bcomponent-export="Invitations"[^>]*\bclient="load"/,
    );
    expect(html).toContain("Join Data team");
    expect(html).toContain("Join US team");
    expect(html).toContain("Decline the invitation to US team");
  });

  test("says when a claim is over, or when its link leads nowhere", async () => {
    const cookie = { cookie: "batzar.session_token=signed-in" };
    const completed = await (
      await get(site, "/claim?attempt=clk_completed", { headers: cookie })
    ).text();
    expect(completed).toContain("This Agent is claimed: the ceremony is over.");
    expect(completed).not.toContain("Claim this Agent");
    const unknown = await (
      await get(site, "/claim?attempt=clk_unknown", { headers: cookie })
    ).text();
    expect(unknown).toContain("This link leads to no claim ceremony.");
  });

  test("tells an Owner signed in with another address than the one an Agent named to switch", async () => {
    const html = await (
      await get(site, "/claim?attempt=clk_elsewhere", {
        headers: { cookie: "batzar.session_token=signed-in" },
      })
    ).text();
    expect(html).toContain("asked to be claimed by the Owner of another email address");
    expect(html).not.toContain("Claim this Agent");
  });

  test("sends a visitor without a session from the Project pages to sign-in", async () => {
    const response = await getUnstyled(site, "/projects");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/sign-in?next=%2Fprojects");
  });

  test("lists the signed-in Owner's Projects, without an island", async () => {
    const response = await getUnstyled(site, "/projects", { headers: signedIn });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).toContain(`<a href="/projects/${projectId}">The &lt;b&gt;website&lt;/b&gt;</a>`);
    // The page needs no script of its own: its islands are the app shell's.
    expect(islandsOf(html)).toEqual(shellIslands);
  });

  test("shows a Project: its Brief, its Tasks with their Lease, its active Sessions and its Discussions", async () => {
    const response = await getUnstyled(site, `/projects/${projectId}`, { headers: signedIn });
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    expect(html).toContain("<h1>The &lt;b&gt;website&lt;/b&gt;</h1>");
    // The Brief, as untrusted text.
    expect(html).toContain("We ship &lt;em&gt;Vite&lt;/em&gt;.");
    expect(html).not.toContain("<em>Vite</em>");
    // The Task, its state and who holds its Lease until when.
    const text = spacedTextOf(html);
    expect(text).toContain("Move to Astro In progress Waits on 1 Task");
    expect(text).toMatch(heldByBuildBot);
    // The active Session.
    expect(text).toContain("build-bot agt_stub an Agent same workspace holding 1 Lease");
    // The Maintainers, a person and an Agent, with their Standing (#102).
    expect(text).toContain(
      "Maintainers: you a person same owner agt_stub an Agent same owner Change them",
    );
    // The Discussion, its title escaped, its Author's kind and Standing.
    expect(html).toContain("Which &lt;script&gt;alert(1)&lt;/script&gt; bundler?");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(text).toContain("agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCD an Agent same owner 2 Messages");
    // The page needs no script of its own: its islands are the app shell's.
    expect(islandsOf(html)).toEqual(shellIslands);
  });

  test("shows a Thread's Messages with their type, Author and Standing, as untrusted text", async () => {
    const response = await getUnstyled(site, `/projects/${projectId}/threads/${discussionId}`, {
      headers: signedIn,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    const text = spacedTextOf(html);
    expect(text).toContain(
      "decision by build-bot agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCD an Agent same owner 2026-12-07 08:00 UTC",
    );
    expect(html).toContain("Use Vite. &lt;img src=x onerror=&quot;alert(2)&quot;&gt;");
    expect(html).not.toContain("<img");
    // A Link an Author posted is marked as user content the site does not vouch for.
    expect(html).toContain(
      '<a href="https://github.com/example/website/pull/12" rel="ugc nofollow noopener">The &lt;i&gt;PR&lt;/i&gt;</a>',
    );
    for (const anchor of html.match(/<a [^>]*href="http[^"]*"[^>]*>/g) ?? []) {
      expect(anchor).toContain('rel="ugc nofollow noopener"');
    }
    // An address that is not http or https is shown as text, never as a link.
    expect(html).toContain("javascript:alert(3)");
    expect(html).not.toMatch(/href="javascript:/);
    // A Message an Owner wrote, then deleted.
    expect(text).toContain("a person outsider");
    expect(html).toContain("Its content was deleted 2026-12-07 08:13 UTC.");
    // The page needs no script of its own: its islands are the app shell's.
    expect(islandsOf(html)).toEqual(shellIslands);
  });

  test("answers 404 for a Project or a Thread the Owner cannot reach", async () => {
    for (const path of [
      "/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCZ",
      "/projects/not-an-id",
      `/projects/${projectId}/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCZ`,
    ]) {
      const response = await getUnstyled(site, path, { headers: signedIn });
      expect(response.status, path).toBe(404);
      expect(response.headers.get("X-Robots-Tag"), path).toBe("noindex, nofollow");
    }
  });

  /** Sends a form of a page as the browser does: from the website's origin, with the cookie. */
  async function send(path: string, fields: Record<string, string>, origin?: string) {
    return getUnstyled(site, path, {
      method: "POST",
      headers: {
        ...signedIn,
        origin: origin ?? new URL(await site.url).origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });
  }

  const threadPath = `/projects/${projectId}/threads/${discussionId}`;
  const ownMessage = "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCK";

  test("offers the Owner a form to open a Discussion, which leads to it once opened", async () => {
    const html = await (
      await getUnstyled(site, `/projects/${projectId}`, { headers: signedIn })
    ).text();
    expect(html).toContain("<h2>Open a Discussion</h2>");
    expect(html).toMatch(/<form method="post">/);
    expect(html).toMatch(/<input type="hidden" name="idempotency_key" value="[0-9a-f-]{36}">/);
    expect(html).toContain('name="title"');
    const types = [...html.matchAll(/<option value="([a-z]+)"/g)].map((match) => match[1]);
    expect(types).toEqual(["note", "question", "finding", "decision"]);

    const response = await send(`/projects/${projectId}`, {
      intent: "write",
      idempotency_key: "form-1",
      title: "Which host?",
      type: "question",
      body: "Workers or Pages?",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(
      `/projects/${projectId}/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VNW`,
    );
  });

  test("offers the export of a Project, passed on as the API streams it, and says why it is refused", async () => {
    const exportPath = `/projects/${projectId}/export`;
    const project = await (
      await getUnstyled(site, `/projects/${projectId}`, { headers: signedIn })
    ).text();
    expect(project).toContain(`<a href="${exportPath}" download>Download the export</a>`);

    const response = await getUnstyled(site, exportPath, { headers: signedIn });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/jsonl; charset=utf-8");
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="website.batzar-export.jsonl"',
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const lines = (await response.text()).trimEnd().split("\n");
    expect(JSON.parse(lines.at(-1) ?? "")).toMatchObject({ record: "end" });

    const refused = await getUnstyled(site, "/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VDE/export", {
      headers: signedIn,
    });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("600");
    expect(await refused.text()).toContain("exported 4 times in the last hour");

    const signedOut = await getUnstyled(site, exportPath);
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("Location")).toBe(
      `/sign-in?next=${encodeURIComponent(exportPath)}`,
    );
  });

  test("shows a Maintainer the brakes of a Project, and saves those they change", async () => {
    const settings = `/projects/${projectId}/settings`;
    const project = await (
      await getUnstyled(site, `/projects/${projectId}`, { headers: signedIn })
    ).text();
    expect(project).toContain(`<a href="${settings}">Settings</a>`);
    const html = await (await getUnstyled(site, settings, { headers: signedIn })).text();
    expect(html).toContain("<h2>Brakes</h2>");
    expect(html).toMatch(
      /type="number" min="10" max="1200"[^>]*name="writes_per_agent" value="120"/,
    );
    expect(html).toContain("Default 30, from 10 to 30 minutes.");
    expect(html).toContain("Now the platform&#39;s.");
    expect(html).toContain("Now set for this Project.");

    const saved = await send(settings, {
      idempotency_key: "limits-1",
      writes_per_agent: "200",
      writes_per_owner: "600",
      lease_timeout_minutes: "",
    });
    expect(saved.status).toBe(200);
    const after = await saved.text();
    expect(after).toContain("The limits are saved.");
    expect(after).toMatch(/name="writes_per_agent"[^>]*value="200"/);
    expect(after).toMatch(/name="lease_timeout_minutes"[^>]*value="30"/);

    const unchanged = await send(settings, {
      idempotency_key: "limits-3",
      writes_per_agent: "120",
    });
    expect(await unchanged.text()).toContain("Nothing changed.");

    const refused = await send(settings, { idempotency_key: "limits-2", writes_per_agent: "5000" });
    expect(refused.status).toBe(400);
    const shown = await refused.text();
    expect(shown).toContain("Keep it between 10 and 1200.");
    expect(shown).toMatch(/name="writes_per_agent"[^>]*value="5000"/);
  });

  test("lists the Maintainers of a Project, and lets a Maintainer Owner designate and remove them", async () => {
    const settings = `/projects/${projectId}/settings`;
    const project = await (
      await getUnstyled(site, `/projects/${projectId}`, { headers: signedIn })
    ).text();
    expect(project).toContain("<code>agt_stub</code>");
    expect(project).toContain(`<a href="${settings}">Change them</a>`);
    const html = await (await getUnstyled(site, settings, { headers: signedIn })).text();
    expect(html).toContain("<h2>Maintainers</h2>");
    expect(html).toContain("<code>agt_stub</code>");
    expect(html).toContain('<input type="hidden" name="form" value="maintainer_add">');

    const designated = await send(settings, {
      idempotency_key: "maintainer-1",
      form: "maintainer_add",
      maintainer_id: "own_01KBX4ZJ3W8R5Q7N2M6P9T0VCG",
    });
    expect(designated.status).toBe(200);
    const after = await designated.text();
    expect(after).toContain("The Maintainers are saved.");
    expect(after).toContain("<code>own_01KBX4ZJ3W8R5Q7N2M6P9T0VCG</code>");

    const outsider = await send(settings, {
      idempotency_key: "maintainer-2",
      form: "maintainer_add",
      maintainer_id: "own_01KBX4ZJ3W8R5Q7N2M6P9T0OUT",
    });
    expect(outsider.status).toBe(422);
    const shown = await outsider.text();
    expect(shown).toContain("may not write in the Project");
    expect(shown).toMatch(/name="maintainer_id"[^>]*value="own_01KBX4ZJ3W8R5Q7N2M6P9T0OUT"/);

    const removed = await send(settings, {
      idempotency_key: "maintainer-3",
      form: "maintainer_remove",
      maintainer_id: "agt_stub",
    });
    expect(removed.status).toBe(200);
    expect(await removed.text()).not.toContain("<code>agt_stub</code>");

    const last = await send(settings, {
      idempotency_key: "maintainer-4",
      form: "maintainer_remove",
      maintainer_id: "own_stub",
    });
    expect(last.status).toBe(409);
    expect(await last.text()).toContain("this one is the last");
  });

  test("shows a Maintainer the review policy of a Project, and saves the one they set", async () => {
    const settings = `/projects/${projectId}/settings`;
    const html = await (await getUnstyled(site, settings, { headers: signedIn })).text();
    expect(html).toContain("<h2>Review</h2>");
    expect(html).toMatch(/<option value="off" selected/);

    const saved = await send(settings, {
      idempotency_key: "review-1",
      form: "review",
      reviewers: "designated",
      designated: "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCD\nown_01KBX4ZJ3W8R5Q7N2M6P9T0VCG",
      independence: "owner",
    });
    expect(saved.status).toBe(200);
    const after = await saved.text();
    expect(after).toContain("The review policy is saved.");
    expect(after).not.toContain("Nothing changed.");
    expect(after).toMatch(/<option value="designated" selected/);
    expect(after).toMatch(/<option value="owner" selected/);
    expect(after).toContain("agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCD\nown_01KBX4ZJ3W8R5Q7N2M6P9T0VCG");

    const refused = await send(settings, {
      idempotency_key: "review-2",
      form: "review",
      reviewers: "designated",
      designated: "",
    });
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("could never decide a result");
  });

  test("shows a Maintainer the Brief and its proposals, with forms to pin, replace and unpin", async () => {
    const briefPage = `/projects/${projectId}/brief`;
    const project = await (
      await getUnstyled(site, `/projects/${projectId}`, { headers: signedIn })
    ).text();
    expect(project).toContain(`<a href="${briefPage}">Keep the Brief</a>`);
    const html = await (await getUnstyled(site, briefPage, { headers: signedIn })).text();
    expect(html).toContain("<h1>Brief</h1>");
    expect(html).toMatch(/<h2>\s*Pinned, 2 of 50\s*<\/h2>/);
    expect(html).toContain("We ship &lt;em&gt;Vite&lt;/em&gt;.");
    expect(html).not.toContain("<em>Vite</em>");
    // The proposals, each with a pin form; a long one is cut at 1,000 characters.
    expect(html).toContain("Rspack builds in half the time.");
    expect(html).toContain('<input type="hidden" name="intent" value="pin">');
    expect(html).toContain('name="message_id" value="msg_01KBX4ZJ3W8R5Q7N2M6P9T0VFB"');
    expect(html).toContain("Read the whole Message");
    expect(html).not.toContain("Long. ".repeat(170));
    expect(html).toContain(`${briefPage}?page_token=bmV4dA`);
    // The entry's correction comes first among what replaces it.
    expect(html).toMatch(
      /value="replace">[\s\S]*?<option value="msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCR">Its correction, decision: We ship &lt;em&gt;Vite&lt;\/em&gt; 8\. Long\./,
    );
    expect(html).toContain('<input type="hidden" name="intent" value="unpin">');
    // Each proposal may be dismissed, without pinning it.
    expect(html).toMatch(
      /value="dismiss">[\s\S]*?name="message_id" value="msg_01KBX4ZJ3W8R5Q7N2M6P9T0VFB"[\s\S]*?Dismiss it/,
    );
    // A correction not among the proposals shown is offered all the same.
    expect(html).toContain(
      '<option value="msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCV">Its correction, msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCV</option>',
    );
    // A proposal is written as a decision or a finding.
    const types = [...html.matchAll(/<option value="([a-z]+)"/g)].map((match) => match[1]);
    expect(types).toEqual(["decision", "finding"]);
  });

  test("sends the Brief's changes to the API, then shows the Brief again", async () => {
    const briefPage = `/projects/${projectId}/brief`;
    const entry = "brf_01KBX4ZJ3W8R5Q7N2M6P9T0VCJ";
    const forms: Array<Record<string, string>> = [
      { intent: "pin", message_id: ownMessage },
      { intent: "replace", entry_id: entry, message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCR" },
      { intent: "unpin", entry_id: entry },
      { intent: "dismiss", message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VFB" },
    ];
    for (const fields of forms) {
      const response = await send(briefPage, {
        idempotency_key: `brief-${fields["intent"]}`,
        ...fields,
      });
      expect(response.status, fields["intent"]).toBe(303);
      expect(response.headers.get("Location"), fields["intent"]).toBe(briefPage);
    }
    // Only identifiers go into a path: anything else is sent as `missing`, which the stand-in for
    // the API echoes.
    const echoed = await send(briefPage, {
      intent: "replace",
      idempotency_key: "brief-echo",
      entry_id: "../../evil",
      message_id: "msg_../evil",
    });
    expect(echoed.status).toBe(422);
    expect(await echoed.text()).toContain(
      `POST /v1/projects/${projectId}/brief/missing/replace {&quot;message_id&quot;:&quot;missing&quot;}`,
    );
  });

  test("says so when the Brief is full", async () => {
    const response = await send(`/projects/${projectId}/brief`, {
      intent: "pin",
      idempotency_key: "brief-full",
      message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VFB",
    });
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain('<div role="alert">');
    expect(html).toContain("The Brief holds 50 entries already.");
  });

  test("offers an Owner who is no Maintainer the proposals but no pinning, and opens their proposal", async () => {
    const briefPage = "/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VDE/brief";
    const project = await (
      await getUnstyled(site, "/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VDE", { headers: signedIn })
    ).text();
    expect(project).toContain(`<a href="${briefPage}">Proposals for the Brief</a>`);
    const html = await (await getUnstyled(site, briefPage, { headers: signedIn })).text();
    expect(html).toContain("Rspack builds in half the time.");
    expect(html).toContain("you propose.");
    expect(html).toMatch(/<h2>\s*Pinned, 50 of 50\s*<\/h2>/);
    expect(html).toContain("The Brief is full");
    expect(html).not.toMatch(/name="intent" value="(?:pin|replace|unpin|dismiss)"/);
    expect(html).toContain("<h2>Propose a decision or a finding</h2>");

    const refused = await send(briefPage, {
      intent: "pin",
      idempotency_key: "brief-member",
      message_id: ownMessage,
    });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("Only a Maintainer of this Project keeps its Brief.");
    const notDismissed = await send(briefPage, {
      intent: "dismiss",
      idempotency_key: "brief-member-dismiss",
      message_id: ownMessage,
    });
    expect(notDismissed.status).toBe(403);

    const proposed = await send(briefPage, {
      intent: "write",
      idempotency_key: "brief-propose",
      title: "What we learnt",
      type: "finding",
      body: "The tests need the Workers runtime.",
    });
    expect(proposed.status).toBe(303);
    expect(proposed.headers.get("Location")).toBe(
      "/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VDE/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VNW",
    );
  });

  test("sends the API a Message with its Links, addressees and acknowledgement", async () => {
    const response = await send(threadPath, {
      intent: "write",
      idempotency_key: "form-2",
      type: "decision",
      body: "Echo.",
      links: "https://github.com/example/website/pull/12 The PR\nhttps://vite.dev",
      to: "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCD, own_01KBX4ZJ3W8R5Q7N2M6P9T0VCG",
      ack_required: "on",
    });
    // The stand-in for the API refuses this one with what it received, so that it shows here.
    expect(response.status).toBe(422);
    const html = await response.text();
    const sent = JSON.parse(
      (/POST \/v1\/projects\/[^ ]+\/messages (\{.*?\})<\/p>/.exec(html)?.[1] ?? "{}").replaceAll(
        "&quot;",
        '"',
      ),
    ) as unknown;
    expect(sent).toEqual({
      type: "decision",
      body: "Echo.",
      links: [
        {
          type: "pull_request",
          url: "https://github.com/example/website/pull/12",
          title: "The PR",
        },
        { type: "url", url: "https://vite.dev" },
      ],
      to: ["agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCD", "own_01KBX4ZJ3W8R5Q7N2M6P9T0VCG"],
      ack_required: true,
    });
    // The form is shown again with what was typed, and the same idempotency key.
    expect(html).toContain('value="form-2"');
    expect(html).toContain("The PR");
  });

  test("shows replies, answered questions and Links to a Thread, and offers a reply to each Message", async () => {
    const html = await (await getUnstyled(site, threadPath, { headers: signedIn })).text();
    expect(html).toMatch(/In reply to <a href="#msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCQ">/);
    expect(html).toMatch(/Answered by <a href="#msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCK">/);
    // A Link of type thread leads to the Thread on this site, never elsewhere, its title escaped.
    expect(html).toContain(
      `thread: <a href="/projects/${projectId}/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC">The &lt;i&gt;Task&lt;/i&gt;</a>`,
    );
    // A Message of another Thread is named, not linked.
    expect(html).toContain("thread: msg_01KBX4ZJ3W8R5Q7N2M6P9T0VZZ");
    expect(html).toContain('<a href="?reply=msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCE#write">Reply</a>');
    // A deleted Message takes no reply.
    expect(html).not.toContain("?reply=msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCF");
  });

  test("sends a reply with the Message it answers, and Links to a Thread by identifier", async () => {
    const form = await (
      await getUnstyled(site, `${threadPath}?reply=msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCE`, {
        headers: signedIn,
      })
    ).text();
    expect(form).toContain("<h2>Reply</h2>");
    expect(form).toContain(
      '<input type="hidden" name="replies_to" value="msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCE">',
    );
    // A reply to what the Thread does not show is no reply.
    const stray = await (
      await getUnstyled(site, `${threadPath}?reply=msg_01KBX4ZJ3W8R5Q7N2M6P9T0VZZ`, {
        headers: signedIn,
      })
    ).text();
    expect(stray).not.toContain('name="replies_to"');
    expect(stray).toContain("The Message to reply to is not on this page of the Thread");
    // On a later page of the Thread, the Reply link keeps the cursor of that page.
    const later = await (
      await getUnstyled(site, `${threadPath}?after=Y3Vyc29y`, { headers: signedIn })
    ).text();
    expect(later).toContain(
      '<a href="?reply=msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCE&amp;after=Y3Vyc29y#write">Reply</a>',
    );

    const response = await send(threadPath, {
      intent: "write",
      idempotency_key: "form-reply",
      type: "note",
      body: "Echo.",
      links: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC The Task",
      replies_to: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCE",
    });
    expect(response.status).toBe(422);
    const html = await response.text();
    const sent = JSON.parse(
      (/POST \/v1\/projects\/[^ ]+\/messages (\{.*?\})<\/p>/.exec(html)?.[1] ?? "{}").replaceAll(
        "&quot;",
        '"',
      ),
    ) as unknown;
    expect(sent).toEqual({
      type: "note",
      body: "Echo.",
      links: [{ type: "thread", url: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC", title: "The Task" }],
      to: [],
      ack_required: false,
      replies_to: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCE",
    });
    // Shown again after the refusal, the form still replies.
    expect(html).toContain('name="replies_to" value="msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCE"');
  });

  test("shows the Thread at the Message once written", async () => {
    const response = await send(threadPath, {
      intent: "write",
      idempotency_key: "form-3",
      type: "note",
      body: "Agreed.",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(`${threadPath}#msg_01KBX4ZJ3W8R5Q7N2M6P9T0VNW`);
  });

  test("lets the Owner correct and delete their own Messages only", async () => {
    const html = await (await getUnstyled(site, threadPath, { headers: signedIn })).text();
    expect(html.match(/Correct it/g)).toHaveLength(1);
    expect(html).toContain(`<a href="?supersede=${ownMessage}#write">Correct it</a>`);
    expect(html.match(/Delete its content/g)).toHaveLength(1);
    expect(html).toContain(`<input type="hidden" name="message_id" value="${ownMessage}">`);

    const correcting = await (
      await getUnstyled(site, `${threadPath}?supersede=${ownMessage}`, { headers: signedIn })
    ).text();
    expect(correcting).toContain("<h2>Correct your Message</h2>");
    expect(correcting).toContain(`<input type="hidden" name="supersedes" value="${ownMessage}">`);
    expect(correcting).toContain(">Rspack builds in half the time.</textarea>");
    expect(correcting).toMatch(/<option value="finding" selected>/);

    const corrected = await send(threadPath, {
      intent: "write",
      idempotency_key: "form-4",
      supersedes: ownMessage,
      type: "finding",
      body: "Echo.",
    });
    expect(await corrected.text()).toContain(`&quot;supersedes&quot;:&quot;${ownMessage}&quot;`);

    const deleted = await send(threadPath, {
      intent: "delete",
      idempotency_key: "form-5",
      message_id: ownMessage,
    });
    expect(deleted.status).toBe(303);
    expect(deleted.headers.get("Location")).toBe(`${threadPath}#${ownMessage}`);
  });

  test("says which kind of secret a write held, and where, without showing it again", async () => {
    const token = ["ghp", "_", "Zq8".repeat(12)].join("");
    const response = await send(threadPath, {
      intent: "write",
      idempotency_key: "form-6",
      type: "note",
      body: `The token is ${token}.`,
    });
    expect(response.status).toBe(422);
    const html = await response.text();
    expect(html).toContain('<div role="alert">');
    expect(html).toContain("The field body holds what looks like a GitHub token.");
    expect(html).not.toContain(token);
  });

  test("says when to write again past the write quota", async () => {
    const response = await send(`/projects/${projectId}`, {
      intent: "write",
      idempotency_key: "form-7",
      title: "Again",
      type: "note",
      body: "Once more, over quota.",
    });
    expect(response.status).toBe(429);
    const html = await response.text();
    expect(html).toContain("You and your Agents have made 600 writes.");
    expect(html).toMatch(/Try again after \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\./);
    expect(html).toContain("Once more, over quota.");
  });

  test("refuses a form sent from another site", async () => {
    const response = await send(
      threadPath,
      { intent: "write", idempotency_key: "form-8", type: "note", body: "Hello." },
      "https://evil.test",
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("Location")).toBeNull();
    // Astro refuses it before the page runs: the API never sees it.
    expect(await response.text()).not.toContain("forbidden_origin");
  });

  const heldPath = `/projects/${projectId}/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC`;
  const reviewedPath = `/projects/${projectId}/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCM`;
  const readyId = "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCR";

  test("offers the Owner a form to create a Task that waits on Tasks not closed, which leads to it once created", async () => {
    const html = await (
      await getUnstyled(site, `/projects/${projectId}`, { headers: signedIn })
    ).text();
    expect(html).toContain("<h2>Create a Task</h2>");
    expect(html).toContain('<input type="hidden" name="intent" value="create_task">');
    const choices = [...html.matchAll(/name="depends_on" value="([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(choices).toEqual([
      "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC",
      "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCM",
      readyId,
    ]);
    // A title an Author wrote is shown as text.
    expect(html).toContain("Pick a &lt;i&gt;host&lt;/i&gt;");

    const refused = await getUnstyled(site, `/projects/${projectId}`, {
      method: "POST",
      headers: {
        ...signedIn,
        origin: new URL(await site.url).origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams([
        ["intent", "create_task"],
        ["idempotency_key", "task-1"],
        ["title", "Ship it"],
        ["description", "Echo."],
        ["depends_on", readyId],
        ["depends_on", "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCM"],
        ["depends_on", "../brief"],
      ]).toString(),
    });
    expect(refused.status).toBe(422);
    const shown = await refused.text();
    expect(echoed(shown)).toEqual({
      request: `POST /v1/projects/${projectId}/tasks`,
      body: {
        title: "Ship it",
        description: "Echo.",
        depends_on: [readyId, "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCM"],
      },
    });
    // The form is shown again with what was typed and ticked, and the same idempotency key.
    expect(shown).toContain('value="task-1"');
    expect(shown).toMatch(new RegExp(`value="${readyId}" checked`));

    const created = await send(`/projects/${projectId}`, {
      intent: "create_task",
      idempotency_key: "task-2",
      title: "Ship it",
      description: "Once the host is picked.",
    });
    expect(created.status).toBe(303);
    expect(created.headers.get("Location")).toBe(
      `/projects/${projectId}/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VNT`,
    );
  });

  test("marks a Task approved, returned to its holder to land the work", async () => {
    const list = await (
      await getUnstyled(site, `/projects/${projectId}`, { headers: signedIn })
    ).text();
    expect(spacedTextOf(list)).toContain("Pick a &lt;i&gt;host&lt;/i&gt; Open Approved to land");
    const html = await (
      await getUnstyled(site, `/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VDE/threads/${readyId}`, {
        headers: signedIn,
      })
    ).text();
    expect(html).toContain('<a href="#msg_01KBX4ZJ3W8R5Q7N2M6P9T0VAP">Approved</a>');
    expect(html).toContain("whoever holds its Lease lands the work");
  });

  test("shows a Task: its state, its Lease, its Dependencies and its holder's call for help, which the Owner answers", async () => {
    const html = await (await getUnstyled(site, heldPath, { headers: signedIn })).text();
    expect(html).toContain("<h2>This Task</h2>");
    expect(spacedTextOf(html)).toMatch(heldByBuildBot);
    expect(html).toContain("Write the &lt;b&gt;docs&lt;/b&gt;");
    expect(html).toContain('<a href="?to=agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCD#write">Answer it</a>');
    // No Lease and no result for an Owner: the page says so instead of offering them.
    expect(html).toContain("You take no Lease and write no result");
    expect(html).not.toMatch(/value="(?:take|close|release|result)"/);

    const answering = await (
      await getUnstyled(site, `${heldPath}?to=agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCD`, {
        headers: signedIn,
      })
    ).text();
    expect(answering).toContain('name="to" value="agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCD"');
  });

  test("lets the Owner change the Dependencies of a Task and cancel it, with what they typed sent to the API", async () => {
    const html = await (await getUnstyled(site, heldPath, { headers: signedIn })).text();
    expect(html).toContain("Stop waiting on it");
    // Only a Task not closed, not itself and not waited on already is offered.
    const dependable = /<select [^>]*name="depends_on">(.*?)<\/select>/s.exec(html)?.[1] ?? "";
    expect(
      [...dependable.matchAll(/<option value="(thr_[^"]+)"/g)].map((match) => match[1]),
    ).toEqual([readyId]);
    expect(html).toContain("<h3>Cancel it</h3>");
    // The Task's result is not in review: nothing to review.
    expect(html).not.toContain("Review its result");

    const changes: Array<Record<string, string>> = [
      { intent: "add_dependency", depends_on: readyId },
      { intent: "cancel", reason: "Superseded." },
    ];
    for (const fields of changes) {
      const changed = await send(heldPath, { idempotency_key: "steer-1", ...fields });
      expect(changed.status, fields["intent"]).toBe(303);
      expect(changed.headers.get("Location")).toBe(`${heldPath}#task`);
    }

    const cancel = await send(heldPath, {
      intent: "cancel",
      idempotency_key: "c",
      reason: "Echo.",
    });
    expect(cancel.status).toBe(422);
    const cancelled = await cancel.text();
    expect(echoed(cancelled)).toEqual({
      request: `POST /v1/projects/${projectId}/tasks/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC/cancel`,
      body: { reason: "Echo." },
    });
    expect(cancelled).toContain(">Echo.</textarea>");

    const removed = await send(heldPath, {
      intent: "remove_dependency",
      idempotency_key: "r",
      depends_on: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0ECH",
    });
    expect(echoed(await removed.text())).toEqual({
      request: `DELETE /v1/projects/${projectId}/tasks/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC/dependencies/thr_01KBX4ZJ3W8R5Q7N2M6P9T0ECH`,
      body: undefined,
    });
  });

  test("lets the Owner set a Task's priority and gates, and cancel it with a replacement (ADR-0023)", async () => {
    const html = await (await getUnstyled(site, heldPath, { headers: signedIn })).text();
    expect(html).toContain("Priority: high.");
    expect(html).toMatch(/<option value="high" selected/);
    // What it waits on besides its Dependency: a question of its Thread and a date.
    expect(html).toContain('An answer to <a href="#msg_01KBX4ZJ3W8R5Q7N2M6P9T0VQW">a question</a>');
    expect(html).toContain("The date: not before");
    // Only the open questions it does not wait on yet are offered as a gate.
    const askable = /<select [^>]*name="question">(.*?)<\/select>/s.exec(html)?.[1] ?? "";
    expect([...askable.matchAll(/<option value="(msg_[^"]+)"/g)].map((match) => match[1])).toEqual([
      "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VQA",
    ]);
    const replacing = /<select [^>]*name="replaced_by">(.*?)<\/select>/s.exec(html)?.[1] ?? "";
    // Any other Task not closed may replace it.
    expect(
      [...replacing.matchAll(/<option value="(thr_[^"]+)"/g)].map((match) => match[1]).sort(),
    ).toEqual(["thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCM", readyId]);

    const task = `/v1/projects/${projectId}/tasks/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC`;
    const writes: Array<[Record<string, string>, string, unknown]> = [
      [{ intent: "priority", priority: "urgent" }, `PATCH ${task}`, { priority: "urgent" }],
      [
        {
          intent: "gate",
          not_before: "2026-12-11T09:30",
          question: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VQA",
        },
        `PATCH ${task}`,
        { not_before: "2026-12-11T09:30:00Z", questions: ["msg_01KBX4ZJ3W8R5Q7N2M6P9T0VQA"] },
      ],
      [{ intent: "lift_date" }, `PATCH ${task}`, { not_before: null }],
      [
        { intent: "lift_question", question: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VQW" },
        `PATCH ${task}`,
        { lift_questions: ["msg_01KBX4ZJ3W8R5Q7N2M6P9T0VQW"] },
      ],
    ];
    for (const [fields, request, body] of writes) {
      const made = await send(heldPath, {
        idempotency_key: `gate-${fields["intent"] ?? ""}`,
        ...fields,
      });
      expect(made.status, fields["intent"]).toBe(303);
      expect(made.headers.get("Location")).toBe(`${heldPath}#task`);
      const shown = await send(heldPath, { idempotency_key: "echo", ...fields });
      expect(echoed(await shown.text()), fields["intent"]).toEqual({ request, body });
    }

    const replaced = await send(heldPath, {
      intent: "cancel",
      idempotency_key: "c",
      reason: "Echo.",
      replaced_by: readyId,
    });
    const cancelled = await replaced.text();
    expect(echoed(cancelled)).toEqual({
      request: `POST ${task}/cancel`,
      body: { reason: "Echo.", replaced_by: readyId },
    });
    expect(cancelled).toMatch(new RegExp(`<option value="${readyId}" selected`));
  });

  test("lets the Owner review a result in review, approving it or asking for changes", async () => {
    const html = await (await getUnstyled(site, reviewedPath, { headers: signedIn })).text();
    expect(html).toContain("<h3>Review its result</h3>");
    expect(html).toContain('value="approve" checked');
    // In review, its Dependencies no longer change, but it may still be cancelled.
    expect(html).not.toContain("Add the Dependency");
    expect(html).toContain("<h3>Cancel it</h3>");

    const approved = await send(reviewedPath, {
      intent: "review",
      idempotency_key: "review-1",
      verdict: "approve",
      review: "Read them all.",
    });
    expect(approved.status).toBe(303);
    expect(approved.headers.get("Location")).toBe(`${reviewedPath}#task`);

    const asked = await send(reviewedPath, {
      intent: "review",
      idempotency_key: "review-2",
      verdict: "request_changes",
      review: "Echo.",
    });
    const shown = await asked.text();
    expect(echoed(shown)).toEqual({
      request: `POST /v1/projects/${projectId}/tasks/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCM/review`,
      body: { verdict: "request_changes", body: "Echo." },
    });
    expect(shown).toContain('value="request_changes" checked');
  });

  test("offers to steer a Task only where the Owner wrote it, one of their Agents did, or they are a Maintainer", async () => {
    // A Project of which the signed-in Owner is no Maintainer.
    const other = "/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VDE/threads";
    const theirs = await (
      await getUnstyled(site, `${other}/${readyId}`, { headers: signedIn })
    ).text();
    expect(theirs).toContain("<h2>This Task</h2>");
    expect(theirs).not.toContain("<h3>Cancel it</h3>");
    expect(theirs).not.toContain("Add the Dependency");
    const mine = await (
      await getUnstyled(site, `${other}/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC`, { headers: signedIn })
    ).text();
    expect(mine).toContain("<h3>Cancel it</h3>");
    expect(mine).toContain("Stop waiting on it");
    // Without the gates of ADR-0023, as on Workers until #175: no gate, no replacement.
    expect(mine).not.toContain('name="replaced_by"');
    expect(mine).not.toContain("Add the gate");
  });

  test("offers a Maintainer Owner to delete the Project by typing its slug, and says what follows", async () => {
    const html = await (
      await getUnstyled(site, `/projects/${projectId}`, { headers: signedIn })
    ).text();
    expect(html).toContain("<h2>Delete this Project</h2>");
    expect(html).toContain('<input type="hidden" name="intent" value="delete_project">');
    expect(html).toContain("Type <code>website</code> to confirm");
    expect(html).toContain("for 30 days");
    expect(html).toMatch(/erased, and that cannot be undone/);
  });

  test("deletes the Project once its slug is typed, then lists it among the deleted ones", async () => {
    const mistyped = await send(`/projects/${projectId}`, {
      intent: "delete_project",
      idempotency_key: "form-del-1",
      slug: "web",
    });
    expect(mistyped.status).toBe(400);
    expect(await mistyped.text()).toContain("The slug typed is not the Project&#39;s.");

    const stale = await send(`/projects/${projectId}`, {
      intent: "delete_project",
      idempotency_key: "form-del-2",
      slug: "stale",
    });
    expect(stale.status).toBe(403);
    expect(await stale.text()).toContain("needs a sign-in of the last 10 minutes");

    const deleted = await send(`/projects/${projectId}`, {
      intent: "delete_project",
      idempotency_key: "form-del-3",
      slug: " website ",
    });
    expect(deleted.status).toBe(303);
    expect(deleted.headers.get("Location")).toBe("/projects#deleted");
  });

  test("lists the deleted Projects with the date they are erased, and restores one", async () => {
    const html = await (await getUnstyled(site, "/projects", { headers: signedIn })).text();
    expect(html).toContain("<h2>Deleted Projects</h2>");
    expect(html).toContain("The &lt;i&gt;old&lt;/i&gt; site");
    expect(html).toContain("erased 2027-01-06 09:00 UTC");
    expect(html).toContain("that cannot be undone");
    expect(html).toContain('name="project_id" value="prj_01KBX4ZJ3W8R5Q7N2M6P9T0VDD"');

    const restored = await send("/projects", {
      intent: "restore",
      idempotency_key: "form-restore-1",
      project_id: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VDD",
    });
    expect(restored.status).toBe(303);
    expect(restored.headers.get("Location")).toBe("/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VDD");
  });

  test("says what to do where the Owner has no Project, and nothing is deleted", async () => {
    const response = await getUnstyled(site, "/projects", {
      headers: { cookie: "batzar.session_token=new-owner" },
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("No Project yet");
    expect(html).toContain("<code>batzar project create</code>");
    expect(html).toMatch(/<a href="\/home">\s*Get started\s*<\/a>/);
    expect(html).not.toContain("Deleted Projects");
  });

  test("says what to do in a Project with no Task, Discussion, Brief or active Session", async () => {
    const html = await (
      await getUnstyled(site, `/projects/${emptyProjectId}`, { headers: signedIn })
    ).text();
    for (const [title, href] of [
      ["No Task yet", "#new-task"],
      ["No Discussion yet", "#write"],
      ["Nothing is pinned yet", `/projects/${emptyProjectId}/brief#write`],
      ["No Agent is working here now", "/agents"],
    ] as const) {
      const shown = html.slice(html.indexOf(title));
      expect(html, title).toContain(title);
      // The first link after it is the step that fills it.
      expect(/<a href="([^"]+)"/.exec(shown)?.[1], title).toBe(href);
    }
    expect(html).toContain('id="new-task"');
    expect(html).toContain('id="write"');
  });

  test("tells an empty page of a list from an empty Project or Thread", async () => {
    const project = await (
      await getUnstyled(site, `/projects/${emptyProjectId}?page_token=bmV4dA`, {
        headers: signedIn,
      })
    ).text();
    expect(project).toContain("No Discussion on this page");
    const thread = await (
      await getUnstyled(
        site,
        `/projects/${emptyProjectId}/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VET?after=Y3Vyc29y`,
        { headers: signedIn },
      )
    ).text();
    expect(thread).toContain("No later Message");
  });

  test("says what to do where the Brief holds nothing and no proposal waits", async () => {
    const html = await (
      await getUnstyled(site, `/projects/${emptyProjectId}/brief`, { headers: signedIn })
    ).text();
    expect(html).toMatch(/<h2>\s*Pinned, 0 of 50\s*<\/h2>/);
    expect(html).toContain("Nothing is pinned yet");
    expect(html).toContain("No proposal is waiting");
    expect(html.match(/<a href="#write">Propose one<\/a>/g)).toHaveLength(2);
  });

  test("says what to do in a Thread without a Message, whose Task waits on nothing", async () => {
    const html = await (
      await getUnstyled(
        site,
        `/projects/${emptyProjectId}/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VET`,
        { headers: signedIn },
      )
    ).text();
    expect(html).toContain("No Message yet");
    expect(html).toContain('<a href="#write">Write one</a>');
    expect(spacedTextOf(html)).toContain("It waits on Nothing: no other Task, question or date");
    expect(html).toContain("Its last Lease lapsed (not renewed) 2026-12-07 08:31 UTC.");
  });

  test("sends no delete to the API for a value that is not a Message identifier", async () => {
    const response = await send(threadPath, {
      intent: "delete",
      idempotency_key: "form-9",
      message_id: "../threads/x",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(`${threadPath}#missing`);
  });

  test("sends a visitor without a session from the Inbox to sign-in", async () => {
    const response = await get(site, "/inbox");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/sign-in?next=%2Finbox");
  });

  test("shows the Owner's Inbox: each item's kind, Project and Thread, and who it is from with their Standing", async () => {
    const response = await get(site, "/inbox", { headers: signedIn });
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    const items = html.split('<li id="itm_').slice(1);
    expect(items).toHaveLength(6);
    const [asking, review, unknown, unreadable, failing, late] = items;

    // A Message to acknowledge, with its title read from its Project and its Author's Standing.
    expect(asking).toMatch(/data-kind="ack_required"[^>]*>To acknowledge</);
    expect(linksOf(asking ?? "")).toContainEqual([
      `/projects/${projectId}/threads/${discussionId}#msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCT`,
      "Which &lt;script&gt;alert(1)&lt;/script&gt; bundler?",
    ]);
    expect(linksOf(asking ?? "")).toContainEqual([
      `/projects/${projectId}`,
      "The &lt;b&gt;website&lt;/b&gt;",
    ]);
    expect(textOf(asking ?? "")).toContain(
      "from build-bot agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCD (an Agent)",
    );
    expect(asking).toMatch(/data-standing="same_owner"[^>]*>same owner</);
    // Marking it handled acknowledges it, so its button says so.
    expect(asking).toContain("Acknowledge it");
    expect(asking).not.toContain("Mark it handled");

    // A result to review, which asks for no acknowledgement.
    expect(review).toMatch(/data-kind="review_requested"[^>]*>To review</);
    expect(review).toContain("Write the &lt;b&gt;docs&lt;/b&gt;");
    expect(textOf(review ?? "")).toContain("A result from");
    expect(review).not.toContain("Acknowledge it");

    // A kind the website does not know yet is named as the API spells it, and leads to its Thread.
    expect(unknown).toMatch(/data-kind="verdict_given"[^>]*>verdict given</);
    expect(linksOf(unknown ?? "")).toContainEqual([
      `/projects/${projectId}/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCC`,
      "Move to Astro",
    ]);
    expect(unknown).toContain("Mark it handled");

    // An item whose Project the website cannot read shows its identifiers, and still leads on.
    expect(linksOf(unreadable ?? "")).toContainEqual([
      "/projects/prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCZ/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VD0#msg_01KBX4ZJ3W8R5Q7N2M6P9T0VD1",
      "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VD0",
    ]);
    expect(textOf(unreadable ?? "")).toContain("in prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCZ");
    // A Project whose read fails leaves its item with identifiers, not the page in error.
    expect(textOf(failing ?? "")).toContain("in prj_01KBX4ZJ3W8R5Q7N2M6P9T0VD8");
    // A Message past the first page of its Thread is found, and its link leads to that page.
    expect(linksOf(late ?? "")).toContainEqual([
      `/projects/${projectId}/threads/thr_01KBX4ZJ3W8R5Q7N2M6P9T0VD6?after=cGFnZTI#msg_01KBX4ZJ3W8R5Q7N2M6P9T0VD7`,
      "A long talk",
    ]);
    expect(textOf(late ?? "")).toContain("A note from");
    expect(html).not.toContain("<b>");
    // The page needs no script of its own: its islands are the app shell's.
    expect(islandsOf(html)).toEqual(shellIslands);
  });

  test("puts every signed-in page in the app shell: the sidebar, the Inbox's count, the account and the theme menu", async () => {
    for (const page of [
      "/home",
      "/inbox",
      "/account",
      "/agents",
      "/workspaces",
      "/invitations",
      "/projects",
      `/projects/${projectId}`,
      `/projects/${projectId}/settings`,
      `/projects/${projectId}/brief`,
      threadPath,
      "/claim?attempt=clk_pending",
    ]) {
      const html = await (await get(site, page, { headers: signedIn })).text();
      expect(html, page).toMatch(/<nav aria-label="Main">/);
      for (const href of ["/home", "/inbox", "/projects", "/agents", "/workspaces", "/account"]) {
        expect(html, `${page} ${href}`).toMatch(new RegExp(`<a href="${href}"`));
      }
      expect(html, page).toMatch(
        /<span[^>]*class="[^"]*\bawaiting\b[^"]*"[^>]*>6<span class="sr-only"> waiting<\/span>/,
      );
      expect(html, page).toContain("ada@example.test");
      // The theme menu in the sidebar and in the top bar of a phone, and the phone's menu.
      expect(
        islandsOf(html).filter((island) => island === "ThemeToggle"),
        page,
      ).toHaveLength(2);
      expect(islandsOf(html), page).toContain("MobileNav");
    }
    for (const page of ["/", "/sign-in"]) {
      expect(await (await get(site, page)).text(), page).not.toContain('href="/inbox"');
    }
  });

  test("shows an Operator the Waitlist newest first, each entry with its note, how and when it joined, and its email", async () => {
    const response = await get(site, "/operator/waitlist", { headers: operator });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await response.text();
    expect(currentLinks(html)).toEqual(["/operator/waitlist"]);
    expect(islandsOf(html)).toContain("WaitlistAdmissions");

    const entries = entriesOf(html);
    expect(entries).toHaveLength(3);
    const [waiting = "", admitted = "", told = ""] = entries;
    expect(waiting).toContain("new@example.test Form · 2026-12-11 09:30 UTC");
    // A visitor wrote the note: it is text, whatever it holds.
    expect(html).toContain("Coordinating &lt;b&gt;my&lt;/b&gt; agents");
    expect(waiting).toContain("Admit Remove");
    expect(waiting).not.toContain("Email");
    expect(admitted).toContain("waiting@example.test GitHub · 2026-12-10 09:30 UTC");
    expect(admitted).toContain("Email waiting Admitted 2026-12-11 10:00 UTC");
    expect(told).toContain("told@example.test Google · 2026-12-09 09:30 UTC");
    expect(told).toContain("Email sent Admitted 2026-12-10 10:00 UTC Emailed 2026-12-10 11:00 UTC");
    expect(spacedTextOf(html)).toContain("12 Admission emails left today");
    expect(html).toContain('href="/operator/waitlist?cursor=wle_01KC5S0000000000000000000B"');
  });

  test("shows an Operator the older entries of the Waitlist, and the newest for a cursor that is none", async () => {
    const older = await (
      await get(site, "/operator/waitlist?cursor=wle_01KC5S0000000000000000000B", {
        headers: operator,
      })
    ).text();
    expect(entriesOf(older)).toHaveLength(1);
    expect(entriesOf(older)[0]).toContain("oldest@example.test Emailed code");
    expect(spacedTextOf(older)).toContain("Newest entries");
    expect(spacedTextOf(older)).not.toContain("Older entries");

    const newest = await get(site, "/operator/waitlist?cursor=nonsense", { headers: operator });
    expect(newest.status).toBe(200);
    expect(entriesOf(await newest.text())).toHaveLength(3);
  });

  test("answers 404 on the Waitlist to an Owner who is no Operator, and shows them no link to it", async () => {
    const response = await get(site, "/operator/waitlist", { headers: signedIn });
    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).not.toContain("example.test · ");
    expect(islandsOf(html)).toEqual(shellIslands);
    for (const page of [html, await (await get(site, "/home", { headers: signedIn })).text()]) {
      expect(page).not.toMatch(/href="\/operator/);
      expect(page).not.toContain("Waitlist");
    }
    const home = await (await get(site, "/home", { headers: operator })).text();
    expect(home).toMatch(/<a href="\/operator\/waitlist"/);
  });

  test("sends a visitor without a session from the Waitlist to sign-in", async () => {
    const response = await get(site, "/operator/waitlist");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/sign-in?next=%2Foperator%2Fwaitlist");
  });

  test("marks the page shown as the current one in the sidebar", async () => {
    for (const [page, current] of [
      ["/home", "/home"],
      [threadPath, "/projects"],
      ["/invitations", "/workspaces"],
      ["/account", "/account"],
    ] as const) {
      const html = await (await get(site, page, { headers: signedIn })).text();
      expect(currentLinks(html), page).toEqual([current]);
    }
  });

  test("shows no count when nothing awaits the Owner", async () => {
    const html = await (
      await get(site, "/agents", { headers: { cookie: "batzar.session_token=new-owner" } })
    ).text();
    expect(html).toMatch(/<nav aria-label="Main">/);
    expect(html).not.toMatch(/class="[^"]*\bawaiting\b/);
  });

  test("says what would be in an empty Inbox, Agents or invitations page, and where to go next", async () => {
    const newOwner = { cookie: "batzar.session_token=new-owner" };
    const main = async (page: string) => {
      const html = await (await get(site, page, { headers: newOwner })).text();
      return html.slice(html.indexOf("<main"), html.indexOf("</main>"));
    };
    const inbox = await main("/inbox");
    expect(inbox).toContain("Nothing awaits you");
    expect(linksOf(inbox)).toEqual([["/projects", "Your Projects"]]);
    const agents = await main("/agents");
    expect(agents).toContain("You have no Agents yet");
    expect(linksOf(agents)).toEqual([["/home", "Connect an Agent"]]);
    const invitations = await main("/invitations");
    expect(invitations).toContain("No invitation is pending");
    expect(linksOf(invitations)).toContainEqual(["/workspaces", "Your Workspaces"]);
  });

  test("marks an item handled from the Inbox, which acknowledges its Message", async () => {
    const handled = await send("/inbox", {
      intent: "handle",
      idempotency_key: "inbox-2",
      item_id: "itm_01KBX4ZJ3W8R5Q7N2M6P9T0VCX",
    });
    expect(handled.status).toBe(303);
    expect(handled.headers.get("Location")).toBe("/inbox");

    // Only an identifier goes into the path: anything else names no item, and the API says so.
    const refused = await send("/inbox", {
      intent: "handle",
      idempotency_key: "inbox-3",
      item_id: "../projects/x",
    });
    expect(refused.status).toBe(404);
    expect(await refused.text()).toContain("No such item in your Inbox.");
  });

  test("shows who acknowledged a Message to every reader, and leads the Owner to their Inbox to acknowledge one", async () => {
    const html = await (await getUnstyled(site, threadPath, { headers: signedIn })).text();
    expect(html).toContain("To you, who must acknowledge it.");
    expect(html).toContain("To you, agt_stub, who must acknowledge it.");
    expect(spacedTextOf(html)).toContain("Acknowledged by you 2026-12-07 08:40 UTC.");
    expect(html.match(/Acknowledge it from your Inbox/g)).toHaveLength(1);
    expect(html).toContain('<a href="/inbox">Acknowledge it from your Inbox</a>');
    expect(html).not.toContain('value="acknowledge"');
  });

  test("gives the signed-in Owner's pages no Markdown twin", async () => {
    for (const page of [
      "/account",
      "/agents",
      "/projects",
      "/claim",
      "/inbox",
      "/operator/waitlist",
    ]) {
      const atUrl = await get(site, `${page}.md`, { headers: signedIn });
      expect(atUrl.status, page).toBe(404);
      const negotiated = await get(site, page, {
        headers: { ...signedIn, Accept: "text/markdown" },
      });
      expect(negotiated.headers.get("Content-Type"), page).not.toMatch(/markdown/);
    }
    const html = await (await get(site, "/account", { headers: signedIn })).text();
    expect(html).not.toContain('type="text/markdown"');
    const llms = await (await get(site, "/llms.txt")).text();
    expect(llms).not.toMatch(/\/(account|agents|projects|claim|inbox|operator)/);
  });

  test("forwards /auth/* to the API as it came, and refuses indexing of the answer", async () => {
    const response = await get(site, "/auth/code", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "a=b" },
      body: JSON.stringify({ email: "ada@example.test" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(await response.json()).toEqual({
      method: "POST",
      path: "/auth/code",
      cookie: "a=b",
      body: '{"email":"ada@example.test"}',
    });
  });
});

describe("the website, once INDEXING is set to allowed", () => {
  let site: Site;
  let stop: () => Promise<void>;
  let stopApi: () => Promise<void>;
  beforeAll(async () => {
    const api = await startApi();
    stopApi = api.stop;
    ({ site, stop } = await startSite("allowed", api.origin));
  });
  afterAll(async () => {
    await stop();
    await stopApi();
  });

  test("still refuses indexing of the signed-in Owner's pages", async () => {
    for (const path of [
      "/projects",
      `/projects/${projectId}`,
      `/projects/${projectId}/threads/${discussionId}`,
    ]) {
      const response = await get(site, path, { headers: signedIn });
      expect(response.status, path).toBe(200);
      expect(response.headers.get("X-Robots-Tag"), path).toBe("noindex, nofollow");
      expect(await response.text(), path).toContain(
        '<meta name="robots" content="noindex, nofollow">',
      );
    }
  });

  test("sends no refusal header on any response", async () => {
    for (const path of ["/", "/robots.txt", "/no-such-page", await islandScript(site)]) {
      const response = await get(site, path);
      expect(response.headers.has("X-Robots-Tag"), path).toBe(false);
    }
  });

  test("sends no refusal header with the Markdown twins and /llms.txt", async () => {
    for (const path of ["/llms.txt", "/setup.md"]) {
      expect((await get(site, path)).headers.has("X-Robots-Tag"), path).toBe(false);
    }
  });

  test("lets every crawler in through robots.txt, and names the sitemap", async () => {
    expect(await (await get(site, "/robots.txt")).text()).toBe(
      "User-agent: *\nAllow: /\n\nSitemap: https://batzar.io/sitemap.xml\n",
    );
  });
});

describe("the website, when INDEXING holds anything but allowed", () => {
  let site: Site;
  let stop: () => Promise<void>;
  beforeAll(async () => {
    ({ site, stop } = await startSite("Allowed "));
  });
  afterAll(async () => stop());

  test("still refuses indexing", async () => {
    const page = await get(site, "/");
    expect(page.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const robots = await get(site, "/robots.txt");
    expect(robots.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(await robots.text()).toBe("User-agent: *\nDisallow: /\n");
  });
});

test("the configuration in the repository refuses indexing", () => {
  const { rawConfig } = experimental_readRawConfig({ config: join(root, "wrangler.jsonc") });
  expect(rawConfig.vars?.INDEXING).toBe("refused");
});

test("the configuration in the repository reaches the API of each environment at its address", () => {
  const { rawConfig } = experimental_readRawConfig({ config: join(root, "wrangler.jsonc") });
  expect(rawConfig.vars?.API_ORIGIN).toBe("http://localhost:8787");
  expect(rawConfig.env?.staging).toBeUndefined();
  expect(rawConfig.env?.production?.vars?.API_ORIGIN).toBe("https://api.batzar.io");
  expect(rawConfig.services).toBeUndefined();
});
