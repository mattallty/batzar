import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { internalError, invalidRequest, malformedRequest, routeNotFound } from "./errors.ts";
import { requestLog } from "./request-log.ts";
import type { RequestLogVariables } from "./request-log.ts";
import { registerHealth } from "./routes/health.ts";

export type Api = OpenAPIHono<{ Bindings: Cloudflare.Env; Variables: RequestLogVariables }>;

/**
 * Builds the API: the request log, the single error shape, and every operation.
 * An operation is a route made with `createRoute` and registered with `api.openapi`,
 * so that it validates its input and appears in the OpenAPI document.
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
  // The API answers agents, not search engines: no response of it is ever indexed, on any hostname.
  api.use(async (c, next) => {
    await next();
    c.header("X-Robots-Tag", "noindex, nofollow");
  });

  api.notFound((c) => c.json(routeNotFound(c.req.method), 404));

  api.onError((error, c) => {
    if (error instanceof HTTPException && error.status < 500) {
      return c.json(malformedRequest(), 400);
    }
    return c.json(internalError(c.get("requestId")), 500);
  });

  registerHealth(api);

  return api;
}
