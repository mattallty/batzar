import { readFile, writeFile } from "node:fs/promises";
import type { AstroIntegration } from "astro";
import { z } from "zod";
import { headersRule, readIndexing } from "../src/indexing.ts";

const BuiltWorkerConfig = z.object({ vars: z.record(z.string(), z.unknown()).optional() });

/**
 * The bundles under `/_astro/` are served without running the Worker (`run_worker_first` in
 * `wrangler.jsonc`), so its indexing policy does not reach them. This integration writes the same policy into `_headers` once the site is built, from
 * the `INDEXING` setting of the Worker configuration that the build produced.
 */
export function indexing(): AstroIntegration {
  return {
    name: "batzar:indexing",
    hooks: {
      "astro:build:done": async ({ dir, logger }) => {
        const workerConfig = BuiltWorkerConfig.parse(
          JSON.parse(await readFile(new URL("../server/wrangler.json", dir), "utf8")),
        );
        const policy = readIndexing(workerConfig.vars?.INDEXING);
        const rule = headersRule(policy);
        if (rule === undefined) {
          logger.info("Indexing is allowed: static files carry no refusal.");
          return;
        }
        const path = new URL("./_headers", dir);
        const existing = await readFile(path, "utf8").catch(() => "");
        await writeFile(path, existing === "" ? rule : `${existing.trimEnd()}\n\n${rule}`);
        logger.info("Indexing is refused: static files carry X-Robots-Tag.");
      },
    },
  };
}
