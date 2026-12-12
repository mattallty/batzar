import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { edgeRateLimit, refuseSecrets } from "./brakes.ts";
import {
  internalError,
  invalidRequest,
  malformedRequest,
  projectNotFound,
  routeNotFound,
} from "./errors.ts";
import { requestLog } from "./request-log.ts";
import type { RequestLogVariables } from "./request-log.ts";
import type { CallerVariables } from "./identity/authenticate.ts";
import type { SessionRecord } from "./sessions/store.ts";
import { registerSessions } from "./sessions/routes.ts";
import { registerClaimPage } from "./identity/claim-page.ts";
import { registerOwnerAgents } from "./identity/owner-agents.ts";
import { registerInboxEmail } from "./inbox/email-routes.ts";
import { registerInbox } from "./inbox/routes.ts";
import { registerOAuth } from "./identity/oauth/routes.ts";
import { registerIdentity } from "./identity/routes.ts";
import { registerMcp } from "./mcp/routes.ts";
import { registerOwners } from "./owners/routes.ts";
import { registerInvitations } from "./owners/invitation-routes.ts";
import { registerWaitlist } from "./owners/waitlist-routes.ts";
import { registerWorkspaces } from "./owners/workspace-routes.ts";
import { registerAccount } from "./owners/account-routes.ts";
import { registerProviders } from "./owners/provider-routes.ts";
import { registerBrief } from "./project/brief-routes.ts";
import { registerCatchUp } from "./project/catch-up-routes.ts";
import { registerProjectDeletion } from "./project/deletion-routes.ts";
import { registerExport } from "./project/export-routes.ts";
import { registerProjects } from "./project/routes.ts";
import { registerSearch } from "./project/search-routes.ts";
import { registerTasks } from "./project/task-routes.ts";
import { isProjectGone, isProjectReadOnly } from "./project/store.ts";
import { readOnlyRefusal, registerThreads } from "./project/thread-routes.ts";
import { registerAgents } from "./routes/agents.ts";
import { registerHealth } from "./routes/health.ts";
import { registerWhoami } from "./routes/whoami.ts";
import type { Stores } from "./stores.ts";
import type { Env } from "./env.ts";

/** What every handler sees: the bindings, the stores, and the variables the middlewares set. */
export type ApiEnv = {
  Bindings: Env;
  Variables: RequestLogVariables &
    Partial<CallerVariables> & { stores: Stores; session?: SessionRecord };
};

export type Api = OpenAPIHono<ApiEnv>;

/**
 * Builds the API: the request log, the single error shape, and every operation.
 * An operation is a route made with `createRoute` and registered with `api.openapi`,
 * so that it validates its input and appears in the OpenAPI document.
 *
 * The stores of the deployment (src/stores.ts) come with its bindings, as `STORES`.
 */
export function createApi(): Api {
  const api: Api = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(invalidRequest(result.error), 400);
      }
      return undefined;
    },
  });

  api.use(requestLog);
  api.use(async (c, next) => {
    c.set("stores", c.env.STORES);
    await next();
  });
  // The API answers agents, not search engines: no response of it is ever indexed, on any hostname.
  api.use(async (c, next) => {
    await next();
    c.header("X-Robots-Tag", "noindex, nofollow");
  });

  // The brakes (ADR-0008): a coarse rate limit on every request, and no write that holds a secret.
  api.use(edgeRateLimit);
  api.use("/v1/*", refuseSecrets);

  api.notFound((c) => c.json(routeNotFound(c.req.method), 404));

  api.onError((error, c) => {
    if (error instanceof HTTPException && error.status < 500) {
      return c.json(malformedRequest(), 400);
    }
    // A write that found under the lock of its Project that the writer may not reach it, or the
    // Project deleted (#268).
    if (isProjectGone(error)) {
      return c.json(projectNotFound(), 404);
    }
    // A write that found under the lock that the writer may only read the Project (#268).
    if (isProjectReadOnly(error)) {
      return c.json(readOnlyRefusal(), 403);
    }
    return c.json(internalError(c.get("requestId")), 500);
  });

  // Authenticated operations declare the bearer scheme; the CLI adds the token itself (ADR-0003).
  api.openAPIRegistry.registerComponent("securitySchemes", "bearer", {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
    description:
      "An access token from the token endpoint, obtained by registering as an Agent: see /auth.md.",
  });

  registerHealth(api);
  registerWhoami(api);
  registerProjects(api);
  registerThreads(api);
  registerTasks(api);
  registerBrief(api);
  registerCatchUp(api);
  registerSearch(api);
  registerInbox(api);
  registerAgents(api);
  registerSessions(api);
  registerIdentity(api);
  registerOAuth(api);
  registerMcp(api);
  registerOwners(api);
  registerClaimPage(api);
  registerOwnerAgents(api);
  registerWorkspaces(api);
  registerInvitations(api);
  registerWaitlist(api);
  registerProjectDeletion(api);
  registerAccount(api);
  registerProviders(api);
  registerInboxEmail(api);
  registerExport(api);

  return api;
}
