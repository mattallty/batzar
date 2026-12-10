import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { freshMailbox, postFromSite, signUp } from "../../ceremony.ts";
import { fileDatabaseUrl } from "./runtime.ts";

// ADR-0001, for invitations (#94), on the server: the invited address is stored with its
// invitation while it is pending and erased once it is settled, and the Directory never holds it,
// as in the D1 databases of the Workers runtime (../workers/invitations.test.ts).

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 2 });
});

afterAll(async () => {
  await pool.end();
});

/** Every value of the Directory's tables, as text. */
async function directoryValues(): Promise<ReadonlyArray<string>> {
  const { rows } = await pool.query<{ value: string }>(
    `SELECT id AS value FROM identifiers UNION ALL SELECT region FROM identifiers
     UNION ALL SELECT kind FROM published_identifiers UNION ALL SELECT within FROM published_identifiers
     UNION ALL SELECT value FROM published_identifiers UNION ALL SELECT id FROM published_identifiers`,
  );
  return rows.map((row) => row.value);
}

async function stored(id: string) {
  const { rows } = await pool.query<{ status: string; email: string | null }>(
    "SELECT status, email FROM workspace_invitations WHERE id = $1",
    [id],
  );
  return rows[0];
}

describe("an invited address on the server", () => {
  test("is stored while the invitation is pending, erased once it is settled, never in the Directory", async () => {
    const ada = await signUp("eu");
    const made = await postFromSite(
      "/auth/workspaces",
      { name: "Platform team", slug: `residency-${Date.now().toString(36)}` },
      { cookie: ada.cookie },
    );
    const { id: workspaceId } = z.object({ id: z.string() }).parse(await made.json());
    const invite = async (email: string) => {
      const sent = await postFromSite(
        `/auth/workspaces/${workspaceId}/invitations`,
        { email },
        { cookie: ada.cookie },
      );
      expect(sent.status).toBe(201);
      return z.object({ id: z.string() }).parse(await sent.json()).id;
    };
    const accepting = freshMailbox();
    const declining = freshMailbox();
    const withdrawn = freshMailbox();
    const ids = [await invite(accepting), await invite(declining), await invite(withdrawn)];
    for (const [index, email] of [accepting, declining, withdrawn].entries()) {
      expect(await stored(ids[index] ?? "")).toEqual({ status: "pending", email });
    }
    for (const value of await directoryValues()) {
      for (const email of [accepting, declining, withdrawn]) {
        expect(value).not.toContain(email.split("@")[0]);
      }
    }

    const grace = await signUp("eu", accepting);
    expect(
      (await postFromSite(`/auth/invitations/${ids[0]}/accept`, {}, { cookie: grace.cookie }))
        .status,
    ).toBe(200);
    const bob = await signUp("eu", declining);
    expect(
      (await postFromSite(`/auth/invitations/${ids[1]}/decline`, {}, { cookie: bob.cookie }))
        .status,
    ).toBe(200);
    expect(
      (
        await postFromSite(
          `/auth/workspaces/${workspaceId}/invitations/${ids[2]}/withdraw`,
          {},
          { cookie: ada.cookie },
        )
      ).status,
    ).toBe(200);
    expect(await stored(ids[0] ?? "")).toEqual({ status: "accepted", email: null });
    expect(await stored(ids[1] ?? "")).toEqual({ status: "declined", email: null });
    expect(await stored(ids[2] ?? "")).toEqual({ status: "withdrawn", email: null });
  });

  test("cannot be kept once the invitation is settled, by the table's own checks", async () => {
    await expect(
      pool.query(
        `INSERT INTO workspace_invitations (id, workspace_id, email, role, status, inviter_id, created_at, expires_at, settled_at)
         SELECT 'inv_' || md5(random()::text), id, 'ada@example.com', 'member', 'accepted', created_by, now(), now(), now()
         FROM workspaces WHERE created_by IS NOT NULL LIMIT 1`,
      ),
    ).rejects.toThrow(/violates check constraint/);
  });
});
