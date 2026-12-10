import type { Pool, PoolClient } from "pg";
import type {
  AccountDeletion,
  AccountDeletionPlan,
  WorkspaceOfDeletion,
} from "../accounts/store.ts";
import { logServerEvent } from "../request-log.ts";
import { depart, projectsOf } from "./departures.ts";
import { anonymiseProjects, erase, recheckReviews, stored } from "./projects.ts";
import { settleProject } from "./inbox-items.ts";
import { inTransaction } from "./sql.ts";
import { endAllLeases } from "./tasks.ts";

/**
 * The deletion of an Owner's account on the server (#109, ADR-0027). The account store, the
 * Directory and the Projects share one database there, so the whole of it is one transaction:
 * from its commit, the Owner and their Agents are unknown to every call, and nothing personal of
 * theirs is left but what their Agents' handles were in the Messages and Sessions of the Projects
 * that remain, which a job of each Project clears soon after (`anonymise`, ./projects.ts).
 */

/** How long after the deletion the Projects are anonymised: past any write already under way. */
const anonymiseAfterMs = 60 * 1000;

/** A Workspace of the Owner, with its Members in the order they joined, and its Projects. */
interface Membership extends WorkspaceOfDeletion {
  readonly members: ReadonlyArray<{ readonly ownerId: string; readonly role: string }>;
  readonly projectIds: ReadonlyArray<string>;
}

/** The Workspaces `ownerId` belongs to, in the order of their identifiers, locked with `lock`. */
async function membershipsOf(
  client: PoolClient,
  ownerId: string,
  lock: boolean,
): Promise<Array<Membership>> {
  const { rows } = await client.query<{
    id: string;
    slug: string;
    name: string;
    personal: boolean;
  }>(
    `SELECT w.id, w.slug, w.name, w.personal_owner_id IS NOT NULL AS personal FROM workspaces w
     WHERE w.personal_owner_id = $1
        OR EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = w.id AND m.owner_id = $1)
     ORDER BY w.id COLLATE "C"${lock ? " FOR UPDATE" : ""}`,
    [ownerId],
  );
  const memberships: Array<Membership> = [];
  for (const row of rows) {
    const members = await client.query<{ owner_id: string; role: string }>(
      `SELECT owner_id, role FROM workspace_members WHERE workspace_id = $1
       ORDER BY created_at, id COLLATE "C"`,
      [row.id],
    );
    const projectIds = await projectsOf(client, row.id);
    memberships.push({
      id: row.id,
      slug: row.slug,
      name: row.name,
      personal: row.personal,
      projects: projectIds.length,
      members: members.rows.map((member) => ({ ownerId: member.owner_id, role: member.role })),
      projectIds,
    });
  }
  return memberships;
}

/** Whether the Workspace goes with the account: personal, or with no other Member. */
function erasedWith(membership: Membership, ownerId: string): boolean {
  return membership.personal || membership.members.every((member) => member.ownerId === ownerId);
}

/** The `owner`s of a Workspace who stay once `ownerId` leaves it. */
function ownersLeft(membership: Membership, ownerId: string): Array<string> {
  return membership.members
    .filter((member) => member.role === "owner" && member.ownerId !== ownerId)
    .map((member) => member.ownerId);
}

/** A Workspace as the deletion names it, without its Members. */
function named(membership: Membership): WorkspaceOfDeletion {
  return {
    id: membership.id,
    slug: membership.slug,
    name: membership.name,
    personal: membership.personal,
    projects: membership.projects,
  };
}

function planOf(
  ownerId: string,
  memberships: ReadonlyArray<Membership>,
  agents: number,
): AccountDeletionPlan {
  const plan = { erased: [] as Array<WorkspaceOfDeletion>, left: [] as Array<WorkspaceOfDeletion> };
  const lastOwner: Array<WorkspaceOfDeletion> = [];
  for (const membership of memberships) {
    if (erasedWith(membership, ownerId)) {
      plan.erased.push(named(membership));
      continue;
    }
    plan.left.push(named(membership));
    if (ownersLeft(membership, ownerId).length === 0) {
      lastOwner.push(named(membership));
    }
  }
  return { agents, erased: plan.erased, left: plan.left, lastOwner };
}

