import { Pool } from "pg";
import { deleteOwnerAccount } from "../owners/account-deletion.ts";
import { serverBindings } from "./bindings.ts";
import type { ServerConfig } from "./config.ts";
import { serverRegion, serverStores } from "./stores.ts";
import { Waits } from "./waits.ts";

/**
 * What the operator does on the server without signing in as anyone: the commands of
 * `src/server/*.ts` that a person runs on the machine, with the server's environment.
 */

/** What deleting an account by its address came to, for the operator's command (#109). */
export type OperatorDeletion = "deleted" | "owner_not_found";

/**
 * Deletes the account that holds `email` (#109, ADR-0027), as its Owner would on the website, and
 * sends it the same notice. The operator acts for an Owner who asked by email: a Workspace of which
 * they are the last `owner` passes to its first `admin`, else its first `member`, rather than stop
 * an erasure the Owner is owed. It connects as the API does, in the role `batzar_api`.
 */
export async function deleteOwnerByEmail(
  config: Pick<ServerConfig, "databaseUrl" | "settings">,
  email: string,
): Promise<OperatorDeletion> {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: 2,
    options: "-c role=batzar_api",
  });
  try {
    // The waits of this process are never started: it holds none, and a deletion only notifies
    // those of the processes that serve.
    const stores = serverStores(pool, new Waits(pool, config.databaseUrl));
    const env = serverBindings(config.settings, stores, 1);
    const accounts = stores.accounts(serverRegion);
    const ownerId = await accounts.owners.idOf?.(email.trim().toLowerCase());
    if (ownerId === undefined) {
      return "owner_not_found";
    }
    const deleted = await deleteOwnerAccount(env, serverRegion, ownerId, "promote");
    return deleted.status === "deleted" ? "deleted" : "owner_not_found";
  } finally {
    await pool.end();
  }
}
