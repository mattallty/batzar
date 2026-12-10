import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { freshMailbox, postFromSite, signUp } from "../../ceremony.ts";
import { accountsDatabase } from "./accounts.ts";

// ADR-0001, for invitations (#94): the invited address is stored in one Region only, the
// Workspace's, while the invitation is pending, and erased once it is settled. The Directory
// never holds it. Only this backend reads the D1 databases beneath the API.

/** The rows of `workspace_invitations` that hold `email`, per Region. */
async function holding(email: string) {
  const count = async (db: D1Database) =>
    (
      await db
        .prepare("SELECT count(*) AS n FROM workspace_invitations WHERE email = ?1")
        .bind(email)
        .first<{ n: number }>()
    )?.n ?? 0;
  return { eu: await count(accountsDatabase("eu")), us: await count(accountsDatabase("us")) };
}

/** Every value of the Directory's tables, as text. */
async function directoryValues(): Promise<ReadonlyArray<string>> {
  const { results } = await env.DIRECTORY.prepare(
    `SELECT id AS value FROM identifiers UNION ALL SELECT region FROM identifiers
     UNION ALL SELECT kind FROM published_identifiers UNION ALL SELECT value FROM published_identifiers
     UNION ALL SELECT id FROM published_identifiers`,
  ).all<{ value: string }>();
  return results.map((row) => String(row.value));
}

describe("an invited address", () => {
  test("is stored in the Workspace's Region only while pending, erased once settled, never in the Directory", async () => {
    const ada = await signUp("eu");
    const made = await postFromSite(
      "/auth/workspaces",
      { name: "Platform team", slug: `residency-${Date.now().toString(36)}` },
      { cookie: ada.cookie },
    );
    const { id: workspaceId } = z.object({ id: z.string() }).parse(await made.json());
    const email = freshMailbox();
    const sent = await postFromSite(
      `/auth/workspaces/${workspaceId}/invitations`,
      { email },
      { cookie: ada.cookie },
    );
    expect(sent.status).toBe(201);
    const { id } = z.object({ id: z.string() }).parse(await sent.json());
    expect(await holding(email)).toEqual({ eu: 1, us: 0 });
    for (const value of await directoryValues()) {
      expect(value).not.toContain(email.split("@")[0]);
    }

    const grace = await signUp("eu", email);
    expect(
      (await postFromSite(`/auth/invitations/${id}/accept`, {}, { cookie: grace.cookie })).status,
    ).toBe(200);
    expect(await holding(email)).toEqual({ eu: 0, us: 0 });
    const row = await accountsDatabase("eu")
      .prepare("SELECT status, email FROM workspace_invitations WHERE id = ?1")
      .bind(id)
      .first();
    expect(row).toEqual({ status: "accepted", email: null });
  });
});