async function countAgents(client: PoolClient, ownerId: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    "SELECT count(*)::integer AS n FROM agents WHERE owner_id = $1 AND revoked_at IS NULL",
    [ownerId],
  );
  return rows[0]?.n ?? 0;
}

/** What deleting the account of `ownerId` would do now (`OwnerStore.deletion`). */
export async function accountDeletionPlan(
  pool: Pool,
  ownerId: string,
): Promise<AccountDeletionPlan | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows } = await client.query("SELECT 1 FROM owners WHERE id = $1", [ownerId]);
    const plan =
      rows.length === 0
        ? undefined
        : planOf(
            ownerId,
            await membershipsOf(client, ownerId, false),
            await countAgents(client, ownerId),
          );
    await client.query("COMMIT");
    return plan;
  } finally {
    client.release();
  }
}

/** The Owner who holds `email` (`OwnerStore.idOf`). */
export async function ownerWithEmail(pool: Pool, email: string): Promise<string | undefined> {
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM owners WHERE email = $1", [
    email,
  ]);
  return rows[0]?.id;
}

/**
 * Deletes the account of `ownerId` at `now` (`OwnerStore.delete`), in one transaction. The Owner's
 * row is locked first, `FOR NO KEY UPDATE`, which lets an invitation accepted meanwhile, which locks
 * its Workspace then the Owner's key, go on rather than deadlock; then their Workspaces in the
 * order of their identifiers, as a departure locks one, then the Projects of each, one by one in
 * their order, as every write locks one. A membership accepted meanwhile goes with the Owner's row.
 */
