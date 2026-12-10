import type { Context } from "hono";
import type { Api, ApiEnv } from "../app.ts";
import { currentOwner } from "../owners/routes.ts";
import { projectsOfOwner } from "../project/projects.ts";
import { regional } from "../regions.ts";
import { ownedAgent } from "../routes/agents.ts";
import { agentsOfOwner, changeScope, countAgents, findAgent, revokeAgent } from "./agents.ts";
import {
  checkScope,
  failure,
  ownerOfChange,
  readJson,
  ScopeChoice,
  workspacesOf,
} from "./claim-page.ts";
import { agentsPerOwner } from "./policy.ts";

/**
 * The Owner's Agents page's operations (ADR-0005): the list of their Agents, revocation, and the
 * change of an Agent's scope after the Claim. Like the claim page, they answer on the website's
 * origin with the Owner's session cookie, outside `/v1` and the OpenAPI document. What they change
 * applies to the Agent's next call, which reads its Agent every time.
 *
 * - `GET /auth/agents` says what the page needs: the Owner's Agents, revoked ones included, and
 *   the Workspaces and Projects to choose a scope from.
 * - `POST /auth/agents/:id/revoke` revokes an Agent, for good.
 * - `POST /auth/agents/:id/scope` sets an Agent's scope.
 */
type AgentsContext = Context<ApiEnv>;

function agentNotFound(c: AgentsContext) {
  return failure(
    c,
    404,
    "agent_not_found",
    "You have no Agent with this identifier that is not revoked.",
    "Choose among the Agents the page lists.",
  );
}

export function registerOwnerAgents(api: Api): void {
  api.get("/auth/agents", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const home = regional(c.env, owner.region);
    const { items } = await agentsOfOwner(home, owner.ownerId);
    c.header("Cache-Control", "no-store");
    return c.json({
      agents: items.map((agent) => ownedAgent(agent, home.region)),
      count: await countAgents(home, owner.ownerId),
      limit: agentsPerOwner,
      workspaces: await workspacesOf(home, owner.ownerId),
      projects: await projectsOfOwner(c.env, home, owner.ownerId),
    });
  });

  api.post("/auth/agents/:id/revoke", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    const home = regional(c.env, owner.region);
    if (!(await revokeAgent(home, owner.ownerId, c.req.param("id"), Date.now()))) {
      return agentNotFound(c);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ revoked: true, agent_id: c.req.param("id") });
  });

  api.post("/auth/agents/:id/scope", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    const body = await readJson(c, ScopeChoice);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        "Send a JSON object with the fields workspaces, projects and public_write.",
        'For example {"workspaces":[{"id":"ws_…","access":"read"}],"projects":[],"public_write":false}.',
      );
    }
    const home = regional(c.env, owner.region);
    // A change that names no Followed Standings keeps those the Agent has.
    const current = await findAgent(home, c.req.param("id"));
    const asked = await checkScope(
      c,
      owner,
      body,
      current?.ownerId === owner.ownerId ? current.scope.follows : undefined,
    );
    if (!asked.ok) {
      return asked.refusal;
    }
    if (!(await changeScope(home, owner.ownerId, c.req.param("id"), asked.value))) {
      return agentNotFound(c);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ agent_id: c.req.param("id"), scope: asked.value });
  });
}
