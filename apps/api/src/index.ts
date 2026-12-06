import { createApi } from "./app.ts";
import { purgeExpiredRegistrations } from "./identity/purge.ts";

export { ProjectObject } from "./project/object.ts";

const api = createApi();

export default {
  fetch: api.fetch,
  scheduled(controller, env, ctx) {
    ctx.waitUntil(purgeExpiredRegistrations(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<Cloudflare.Env>;
