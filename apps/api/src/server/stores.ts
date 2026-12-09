import type { Pool } from "pg";
import { answers } from "../routes/health.ts";
import { RegionNotOpen } from "../regions.ts";
import type { Region } from "../regions.ts";
import type { ProjectHandle, ProjectStore } from "../project/store.ts";
import type { HealthStore, Stores } from "../stores.ts";
import { NotOnTheServer } from "./bindings.ts";
import { serverAccountStore } from "./accounts.ts";
import { serverDirectory } from "./directory.ts";
import { serverEmailBudget } from "./email-budget.ts";
import { serverSessions } from "./sessions.ts";

/** The one Region of the server's database: the EU opens alone (ADR-0022). */
export const serverRegion: Region = "eu";

/**
 * The stores of the server, on PostgreSQL (ADR-0022): the account store and the Sessions of its
 * one open Region, and the Directory, in one database. What has not moved yet is a binding of the
 * Workers runtime that throws on the server (src/server/bindings.ts); test/harness/node/pending.ts
 * lists the tests that wait for it.
 */
export function serverStores(pool: Pool): Stores {
  const accounts = serverAccountStore(pool, serverRegion);
  const sessions = serverSessions(pool);
  const projects: ProjectStore = { of: () => notMoved<ProjectHandle>("The Project store") };
  return {
    openRegions: [serverRegion],
    health: serverHealth(pool),
    directory: serverDirectory(pool),
    accounts: (region) => ofServerRegion(region, accounts),
    projects: (region) => ofServerRegion(region, projects),
    sessions: (region) => ofServerRegion(region, sessions),
    emailBudget: serverEmailBudget(pool),
  };
}

/** A store that has not moved to the server: using any part of it throws. */
function notMoved<T extends object>(store: string): T {
  // Every property of the stand-in throws, as the Proxy says.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return new Proxy({} as T, {
    get(_target, property) {
      // `then` is read by `await`, which must find no thenable here.
      if (typeof property !== "string" || property === "then") {
        return undefined;
      }
      throw new NotOnTheServer(store);
    },
  });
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
