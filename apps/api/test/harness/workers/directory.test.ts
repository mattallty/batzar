import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { Directory } from "../../../src/directory.ts";
import { newId } from "../../../src/ids.ts";

const ownerId = () => newId("req").replace(/^req_/, "own_");

describe("the Directory", () => {
  test("holds an opaque identifier with its Region", async () => {
    const directory = new Directory(env);
    const id = ownerId();

    await directory.record({ id, region: "eu" });

    expect(await directory.locate(id)).toEqual({ id, region: "eu" });
  });

  test("keeps the Region an identifier was recorded with", async () => {
    const directory = new Directory(env);
    const id = ownerId();
    await directory.record({ id, region: "us" });

    await expect(directory.record({ id, region: "eu" })).rejects.toThrow(/another Region/);
    expect(await directory.locate(id)).toEqual({ id, region: "us" });
  });

  test("resolves a published identifier to its identifier and Region", async () => {
    const directory = new Directory(env);
    const id = ownerId();
    await directory.record({ id, region: "eu" });

    const other = ownerId();
    await directory.record({ id: other, region: "us" });

    expect(await directory.publish({ kind: "agent_handle", value: "ada-7" }, id)).toBe(true);
    expect(await directory.publish({ kind: "agent_handle", value: "ada-7" }, id)).toBe(true);
    expect(await directory.publish({ kind: "agent_handle", value: "ada-7" }, other)).toBe(false);
    expect(await directory.resolve({ kind: "agent_handle", value: "ada-7" })).toEqual({
      id,
      region: "eu",
    });
    expect(await directory.resolve({ kind: "workspace_slug", value: "ada-7" })).toBeUndefined();
  });

  test("keeps a Project slug unique within its Workspace only", async () => {
    const directory = new Directory(env);
    const [first, second, third] = [newId("prj"), newId("prj"), newId("prj")];
    for (const id of [first, second, third]) {
      await directory.record({ id, region: "us" });
    }
    const [one, two] = [newId("ws"), newId("ws")];

    expect(
      await directory.publish({ kind: "project_slug", workspaceId: one, value: "site" }, first),
    ).toBe(true);
    expect(
      await directory.publish({ kind: "project_slug", workspaceId: two, value: "site" }, second),
    ).toBe(true);
    expect(
      await directory.publish({ kind: "project_slug", workspaceId: one, value: "site" }, third),
    ).toBe(false);
    expect(
      await directory.resolve({ kind: "project_slug", workspaceId: two, value: "site" }),
    ).toEqual({
      id: second,
      region: "us",
    });
    await expect(
      directory.publish({ kind: "project_slug", workspaceId: "", value: "other" }, third),
    ).rejects.toThrow(RangeError);
  });

  test("publishes names for recorded identifiers only", async () => {
    await expect(
      new Directory(env).publish({ kind: "workspace_slug", value: "nobody" }, ownerId()),
    ).rejects.toThrow(/no record/);
  });
});

// ADR-0001: the Directory never holds an email address, not even hashed.
describe("the Directory refuses email addresses and malformed names", () => {
  const email = "ada@example.com";
  // The SHA-256 of the address above, as a hashed email would be stored.
  const hashed = "a6e1c7b4a3d1d6e3f1f0b6c2a2e5f9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2";

  test("through its module", async () => {
    const directory = new Directory(env);
    const id = ownerId();
    await directory.record({ id, region: "eu" });

    await expect(directory.record({ id: email, region: "eu" })).rejects.toThrow(RangeError);
    await expect(directory.publish({ kind: "agent_handle", value: email }, id)).rejects.toThrow(
      RangeError,
    );
    await expect(directory.publish({ kind: "agent_handle", value: hashed }, id)).rejects.toThrow(
      RangeError,
    );
    await expect(
      directory.publish({ kind: "agent_handle", value: hashed.slice(0, 32) }, id),
    ).rejects.toThrow(RangeError);
  });

  test.each([email, hashed, hashed.slice(0, 32), hashed.slice(0, 40), "ada--7"])(
    "through its schema, for %s",
    async (value) => {
      const id = ownerId();
      await env.DIRECTORY.prepare("INSERT INTO identifiers (id, region) VALUES (?, 'eu')")
        .bind(id)
        .run();

      await expect(
        env.DIRECTORY.prepare("INSERT INTO identifiers (id, region) VALUES (?, 'eu')")
          .bind(value)
          .run(),
      ).rejects.toThrow(/CHECK constraint failed/);
      await expect(
        env.DIRECTORY.prepare(
          "INSERT INTO published_identifiers (kind, value, id) VALUES ('agent_handle', ?, ?)",
        )
          .bind(value, id)
          .run(),
      ).rejects.toThrow(/CHECK constraint failed/);
    },
  );

  test("by having no column beyond identifiers, Regions and published identifiers", async () => {
    const { results } = await env.DIRECTORY.prepare(
      "SELECT m.name AS table_name, p.name AS column_name FROM sqlite_master AS m JOIN pragma_table_info(m.name) AS p WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND m.name NOT LIKE '_cf_%' AND m.name <> 'd1_migrations' ORDER BY 1, 2",
    ).all<{ table_name: string; column_name: string }>();

    // A new column or table here must hold no email address, hashed or not, and no content (ADR-0001).
    expect(results.map(({ table_name, column_name }) => `${table_name}.${column_name}`)).toEqual([
      "identifiers.id",
      "identifiers.region",
      "published_identifiers.id",
      "published_identifiers.kind",
      "published_identifiers.value",
      "published_identifiers.within",
    ]);
  });
});
