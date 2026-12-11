import type { Pool } from "pg";
import { answers } from "../routes/health.ts";
import type { HealthStore, Stores } from "../stores.ts";
import { serverProjects } from "./projects.ts";
import { serverAccountStore } from "./accounts.ts";
import { serverDirectory } from "./directory.ts";
import { serverEmailBudget } from "./email-budget.ts";
import { serverInboxEmails } from "./inbox-emails.ts";
import { serverInboxes } from "./inboxes.ts";
import { serverSessions } from "./sessions.ts";
import { serverWaitlist } from "./waitlist.ts";
import type { Waits } from "./waits.ts";

/**
 * The stores of the server, on PostgreSQL (ADR-0022): the account store, the Sessions, the
 * Projects, the Inboxes and the Directory, in one database.
 */
export function serverStores(pool: Pool, waits: Waits): Stores {
  return {
    health: serverHealth(pool),
    directory: serverDirectory(pool),
    accounts: serverAccountStore(pool),
    projects: serverProjects(pool),
    sessions: serverSessions(pool),
    inboxes: serverInboxes(pool, waits),
    inboxEmails: serverInboxEmails(pool),
    emailBudget: serverEmailBudget(pool),
    waitlist: serverWaitlist(pool),
  };
}

/** The health of the server's storage: every part is in its one database, which answers a trivial query. */
function serverHealth(pool: Pool): HealthStore {
  return {
    async probe() {
      const status = await answers(async () => {
        const result = await pool.query<{ answer: number }>("SELECT 1 AS answer");
        return result.rows[0]?.answer === 1;
      });
      return { account_store: status, project_store: status };
    },
  };
}
