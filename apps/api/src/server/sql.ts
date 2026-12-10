import type { Pool, PoolClient } from "pg";

/**
 * Runs `work` in a transaction on one connection of `pool`: committed when it returns, rolled back
 * when it throws, with its own error thrown whatever the rollback meets. It stands where D1 runs a
 * batch of statements as one. `begin` opens it, with its isolation level if it names one, and may
 * run other statements that take no parameter in the same round trip.
 */
export async function inTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
  begin = "BEGIN",
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(begin);
    const result = await work(client);
    await client.query("COMMIT");
    client.release();
    return result;
  } catch (error) {
    // A connection whose rollback failed is closed rather than given back to the pool.
    await client.query("ROLLBACK").then(
      () => client.release(),
      (error_: unknown) => client.release(error_ instanceof Error ? error_ : true),
    );
    throw error;
  }
}
