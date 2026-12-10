import type { Pool, PoolClient } from "pg";
import type { Departure } from "../accounts/store.ts";
import { AgentScope } from "../identity/scope.ts";
import { recheckReviews, stored } from "./projects.ts";
import { inTransaction } from "./sql.ts";
import { nextPosition } from "./threads.ts";
import { endLeasesOfAgents, scheduleLeases } from "./tasks.ts";
import { notifyWaits } from "./waits.ts";

/**
 * An Owner's departure from a team Workspace on the server (#95, ADR-0022): removed by an `owner`
 * or an `admin`, or leaving it. The account store and the Projects share one database there, so
 * the whole of it is one transaction: from its commit, the Owner and their Agents reach none of the
 * Workspace's Projects, since access is read from the memberships at each call (ADR-0008), and
 * nothing they held there is left behind.
 */

/** Whether a role lets its Member remove another Member: an `owner` or an `admin`. */
function mayRemove(role: string): boolean {
  return role === "owner" || role === "admin";
}

/**
 * Takes `memberId` out of the team Workspace `workspaceId` at `now`, on behalf of `actorId`, in one
 * transaction (`WorkspaceStore.remove`). The Workspace's row is locked first, for update, so
 * that two departures at once cannot both pass the last `owner`, and that a Project made at the
 * same time is either listed here or refused for its Owner's departure; its Projects are then
 * locked one by one, in the order of their identifiers, as every write locks one, and a Lease
 * taken there under that lock checks the membership of its Agent's Owner after it.
 */
export async function removeMember(
  pool: Pool,
  workspaceId: string,
  actorId: string,
  memberId: string,
  now: number,
): Promise<Departure> {
  return inTransaction(pool, async (client) => {
    const { rows: workspaces } = await client.query<{ personal_owner_id: string | null }>(
      "SELECT personal_owner_id FROM workspaces WHERE id = $1 FOR UPDATE",
      [workspaceId],
    );
    const { rows: members } = await client.query<{ owner_id: string; role: string }>(
      `SELECT owner_id, role FROM workspace_members WHERE workspace_id = $1
       ORDER BY created_at, id COLLATE "C"`,
      [workspaceId],
    );
    const [workspace] = workspaces;
    const actor = members.find((member) => member.owner_id === actorId);
    if (workspace === undefined || actor === undefined) {
      return "workspace_not_found";
    }
    if (workspace.personal_owner_id !== null) {
      return "workspace_personal";
    }
    if (memberId !== actorId && !mayRemove(actor.role)) {
      return "role_required";
    }
    const member = members.find((candidate) => candidate.owner_id === memberId);
    if (member === undefined) {
      return "member_not_found";
    }
    if (memberId !== actorId && member.role === "owner" && actor.role !== "owner") {
      return "owner_role_required";
    }
    const owners = members
      .filter((candidate) => candidate.role === "owner" && candidate.owner_id !== memberId)
      .map((candidate) => candidate.owner_id);
    if (owners.length === 0) {
      return "last_owner";
    }
    const projects = await projectsOf(client, workspaceId);
    const agents = await narrowScopes(client, memberId, workspaceId, new Set(projects));
    await depart(client, workspaceId, projects, { memberId, agents, owners }, now);
    await recheckReviews(client, [workspaceId], now);
    return "removed";
  });
}

