import type { Pool } from "pg";
import type { AccountStore } from "../accounts/store.ts";
import type { DirectoryStore } from "../directory.ts";
import { answers } from "../routes/health.ts";
import type { HealthStore, Stores } from "../stores.ts";
import { NotOnTheServer } from "./bindings.ts";

/**
 * The stores of the server, on PostgreSQL. Each store moves here in a slice of its own (ADR-0022,
 * docs/roadmap.md); until then the server has a stand-in that throws when it is used, so that the
 * operations that need it fail. test/harness/node/pending.ts lists the tests that wait for each
 * one.
 */
export function serverStores(pool: Pool): Stores {
  const accounts = notMoved<AccountStore>("the account store");
  return {
    health: serverHealth(pool),
    directory: notMoved<DirectoryStore>("the Directory"),
    accounts: () => accounts,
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
