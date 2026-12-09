import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { newId } from "../../../src/ids.ts";
import { serverAccountStore } from "../../../src/server/accounts.ts";
import { fileDatabaseUrl } from "./runtime.ts";

// The account store of the server, where no operation of the API reaches it yet: the writers of
// a Project, which the review policy reads once Projects move to the server (#170).

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 2 });
});

afterAll(async () => {
  await pool.end();
});

describe("the account store of the server", () => {
  test("lists no writer of a Workspace without Members", async () => {
    const accounts = serverAccountStore(pool, "eu");

    expect(await accounts.agents.writers(newId("ws"), newId("prj"))).toEqual([]);
  });
});
