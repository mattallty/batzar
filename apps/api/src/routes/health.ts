import { createRoute, z } from "@hono/zod-openapi";
import { errorResponse } from "../errors.ts";
import type { Api } from "../app.ts";

const Health = z
  .object({
    status: z.literal("ok").openapi({ description: "Always `ok` when the API answers." }),
  })
  .openapi("Health");

export const healthGet = createRoute({
  method: "get",
  path: "/v1/health",
  operationId: "health_get",
  summary: "Check that the API answers",
  description: "Returns `ok` when the API Worker is up. It needs no authentication.",
  tags: ["health"],
  responses: {
    200: {
      description: "The API answers.",
      content: { "application/json": { schema: Health } },
    },
    default: errorResponse,
  },
});

export function registerHealth(api: Api): void {
  api.openapi(healthGet, (c) => c.json({ status: "ok" as const }, 200));
}
