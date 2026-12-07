import { createApi } from "./app.ts";
import { purgeExpiredRegistrations } from "./identity/purge.ts";
import { purgeExpiredSignIns } from "./owners/purge.ts";

export { EmailBudget } from "./email-budget.ts";
export { ProjectObject } from "./project/object.ts";
export { AgentObject } from "./sessions/object.ts";
export { OwnerObject } from "./inbox/owner-object.ts";

const api = createApi();

export default {
  fetch: api.fetch,
  scheduled(controller, env, ctx) {
    ctx.waitUntil(purgeExpiredRegistrations(env, controller.scheduledTime));
    ctx.waitUntil(purgeExpiredSignIns(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<Cloudflare.Env>;
