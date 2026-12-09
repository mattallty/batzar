import { env } from "cloudflare:workers";
import type { Region } from "../../../src/regions.ts";

/**
 * The D1 database of a Region's account store, which the tests of this backend read and write
 * beneath the API, as only the harness may (test/harness/README.md).
 */
export function accountsDatabase(region: Region): D1Database {
  return region === "eu" ? env.ACCOUNTS_EU : env.ACCOUNTS_US;
}
