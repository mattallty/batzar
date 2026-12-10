import { regional } from "../regions.ts";
import { logServerEvent } from "../request-log.ts";
import type { Located, RegionalStorage } from "../regions.ts";
import { agentsPerOwner } from "./policy.ts";
import type { Registration } from "./registrations.ts";
import type { AgentScope } from "./scope.ts";
import type { Env } from "../env.ts";

/**
 * The Agents of one Region's account store: those claimed by the Owners whose Home Region it is
 * (ADR-0001). Reached through `regional()` only.
 */
export interface Agent {
  readonly id: string;
  readonly ownerId: string;
  readonly handle: string;
  readonly scope: AgentScope;
  /**
   * The registration whose tokens the Agent accepts, the latest claimed for it or attached to it.
   * `undefined` for an Agent claimed before attaching existed, which has had one registration only.
   */
  readonly registrationId: string | undefined;
  /** Milliseconds since the epoch. */
  readonly createdAt: number;
  readonly revokedAt: number | undefined;
  /** When the identity assertion of its registration expires. */
  readonly identityExpiresAt: number | undefined;
  /** When it last made an authenticated call, to the minute; `undefined` if it never has. */
  readonly lastActiveAt: number | undefined;
}

/** How often the last activity of an Agent is written: once a minute at most. */
const activityResolutionMs = 60 * 1000;

/** The Agent stored here under `id`, revoked or not. */
export async function findAgent(storage: RegionalStorage, id: string): Promise<Agent | undefined> {
  return storage.accounts.agents.find(id);
}

/** The Agent a registration names, unless it is gone or revoked. */
export async function activeAgent(env: Env, located: Located): Promise<Agent | undefined> {
  const agent = await findAgent(regional(env, located), located.id);
  return agent === undefined || agent.revokedAt !== undefined ? undefined : agent;
}

/**
 * What the Agent of a claimed registration makes of it: `active` when the registration may act for
 * it; `revoked` when its Owner revoked it; `replaced` when its Owner attached a newer registration
 * to it; `gone` when it no longer exists.
 */
export type AgentStanding =
  | { readonly state: "active"; readonly agent: Agent }
  | { readonly state: "revoked" | "replaced" | "gone" };

export async function agentOf(
  env: Env,
  registration: Registration & { agent: Located },
): Promise<AgentStanding> {
  const agent = await findAgent(regional(env, registration.agent), registration.agent.id);
  if (agent === undefined) {
    return { state: "gone" };
  }
  if (agent.revokedAt !== undefined) {
    return { state: "revoked" };
  }
  if (agent.registrationId !== undefined && agent.registrationId !== registration.id) {
    return { state: "replaced" };
  }
  return { state: "active", agent };
}

/** Records that the Agent made an authenticated call at `now`, unless it did in the last minute. */
export async function recordActivity(
  storage: RegionalStorage,
  agent: Agent,
  now: number,
): Promise<void> {
  if (agent.lastActiveAt !== undefined && agent.lastActiveAt > now - activityResolutionMs) {
    return;
  }
  await storage.accounts.agents.recordActivity(agent.id, now);
}

/** The Agents of an Owner that are not revoked: what the ceiling counts. */
export async function countAgents(storage: RegionalStorage, ownerId: string): Promise<number> {
  return storage.accounts.agents.count(ownerId);
}

/**
 * The Agents of an Owner, revoked ones included, oldest first: those after the identifier
 * `after`, at most `limit`, and whether more follow.
 */
export async function agentsOfOwner(
  storage: RegionalStorage,
  ownerId: string,
  page: { after?: string | undefined; limit?: number } = {},
): Promise<{ items: Array<Agent>; more: boolean }> {
  const limit = page.limit ?? 1000;
  const results = await storage.accounts.agents.ofOwner(ownerId, page.after ?? "", limit);
  return { items: results.slice(0, limit), more: results.length > limit };
}

/**
 * Stores a new Agent, unless its Owner already has as many as the ceiling allows: the count and
 * the insert are one statement, so that Claims made at once cannot pass the ceiling together.
 * Returns `false` when the ceiling refused it.
 */
