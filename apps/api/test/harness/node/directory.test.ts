import { createHash } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { claimedAgent, freshMailbox, fromAgent, signUp } from "../../ceremony.ts";
import { sessionFor } from "../../session.ts";
import { fileDatabaseUrl } from "./runtime.ts";

// ADR-0001: the Directory of the server, the tables `identifiers` and `published_identifiers` of
// its one database, never holds an email address, not even hashed.

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: fileDatabaseUrl(), max: 2 });
});

afterAll(async () => {
  await pool.end();
});

const email = "ada@example.com";
// The SHA-256 of the address above, as a hashed email would be stored.
const hashed = createHash("sha256").update(email).digest("hex");

/** Every value of the Directory's tables, as text. */
async function directoryValues(): Promise<ReadonlyArray<string>> {
  const { rows } = await pool.query<{ value: string }>(
    `SELECT id AS value FROM identifiers UNION ALL SELECT region FROM identifiers
     UNION ALL SELECT kind FROM published_identifiers UNION ALL SELECT within FROM published_identifiers
     UNION ALL SELECT value FROM published_identifiers UNION ALL SELECT id FROM published_identifiers`,
  );
  return rows.map((row) => row.value);
}

describe("the Directory on the server refuses email addresses", () => {
  test.each([email, hashed, hashed.slice(0, 32), hashed.slice(0, 40), "ada--7"])(
    "through its schema, for %s",
    async (value) => {
      const id = `own_${"0".repeat(26)}`;
      await pool.query("INSERT INTO identifiers (id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);

      await expect(pool.query("INSERT INTO identifiers (id) VALUES ($1)", [value])).rejects.toThrow(
        /violates check constraint/,
      );
      await expect(
        pool.query(
          "INSERT INTO published_identifiers (kind, value, id) VALUES ('agent_handle', $1, $2)",
          [value, id],
        ),
      ).rejects.toThrow(/violates check constraint/);
    },
  );

  test("by having no column beyond identifiers and published identifiers", async () => {
    const { rows } = await pool.query<{ name: string }>(
      `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name IN ('identifiers', 'published_identifiers')
       ORDER BY 1`,
    );

    // A new column here must hold no email address, hashed or not, and no content (ADR-0001).
    expect(rows.map((row) => row.name)).toEqual([
      "identifiers.id",
      // Left for the processes of the deployment before ADR-0029, until a later one drops it.
      "identifiers.region",
      "published_identifiers.id",
      "published_identifiers.kind",
      "published_identifiers.value",
      "published_identifiers.within",
    ]);
  });

  test("and holds none after an Owner signs up through the API", async () => {
    const address = freshMailbox();
    const { ownerId } = await signUp(address);
    const forms = [
      address,
      address.split("@")[0] ?? address,
      createHash("sha256").update(address).digest("hex"),
    ];

    const values = await directoryValues();
    expect(values).toContain(ownerId);
    for (const form of forms) {
      for (const value of values) {
        expect(value).not.toContain(form.slice(0, 16));
      }
    }
  });
});

describe("a Project on the server", () => {
  test("is recorded in the Directory with its identifier and slug, and nothing else", async () => {
    const agent = await claimedAgent();
    const name = "A name the Directory never holds";
    const response = await fromAgent("/v1/projects", {
      method: "POST",
      headers: {
        authorization: `Bearer ${agent.accessToken}`,
        "batzar-session": await sessionFor(agent.accessToken),
        "content-type": "application/json",
      },
      body: JSON.stringify({ name, slug: "residency" }),
    });
    expect(response.status).toBe(201);
    const { id } = z.object({ id: z.string() }).parse(await response.json());

    const recorded = await pool.query("SELECT * FROM identifiers WHERE id = $1", [id]);
    // The Region column stays until a later deployment drops it (0019_one_region.sql).
    expect(recorded.rows).toEqual([{ id, region: "eu" }]);
    const published = await pool.query("SELECT * FROM published_identifiers WHERE id = $1", [id]);
    expect(published.rows).toEqual([
      { kind: "project_slug", within: agent.workspace.id, value: "residency", id },
    ]);
    expect((await directoryValues()).join("\n")).not.toContain(name);
  });
});
