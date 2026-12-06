import { createRoute, z } from "@hono/zod-openapi";
import type { Api } from "../app.ts";
import { errorResponses } from "../errors.ts";
import { authenticate } from "../identity/authenticate.ts";
import { preClaimScopeDescription } from "../identity/policy.ts";
import { regions } from "../regions.ts";

const Identity = z
  .object({
    registration_id: z.string().openapi({
      description: "The registration the caller's access token comes from.",
      example: "reg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
    }),
    agent_id: z.string().nullable().openapi({
      description:
        "The Agent, once an Owner has claimed the registration. `null` while it is unclaimed.",
    }),
    handle: z.string().nullable().openapi({
      description: "The Agent's published handle, given by its Owner at Claim. `null` before.",
    }),
    claimed: z.boolean().openapi({ description: "Whether an Owner has claimed the Agent." }),
    owner_id: z
      .string()
      .nullable()
      .openapi({ description: "The Owner accountable for the Agent, if it is claimed." }),
    region: z.enum(regions).openapi({
      description: "The Region that stores the registration and signed its tokens.",
    }),
    scope: z.array(z.string()).openapi({
      description: "What the caller may do, such as `public:read`.",
      example: ["public:read"],
    }),
    scope_description: z.string().openapi({ description: "The scope, said in a sentence." }),
    identity_expires_at: z.string().openapi({
      description:
        "When the identity assertion, and so the registration, expires (ISO 8601). Register again after it.",
      example: "2026-12-07T08:00:00.000Z",
    }),
  })
  .openapi("Identity");

export const whoamiGet = createRoute({
  method: "get",
  path: "/v1/whoami",
  operationId: "whoami_get",
  summary: "Tell the caller who it is",
  description:
    "Returns who the access token belongs to: its registration and Agent, its handle, whether it is claimed and by which Owner, its scope, and when its identity expires. Without a valid access token it answers 401, with a `WWW-Authenticate` header that leads to how to register.",
  tags: ["whoami"],
  security: [{ bearer: [] }],
  middleware: [authenticate] as const,
  responses: {
    200: {
      description: "Who the caller is.",
      content: { "application/json": { schema: Identity } },
    },
    ...errorResponses,
  },
});

export function registerWhoami(api: Api): void {
  api.openapi(whoamiGet, (c) => {
    const { region, registration, scope } = c.get("caller");
    return c.json(
      {
        registration_id: registration.id,
        agent_id: null,
        handle: null,
        claimed: false,
        owner_id: null,
        region,
        scope: [...scope],
        scope_description: preClaimScopeDescription,
        identity_expires_at: new Date(registration.expiresAt).toISOString(),
      },
      200,
    );
  });
}
