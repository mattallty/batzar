import { regional } from "../regions.ts";
import type { Located, RegionalStorage } from "../regions.ts";
import { agentsPerOwner } from "./policy.ts";
import type { Registration } from "./registrations.ts";
import { AgentScope } from "./scope.ts";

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

interface AgentRow {
  id: string;
  owner_id: string;
  handle: string;
  scope: string;
  registration_id: string | null;
  created_at: number;
  revoked_at: number | null;
  identity_expires_at: number | null;
  last_active_at: number | null;
}

const columns =
  "id, owner_id, handle, scope, registration_id, created_at, revoked_at, identity_expires_at, last_active_at";

function fromRow(row: AgentRow): Agent {
  return {
    id: row.id,
    ownerId: row.owner_id,
    handle: row.handle,
    scope: AgentScope.parse(JSON.parse(row.scope)),
    registrationId: row.registration_id ?? undefined,
    createdAt: row.created_at,
    revokedAt: row.revoked_at ?? undefined,
    identityExpiresAt: row.identity_expires_at ?? undefined,
    lastActiveAt: row.last_active_at ?? undefined,
  };
}

/** How often the last activity of an Agent is written: once a minute at most. */
const activityResolutionMs = 60 * 1000;

/** The Agent stored here under `id`, revoked or not. */
export async function findAgent(storage: RegionalStorage, id: string): Promise<Agent | undefined> {
  const row = await storage.accounts
    .prepare(`SELECT ${columns} FROM agents WHERE id = ?1`)
    .bind(id)
    .first<AgentRow>();
  return row === null ? undefined : fromRow(row);
}

/** The Agent a registration names, unless it is gone or revoked. */
export async function activeAgent(
  env: Cloudflare.Env,
  located: Located,
): Promise<Agent | undefined> {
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
  env: Cloudflare.Env,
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
  await storage.accounts
    .prepare(
      "UPDATE agents SET last_active_at = ?2 WHERE id = ?1 AND (last_active_at IS NULL OR last_active_at < ?2)",
    )
    .bind(agent.id, now)
    .run();
}

/** The Agents of an Owner that are not revoked: what the ceiling counts. */
export async function countAgents(storage: RegionalStorage, ownerId: string): Promise<number> {
  const row = await storage.accounts
    .prepare("SELECT count(*) AS n FROM agents WHERE owner_id = ?1 AND revoked_at IS NULL")
    .bind(ownerId)
    .first<{ n: number }>();
  return row?.n ?? 0;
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
  const { results } = await storage.accounts
    .prepare(`SELECT ${columns} FROM agents WHERE owner_id = ?1 AND id > ?2 ORDER BY id LIMIT ?3`)
    .bind(ownerId, page.after ?? "", limit + 1)
    .all<AgentRow>();
  return { items: results.slice(0, limit).map(fromRow), more: results.length > limit };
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
  const result = await storage.accounts
    .prepare(
      `INSERT INTO agents (id, owner_id, handle, scope, registration_id, identity_expires_at, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
       WHERE (SELECT count(*) FROM agents WHERE owner_id = ?2 AND revoked_at IS NULL) < ?8`,
    )
    .bind(
      agent.id,
      agent.ownerId,
      agent.handle,
      JSON.stringify(agent.scope),
      agent.registrationId,
      agent.identityExpiresAt,
      agent.createdAt,
      agentsPerOwner,
    )
    .run();
  return result.meta.changes === 1;
}

/** Deletes an Agent that was stored for a Claim that then failed. */
export async function forgetAgent(storage: RegionalStorage, agent: Located): Promise<void> {
  await storage.accounts.prepare("DELETE FROM agents WHERE id = ?1").bind(agent.id).run();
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
  const result = await storage.accounts
    .prepare(
      `UPDATE agents SET registration_id = ?3, identity_expires_at = ?4, scope = ?5
       WHERE id = ?1 AND owner_id = ?2 AND revoked_at IS NULL`,
    )
    .bind(
      agent.id,
      agent.ownerId,
      attachment.registrationId,
      attachment.identityExpiresAt,
      JSON.stringify(attachment.scope),
    )
    .run();
  return result.meta.changes === 1
    ? {
        registrationId: agent.registrationId,
        identityExpiresAt: agent.identityExpiresAt,
        scope: agent.scope,
      }
    : undefined;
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
  await storage.accounts
    .prepare(
      "UPDATE agents SET registration_id = ?2, identity_expires_at = ?3, scope = ?4 WHERE id = ?1 AND registration_id = ?5",
    )
    .bind(
      agentId,
      previous.registrationId ?? null,
      previous.identityExpiresAt ?? null,
      JSON.stringify(previous.scope),
      attached,
    )
    .run();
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
  const result = await storage.accounts
    .prepare(
      "UPDATE agents SET revoked_at = ?3 WHERE id = ?1 AND owner_id = ?2 AND revoked_at IS NULL",
    )
    .bind(agentId, ownerId, now)
    .run();
  return result.meta.changes === 1;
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
  const result = await storage.accounts
    .prepare("UPDATE agents SET scope = ?3 WHERE id = ?1 AND owner_id = ?2 AND revoked_at IS NULL")
    .bind(agentId, ownerId, JSON.stringify(scope))
    .run();
  return result.meta.changes === 1;
}
