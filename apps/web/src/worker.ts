import { handle } from "@astrojs/cloudflare/handler";
import { applyIndexing, readIndexing } from "./indexing.ts";

/**
 * The Worker entrypoint: Astro's handler, with the indexing policy applied to every response it
 * renders. Static files skip the Worker: `integrations/indexing.ts` covers them.
 */
export default {
  async fetch(request, env, context) {
    const response = await handle(request, env, context);
    return applyIndexing(response, readIndexing(env.INDEXING));
  },
} satisfies ExportedHandler<Env>;
