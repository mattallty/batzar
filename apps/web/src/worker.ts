import { handle } from "@astrojs/cloudflare/handler";
import { applyIndexing, readIndexing } from "./indexing.ts";

/**
 * The Worker entrypoint: Astro's handler, with the indexing policy applied to every response it
 * renders. Static files skip the Worker: `integrations/indexing.ts` covers them.
 *
 * `/auth/*` goes to the API Worker as it came, so that Owner sign-in answers on the website's
 * origin and its cookies belong to the website (ADR-0012).
 */
export default {
  async fetch(request, env, context) {
    if (new URL(request.url).pathname.startsWith("/auth/")) {
      return applyIndexing(await env.API.fetch(request), "refused");
    }
    const response = await handle(request, env, context);
    return applyIndexing(response, readIndexing(env.INDEXING));
  },
} satisfies ExportedHandler<Env>;
