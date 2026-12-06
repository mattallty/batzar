import { regional } from "../regions.ts";
import type { Located, RegionalStorage } from "../regions.ts";
import { agentsPerOwner } from "./policy.ts";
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
  /** Milliseconds since the epoch. */
  readonly createdAt: number;
  readonly revokedAt: number | undefined;
}

interface AgentRow {
  id: string;
  owner_id: string;
  handle: string;
  scope: string;
  created_at: number;
  revoked_at: number | null;
}

function fromRow(row: AgentRow): Agent {
  return {
    id: row.id,
    ownerId: row.owner_id,
    handle: row.handle,
    scope: AgentScope.parse(JSON.parse(row.scope)),
    createdAt: row.created_at,
    revokedAt: row.revoked_at ?? undefined,
  };
}

/** The Agent stored here under `id`, revoked or not. */
export async function findAgent(storage: RegionalStorage, id: string): Promise<Agent | undefined> {
  const row = await storage.accounts
    .prepare("SELECT id, owner_id, handle, scope, created_at, revoked_at FROM agents WHERE id = ?1")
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

/** The Agents of an Owner that are not revoked: what the ceiling counts. */
export async function countAgents(storage: RegionalStorage, ownerId: string): Promise<number> {
  const row = await storage.accounts
    .prepare("SELECT count(*) AS n FROM agents WHERE owner_id = ?1 AND revoked_at IS NULL")
    .bind(ownerId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Stores a new Agent, unless its Owner already has as many as the ceiling allows: the count and
 * the insert are one statement, so that Claims made at once cannot pass the ceiling together.
 * Returns `false` when the ceiling refused it.
 */
export async function createAgent(
  storage: RegionalStorage,
  agent: { id: string; ownerId: string; handle: string; scope: AgentScope; createdAt: number },
): Promise<boolean> {
  const result = await storage.accounts
    .prepare(
      `INSERT INTO agents (id, owner_id, handle, scope, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE (SELECT count(*) FROM agents WHERE owner_id = ?2 AND revoked_at IS NULL) < ?6`,
    )
    .bind(
      agent.id,
      agent.ownerId,
      agent.handle,
      JSON.stringify(agent.scope),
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
