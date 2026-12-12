import { z } from "zod";
import { Scope } from "./claim.ts";
import type { Api } from "../api.ts";
import { ApiFailure } from "./failure.ts";

/** An Agent as its Owner sees it. */
export const OwnedAgent = z.object({
  id: z.string(),
  handle: z.string(),
  scope: Scope,
  scope_description: z.string(),
  created_at: z.string(),
  last_active_at: z.string().nullable(),
  identity_expires_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
});

export type OwnedAgent = z.infer<typeof OwnedAgent>;

/** What the API's `GET /auth/agents` says: the Owner's Agents, and what a scope is chosen from. */
export const AgentsPage = z.object({
  agents: z.array(OwnedAgent),
  count: z.number(),
  limit: z.number(),
  workspaces: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() })),
  projects: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string() })),
});

export type AgentsPage = z.infer<typeof AgentsPage>;

/** The signed-in Owner's Agents, asked of the API with the Owner's cookies. */
export async function readAgents(api: Api, request: Request): Promise<AgentsPage> {
  const response = await api.fetch(
    new Request(new URL("/auth/agents", request.url), {
      headers: { cookie: request.headers.get("cookie") ?? "" },
    }),
  );
  if (!response.ok) {
    throw new ApiFailure(response, "GET /auth/agents");
  }
  return AgentsPage.parse(await response.json());
}
