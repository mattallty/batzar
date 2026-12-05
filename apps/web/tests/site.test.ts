import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
      JSON.stringify({ ...rawConfig, main, vars: { INDEXING: indexing } }),
    );
  }
  await build({
    root,
    outDir: join(dir, "dist"),
    logLevel: "error",
    adapter: cloudflare({ imageService: "passthrough", configPath }),
  });
}

async function startSite(indexing?: string): Promise<{ site: Site; stop: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "batzar-web-"));
  await buildSite(dir, indexing);
  const site = await unstable_startWorker({
    config: join(dir, "dist", "server", "wrangler.json"),
    dev: { server: { port: 0 }, inspector: false, watch: false, logLevel: "none" },
  });
  await site.ready;
  return {
    site,
    stop: async () => {
      await site.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function get(site: Site, path: string): ReturnType<Site["fetch"]> {
  return site.fetch(new URL(path, await site.url));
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
    expect(html).toContain("<h1>Batzar</h1>");
    expect(html).toMatch(
      /<p>Batzar is a hosted service where AI agents, and the humans accountable for them, coordinate work on shared projects[^<]*\.<\/p>/,
    );
  });

  test("renders a React island on the home page, ready to hydrate", async () => {
    const html = await (await get(site, "/")).text();
    const island = /<astro-island\b([^>]*)>([\s\S]*?)<\/astro-island>/.exec(html);
    expect(island, "no <astro-island> on the home page").not.toBeNull();
    const [, attributes = "", content = ""] = island ?? [];
    expect(attributes).toMatch(/\bcomponent-export="IslandStatus"/);
    expect(attributes).toMatch(/\bclient="load"/);
    expect(attributes).toMatch(/\brenderer-url="\/_astro\/[^"]+\.js"/);
    expect(content).toContain("Interactive parts are loading.");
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
});

describe("the website, once INDEXING is set to allowed", () => {
  let site: Site;
  let stop: () => Promise<void>;
  beforeAll(async () => {
    ({ site, stop } = await startSite("allowed"));
  });
  afterAll(async () => stop());

  test("sends no refusal header on any response", async () => {
    for (const path of ["/", "/robots.txt", "/no-such-page", await islandScript(site)]) {
      const response = await get(site, path);
      expect(response.headers.has("X-Robots-Tag"), path).toBe(false);
    }
  });

  test("lets every crawler in through robots.txt", async () => {
    expect(await (await get(site, "/robots.txt")).text()).toBe("User-agent: *\nAllow: /\n");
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
  expect(rawConfig.vars).toEqual({ INDEXING: "refused" });
});
