import type { Pool } from "pg";
import { answers } from "../routes/health.ts";
import { RegionNotOpen } from "../regions.ts";
import type { Region } from "../regions.ts";
import type { HealthStore, Stores } from "../stores.ts";
import { serverProjects } from "./projects.ts";
import { serverAccountStore } from "./accounts.ts";
import { removeMember } from "./departures.ts";
import { accountDeletionPlan, deleteAccount, ownerWithEmail } from "./account-deletion.ts";
import { serverDirectory } from "./directory.ts";
import { serverEmailBudget } from "./email-budget.ts";
import { serverInboxes } from "./inboxes.ts";
import { serverSessions } from "./sessions.ts";
import type { Waits } from "./waits.ts";

/** The one Region of the server's database: the EU opens alone (ADR-0022). */
export const serverRegion: Region = "eu";

/**
 * The stores of the server, on PostgreSQL (ADR-0022): the account store, the Sessions, the
 * Projects and the Inboxes of its one open Region, and the Directory, in one database.
 */
export function serverStores(pool: Pool, waits: Waits): Stores {
  const store = serverAccountStore(pool, serverRegion);
  // A departure from a Workspace changes its Projects too, in the same transaction (./departures.ts),
  // and so does the deletion of an account (./account-deletion.ts).
  const accounts = {
    ...store,
    owners: {
      ...store.owners,
      deletion: (ownerId: string) => accountDeletionPlan(pool, ownerId),
      delete: (ownerId: string, now: number, lastOwner: "refuse" | "promote") =>
        deleteAccount(pool, ownerId, now, lastOwner),
      idOf: (email: string) => ownerWithEmail(pool, email),
    },
    workspaces: {
      ...store.workspaces,
      remove: (workspaceId: string, actorId: string, memberId: string, now: number) =>
        removeMember(pool, workspaceId, actorId, memberId, now),
    },
  };
  const sessions = serverSessions(pool);
  const projects = serverProjects(pool);
  const inboxes = serverInboxes(pool, waits);
  return {
    openRegions: [serverRegion],
    health: serverHealth(pool),
    directory: serverDirectory(pool),
    accounts: (region) => ofServerRegion(region, accounts),
    projects: (region) => ofServerRegion(region, projects),
    sessions: (region) => ofServerRegion(region, sessions),
    inboxes: (region) => ofServerRegion(region, inboxes),
    emailBudget: serverEmailBudget(pool),
    // The job `session` ends the Leases of an expired Session at its deadline (./tasks.ts).
    expiredSessionsEndLeases: true,
  };
}

/** The store of the server's Region, asked for `region`: another Region is refused. */
function ofServerRegion<T>(region: Region, store: T): T {
  if (region !== serverRegion) {
    throw new RegionNotOpen(region, [serverRegion]);
  }
  return store;
}

/**
 * The health of the server's storage: every part of every Region is in its one database
 * (ADR-0022), which answers a trivial query.
 */
function serverHealth(pool: Pool): HealthStore {
  return {
    async probe() {
      const status = await answers(async () => {
        const result = await pool.query<{ answer: number }>("SELECT 1 AS answer");
        return result.rows[0]?.answer === 1;
      });
      return { account_store: status, project_object: status };
    },
  };
}
