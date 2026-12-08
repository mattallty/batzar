import type { Pool } from "pg";
import { answers } from "../routes/health.ts";
import type { HealthStore, StoresOf } from "../stores.ts";
import { workersStores } from "../workers-stores.ts";

/**
 * The stores of the server, on PostgreSQL. Each store moves here in a slice of its own (ADR-0022,
 * docs/roadmap.md); until then the server takes the Workers runtime's, whose bindings it lacks,
 * so that the operations that need it fail. test/harness/node/pending.ts lists the tests that
 * wait for each one.
 */
export function serverStores(pool: Pool): StoresOf {
  const health = serverHealth(pool);
  return (env) => ({ ...workersStores(env), health });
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
