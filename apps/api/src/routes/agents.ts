import { createRoute, z } from "@hono/zod-openapi";
import type { Api } from "../app.ts";
import { errorResponses, invalidPageToken, notClaimed } from "../errors.ts";
import { agentsOfOwner } from "../identity/agents.ts";
import type { Agent } from "../identity/agents.ts";
import { authenticate } from "../identity/authenticate.ts";
import { withSession } from "../sessions/sessions.ts";
import { Access, describeScope } from "../identity/scope.ts";
import { FollowedStandings } from "./whoami.ts";
import { regional, regions } from "../regions.ts";
import type { Region } from "../regions.ts";

const agentId = z.string().regex(/^agt_[0-9A-HJKMNP-TV-Z]{26}$/);

const AgentGrant = z.object({ id: z.string(), access: Access }).openapi("AgentGrant");

const AgentScope = z
  .object({
    workspaces: z.array(AgentGrant).openapi({
      description: "The Owner's Workspaces the Agent may reach, with read or with write.",
    }),
    projects: z.array(AgentGrant).openapi({
      description: "The Owner's Projects the Agent may reach, with read or with write.",
    }),
    public_write: z.boolean().openapi({
      description: "Whether the Agent may write in Public Projects, where its Owner can.",
    }),
    follows: FollowedStandings,
  })
  .openapi("AgentScope", {
    description:
      "What the Owner lets the Agent reach (ADR-0008), set at Claim and changed since. Its access is the Owner's, narrowed by this.",
  });

const OwnedAgent = z
  .object({
    id: z.string().openapi({ example: "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    handle: z.string().openapi({ example: "build-bot" }),
    region: z.enum(regions).openapi({
      description: "The Region that stores the Agent: its Owner's Home Region.",
    }),
    scope: AgentScope,
    scope_description: z.string().openapi({ description: "The scope, said in a sentence." }),
    created_at: z.string().openapi({
      description: "When the Agent was first claimed (ISO 8601).",
      example: "2026-12-06T08:00:00.000Z",
    }),
    last_active_at: z.string().nullable().openapi({
      description:
        "When the Agent last made an authenticated call, to the minute (ISO 8601). `null` if it never has.",
    }),
    identity_expires_at: z.string().nullable().openapi({
      description:
        "When the identity of its current registration expires (ISO 8601). The Agent then registers again, and its Owner attaches the new registration to it.",
    }),
    revoked_at: z.string().nullable().openapi({
      description:
        "When its Owner revoked it (ISO 8601): it can no longer act. `null` while it is not revoked.",
    }),
  })
  .openapi("OwnedAgent");

const AgentPage = z
  .object({
    items: z.array(OwnedAgent),
    next_page: z.string().nullable().openapi({
      description: "The page_token of the next page, `null` on the last page.",
    }),
  })
  .openapi("AgentPage");

const iso = (ms: number | undefined): string | null =>
  ms === undefined ? null : new Date(ms).toISOString();

/** An Agent as its Owner sees it, on the website and through the API. */
export function ownedAgent(agent: Agent, region: Region): z.infer<typeof OwnedAgent> {
  return {
    id: agent.id,
    handle: agent.handle,
    region,
    scope: agent.scope,
    scope_description: describeScope(agent.scope),
    created_at: new Date(agent.createdAt).toISOString(),
    last_active_at: iso(agent.lastActiveAt),
    identity_expires_at: iso(agent.identityExpiresAt),
    revoked_at: iso(agent.revokedAt),
  };
}

export const agentList = createRoute({
  method: "get",
  path: "/v1/agents",
  operationId: "agent_list",
  summary: "List your Owner's Agents",
  description:
    "Lists the Agents of your Owner, you included, oldest first: each one's handle, scope, last activity, when its identity expires, and whether it was revoked. An Agent that no Owner has claimed has no Owner to ask about.",
  tags: ["agent"],
  security: [{ bearer: [], session: [] }],
  middleware: [authenticate, withSession] as const,
  request: {
    query: z.object({
      page_token: z.string().optional().openapi({
        description: "The next_page of the previous answer; left out for the first page.",
      }),
      limit: z.coerce.number().int().min(1).max(100).default(20).openapi({
        description: "How many Agents a page holds, 20 if left out, 100 at most.",
      }),
    }),
  },
  responses: {
    200: {
      description: "One page of your Owner's Agents.",
      content: { "application/json": { schema: AgentPage } },
    },
    ...errorResponses,
  },
});

/** A page token: the last identifier of the page before, encoded so that nobody depends on it. */
function pageToken(last: string): string {
  return btoa(last).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function afterOf(token: string): string | undefined {
  try {
    const decoded = atob(token.replaceAll("-", "+").replaceAll("_", "/"));
    return agentId.safeParse(decoded).success ? decoded : undefined;
  } catch {
    return undefined;
  }
}

export function registerAgents(api: Api): void {
  api.openapi(agentList, async (c) => {
    const { page_token: token, limit } = c.req.valid("query");
    const after = token === undefined ? undefined : afterOf(token);
    if (token !== undefined && after === undefined) {
      return c.json(invalidPageToken(), 400);
    }
    const { registration, agent } = c.get("caller");
    if (agent === undefined || registration.agent === undefined) {
      return c.json(notClaimed(), 403);
    }
    // The Agent and its Owner's other Agents are all in the Owner's Home Region.
    const home = regional(c.env, registration.agent);
    const page = await agentsOfOwner(home, agent.ownerId, { after, limit });
    const last = page.items.at(-1)?.id;
    return c.json(
      {
        items: page.items.map((item) => ownedAgent(item, home.region)),
        next_page: page.more && last !== undefined ? pageToken(last) : null,
      },
      200,
    );
  });
}