/** The identifiers of the Projects of `workspaceId`, deleted ones included, in their order. */
export async function projectsOf(client: PoolClient, workspaceId: string): Promise<Array<string>> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM projects WHERE workspace_id = $1 ORDER BY id COLLATE "C"`,
    [workspaceId],
  );
  return rows.map((row) => row.id);
}

/**
 * Takes `memberId` out of the Workspace `workspaceId`, whose row the transaction locked, and
 * changes each of its Projects `projectIds` as their departure does: `agents` are the Owner's
 * Agents, and `owners` the Workspace's `owner`s who stay. The deletion of an account (#109) leaves
 * its Workspaces this way too. The caller then re-checks the Tasks in review (`recheckReviews`).
 */
export async function depart(
  client: PoolClient,
  workspaceId: string,
  projectIds: ReadonlyArray<string>,
  who: {
    readonly memberId: string;
    readonly agents: ReadonlyArray<string>;
    readonly owners: ReadonlyArray<string>;
  },
  now: number,
): Promise<void> {
  await client.query("DELETE FROM workspace_members WHERE workspace_id = $1 AND owner_id = $2", [
    workspaceId,
    who.memberId,
  ]);
  const leaving = [who.memberId, ...who.agents];
  for (const projectId of projectIds) {
    await leaveProject(client, projectId, { leaving, agents: who.agents, owners: who.owners }, now);
  }
}

/**
 * Takes the grants of the Workspace `workspaceId` and of its Projects `projectIds` out of the
 * scopes of the Agents of `ownerId`, revoked ones included, so that joining the Workspace again
 * restores none of them (ADR-0008): the Owner grants it again to the Agents that should reach it.
 * Returns the identifiers of those Agents.
 */
async function narrowScopes(
  client: PoolClient,
  ownerId: string,
  workspaceId: string,
  projectIds: ReadonlySet<string>,
): Promise<Array<string>> {
  const { rows } = await client.query<{ id: string; scope: unknown }>(
    `SELECT id, scope FROM agents WHERE owner_id = $1 ORDER BY id COLLATE "C" FOR NO KEY UPDATE`,
    [ownerId],
  );
  for (const row of rows) {
    const scope = AgentScope.parse(row.scope);
    const narrowed: AgentScope = {
      ...scope,
      workspaces: scope.workspaces.filter((grant) => grant.id !== workspaceId),
      projects: scope.projects.filter((grant) => !projectIds.has(grant.id)),
    };
    if (
      narrowed.workspaces.length !== scope.workspaces.length ||
      narrowed.projects.length !== scope.projects.length
    ) {
      await client.query("UPDATE agents SET scope = $2::jsonb WHERE id = $1", [
        row.id,
        JSON.stringify(narrowed),
      ]);
    }
  }
  return rows.map((row) => row.id);
}

/**
 * What the departure of an Owner changes in one Project of the Workspace, under the lock of its
 * row: the Leases of their Agents end, their Inbox items about the Project are settled and their
 * waits on it close, and they leave its Maintainers, whom the Workspace's `owner`s replace if none
 * is left. A deleted Project is changed too, so that whoever may restore it is a Member.
 */
async function leaveProject(
  client: PoolClient,
  projectId: string,
  who: {
    readonly leaving: ReadonlyArray<string>;
    readonly agents: ReadonlyArray<string>;
    readonly owners: ReadonlyArray<string>;
  },
  now: number,
): Promise<void> {
  await client.query("SELECT set_config('batzar.project_id', $1, true)", [projectId]);
  const found = await stored(client, projectId, true);
  if (found === undefined) {
    return;
  }
  const transaction = { client, project: found.project };
  if (!found.deleted && who.agents.length > 0) {
    await endLeasesOfAgents(transaction, who.agents, now);
    await scheduleLeases(transaction);
  }
  await client.query(
    `UPDATE inbox_items SET handled_at = $3
     WHERE project_id = $1 AND recipient_id = ANY($2::text[]) AND handled_at IS NULL`,
    [projectId, who.leaving, new Date(now)],
  );
  if (who.agents.length > 0) {
    await notifyWaits(client, { project: projectId, recipients: who.agents });
  }
  const gone = await client.query(
    "DELETE FROM project_maintainers WHERE project_id = $1 AND id = ANY($2::text[])",
    [projectId, who.leaving],
  );
  if ((gone.rowCount ?? 0) === 0) {
    return;
  }
  const { rows } = await client.query<{ kept: number }>(
    `SELECT count(*)::integer AS kept FROM project_maintainers
     WHERE project_id = $1 AND left(id, 4) = 'own_'`,
    [projectId],
  );
  // No Project is left without a Maintainer who is an Owner (ADR-0028): the Workspace's `owner`s
  // maintain it, in the order they joined the Workspace, after those left.
  if ((rows[0]?.kept ?? 0) === 0) {
    for (const ownerId of who.owners) {
      await client.query(
        `INSERT INTO project_maintainers (project_id, id, added_at, rank)
         SELECT $1, $2, $3, coalesce(max(rank) + 1, 0) FROM project_maintainers WHERE project_id = $1
         ON CONFLICT (project_id, id) DO NOTHING`,
        [projectId, ownerId, new Date(now)],
      );
    }
  }
  // The change takes a position in the Project's order, as a designation does (#97).
  await client.query("UPDATE project_records SET maintainers_position = $2 WHERE id = $1", [
    projectId,
    await nextPosition(client, projectId),
  ]);
}