export async function deleteAccount(
  pool: Pool,
  ownerId: string,
  now: number,
  lastOwner: "refuse" | "promote",
): Promise<AccountDeletion> {
  return inTransaction(pool, async (client) => {
    const { rows: owners } = await client.query<{ email: string; name: string }>(
      "SELECT email, name FROM owners WHERE id = $1 FOR NO KEY UPDATE",
      [ownerId],
    );
    const [owner] = owners;
    if (owner === undefined) {
      return { status: "owner_not_found" };
    }
    const memberships = await membershipsOf(client, ownerId, true);
    const { rows: agentRows } = await client.query<{
      id: string;
      handle: string;
      registration_id: string | null;
      revoked_at: Date | null;
    }>(
      `SELECT id, handle, registration_id, revoked_at FROM agents WHERE owner_id = $1
       ORDER BY id COLLATE "C" FOR UPDATE`,
      [ownerId],
    );
    const agents = agentRows.map((row) => row.id);
    const plan = planOf(
      ownerId,
      memberships,
      agentRows.filter((row) => row.revoked_at === null).length,
    );
    if (plan.lastOwner.length > 0 && lastOwner === "refuse") {
      return { status: "last_owner", workspaces: plan.lastOwner };
    }

    // The Workspaces that remain: the Owner leaves each as a departure does, and the first
    // `admin`, else the first `member`, becomes the `owner` of one whose last `owner` they were.
    const remaining = memberships.filter((membership) => !erasedWith(membership, ownerId));
    for (const membership of remaining) {
      let owners = ownersLeft(membership, ownerId);
      if (owners.length === 0) {
        const others = membership.members.filter((member) => member.ownerId !== ownerId);
        const heir = others.find((member) => member.role === "admin") ?? others[0];
        if (heir !== undefined) {
          await client.query(
            "UPDATE workspace_members SET role = 'owner' WHERE workspace_id = $1 AND owner_id = $2",
            [membership.id, heir.ownerId],
          );
          owners = [heir.ownerId];
        }
      }
      await depart(
        client,
        membership.id,
        membership.projectIds,
        { memberId: ownerId, agents, owners },
        now,
      );
    }
    if (remaining.length > 0) {
      await recheckReviews(
        client,
        remaining.map((membership) => membership.id),
        now,
      );
    }

    // The Workspaces that go with the account, and their Projects, deleted or not: nobody would
    // be left to restore one, so each is erased at once rather than after a grace (ADR-0017).
    const erased = memberships.filter((membership) => erasedWith(membership, ownerId));
    for (const membership of erased) {
      for (const projectId of membership.projectIds) {
        await eraseProject(client, projectId, now);
      }
      await client.query(
        "DELETE FROM published_identifiers WHERE kind = 'workspace_slug' AND id = $1",
        [membership.id],
      );
    }
    await client.query("DELETE FROM workspaces WHERE id = ANY($1::text[])", [
      erased.map((membership) => membership.id),
    ]);

    // The Agents: their handles are retired for ever, with no identifier (ADR-0027); their
    // registrations, with the tokens and claims those hold, their Sessions and the Inboxes of
    // the Owner and the Agents go.
    await client.query(
      `INSERT INTO retired_handles (handle) SELECT handle FROM agents WHERE owner_id = $1
       ON CONFLICT (handle) DO NOTHING`,
      [ownerId],
    );
    await client.query(
      "DELETE FROM published_identifiers WHERE kind = 'agent_handle' AND id = ANY($1::text[])",
      [agents],
    );
    const registrations = agentRows
      .map((row) => row.registration_id)
      .filter((id): id is string => id !== null);
    await client.query(
      `DELETE FROM agent_registrations
       WHERE agent_id = ANY($1::text[]) OR id = ANY($2::text[]) OR owner_email = $3`,
      [agents, registrations, owner.email],
    );
    const identities = [ownerId, ...agents, ...registrations];
    await client.query("DELETE FROM sessions WHERE identity_id = ANY($1::text[])", [identities]);
    await client.query("DELETE FROM inbox_items WHERE recipient_id = ANY($1::text[])", [
      identities,
    ]);
    await client.query("DELETE FROM inbox_keys WHERE recipient_id = ANY($1::text[])", [identities]);

    // The account: every row that holds the address or names the Owner, then the Owner, whose
    // row takes with it their website sessions, passkeys, memberships, Agents, the invitations
    // they sent and their MCP clients' grants.
    await client.query("DELETE FROM workspace_invitations WHERE email = $1", [owner.email]);
    await client.query("DELETE FROM sign_up_claims WHERE email = $1", [owner.email]);
    // Only what names this address or this Owner: an address that merely contains it, as
    // `joann@example.com` contains `ann@example.com`, keeps its own rows.
    await client.query("DELETE FROM counters WHERE identifier = $1 OR strpos(identifier, $2) > 0", [
      `sign-in-wrong-codes-${owner.email}`,
      ownerId,
    ]);
    await client.query(
      `DELETE FROM verifications
       WHERE identifier = $1 OR right(identifier, length($1) + 1) IN ('-' || $1, ':' || $1)
          OR value = $1 OR strpos(value, '"' || $1 || '"') > 0
          OR strpos(identifier, $2) > 0 OR strpos(value, $2) > 0`,
      [owner.email, ownerId],
    );
    await client.query("DELETE FROM owners WHERE id = $1", [ownerId]);
    await client.query(
      `DELETE FROM identifiers WHERE id = ANY($1::text[])
         AND NOT EXISTS (SELECT 1 FROM published_identifiers p WHERE p.id = identifiers.id)`,
      [[ownerId, ...agents, ...erased.map((membership) => membership.id)]],
    );
    await anonymiseProjects(client, now + anonymiseAfterMs);
    logServerEvent({
      event: "account_deleted",
      pid: process.pid,
      owner_id: ownerId,
      agents: agents.length,
      workspaces_erased: erased.length,
      workspaces_left: remaining.length,
    });
    return { status: "deleted", email: owner.email, name: owner.name, plan };
  });
}

/**
 * Erases a Project of a Workspace that goes with the account, under the lock of its row: its
 * Leases end, the Inbox items about it are settled, whoever's they are, and its content, entry
 * and Directory records go (ADR-0017).
 */
async function eraseProject(client: PoolClient, projectId: string, now: number): Promise<void> {
  await client.query("SELECT set_config('batzar.project_id', $1, true)", [projectId]);
  const found = await stored(client, projectId, true);
  if (found === undefined) {
    return;
  }
  if (!found.deleted) {
    await endAllLeases({ client, project: found.project }, now);
  }
  await settleProject(client, projectId, now);
  await erase(client, found.project);
}