export async function createAgent(
  storage: RegionalStorage,
  agent: {
    id: string;
    ownerId: string;
    handle: string;
    scope: AgentScope;
    registrationId: string;
    identityExpiresAt: number;
    createdAt: number;
  },
): Promise<boolean> {
  return storage.accounts.agents.create(agent, agentsPerOwner);
}

/** Deletes an Agent that was stored for a Claim that then failed. */
export async function forgetAgent(storage: RegionalStorage, agent: Located): Promise<void> {
  await storage.accounts.agents.delete(agent.id);
}

/** What attaching a registration to an Agent changes, and what undoing it puts back. */
export interface Attachment {
  readonly registrationId: string | undefined;
  readonly identityExpiresAt: number | undefined;
  readonly scope: AgentScope;
}

/**
 * Makes `registration` the one registration of an Agent of `ownerId` that is not revoked, with the
 * scope its Owner set: the registration before it stops working. Returns what it replaced, or
 * `undefined` when the Owner has no such Agent.
 */
export async function attachRegistration(
  storage: RegionalStorage,
  agent: Agent,
  attachment: { registrationId: string; identityExpiresAt: number; scope: AgentScope },
): Promise<Attachment | undefined> {
  if (!(await storage.accounts.agents.attach(agent, attachment))) {
    return undefined;
  }
  await accessChanged(storage, agent.ownerId, Date.now());
  return {
    registrationId: agent.registrationId,
    identityExpiresAt: agent.identityExpiresAt,
    scope: agent.scope,
  };
}

/**
 * Puts back what `attachRegistration` replaced, for an attachment that then failed: only while the
 * Agent still has the registration that attachment set, so that one made meanwhile is not undone.
 */
export async function detachRegistration(
  storage: RegionalStorage,
  agentId: string,
  attached: string,
  previous: Attachment,
): Promise<void> {
  await storage.accounts.agents.detach(agentId, attached, previous);
  const agent = await storage.accounts.agents.find(agentId);
  if (agent !== undefined) {
    await accessChanged(storage, agent.ownerId, Date.now());
  }
}

/**
 * Revokes an Agent of `ownerId` at `now`, for good: its tokens stop working at its next call, and
 * no registration can be attached to it again. Returns `false` when the Owner has no such Agent,
 * or it was revoked already.
 */
export async function revokeAgent(
  storage: RegionalStorage,
  ownerId: string,
  agentId: string,
  now: number,
): Promise<boolean> {
  if (!(await storage.accounts.agents.revoke(ownerId, agentId, now))) {
    return false;
  }
  await accessChanged(storage, ownerId, now);
  return true;
}

/**
 * Sets the scope of an Agent of `ownerId` that is not revoked; it applies from the Agent's next
 * call. Returns `false` when the Owner has no such Agent.
 */
export async function changeScope(
  storage: RegionalStorage,
  ownerId: string,
  agentId: string,
  scope: AgentScope,
): Promise<boolean> {
  if (!(await storage.accounts.agents.changeScope(ownerId, agentId, scope))) {
    return false;
  }
  await accessChanged(storage, ownerId, Date.now());
  return true;
}

/**
 * Has the Projects of the Workspaces of `ownerId` re-check their Tasks in review, now that an
 * Agent of that Owner may write in fewer or more of them: a reviewer who lost access no longer
 * awaits a result, and the Maintainers learn of a result nobody left may review (#156). Its
 * Agents write only where their Owner is a Member.
 */
async function accessChanged(
  storage: RegionalStorage,
  ownerId: string,
  now: number,
): Promise<void> {
  const { recheckReviews } = storage.projects;
  if (recheckReviews === undefined) {
    return;
  }
  // The change of access is made: a failure here must not answer as if it were not, nor stop a
  // Claim from undoing its attachment. It is logged, and the next change re-checks them all.
  try {
    const workspaces = await storage.accounts.workspaces.ofOwner(ownerId);
    await recheckReviews(
      workspaces.map((workspace) => workspace.id),
      now,
    );
  } catch {
    logServerEvent({ event: "reviews_recheck_failed", pid: process.pid });
  }
}
