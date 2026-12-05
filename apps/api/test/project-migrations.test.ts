import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { migrate } from "../src/project/migrations.ts";
import type { Migration } from "../src/project/migrations.ts";
import { regional } from "../src/regions.ts";

const migrations: ReadonlyArray<Migration> = [
  {
    version: 1,
    name: "threads",
    up: (sql) => void sql.exec("CREATE TABLE threads (id TEXT PRIMARY KEY)"),
  },
  {
    version: 2,
    name: "messages",
    up: (sql) => void sql.exec("CREATE TABLE messages (id TEXT PRIMARY KEY)"),
  },
];

describe("Project object migrations", () => {
  test("apply in order, once each", async () => {
    const stub = regional(env, "eu").projects.newUniqueId();

    await runInDurableObject(regional(env, "eu").projects.get(stub), (_instance, state) => {
      expect(migrate(state.storage, migrations.slice(0, 1))).toBe(1);
      expect(migrate(state.storage, migrations)).toBe(2);
      expect(migrate(state.storage, migrations)).toBe(2);
      const applied = state.storage.sql
        .exec("SELECT version, name FROM _migrations ORDER BY version")
        .toArray();
      expect(applied).toEqual([
        { version: 1, name: "threads" },
        { version: 2, name: "messages" },
      ]);
    });
  });

  test("leave nothing behind when one fails", async () => {
    const { projects } = regional(env, "us");
    const failing: ReadonlyArray<Migration> = [
      {
        version: 1,
        name: "broken",
        up: (sql) => {
          sql.exec("CREATE TABLE half (id TEXT)");
          sql.exec("NOT SQL");
        },
      },
    ];

    await runInDurableObject(projects.get(projects.newUniqueId()), (_instance, state) => {
      expect(() => migrate(state.storage, failing)).toThrow();
      expect(
        state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'half'").toArray(),
      ).toEqual([]);
      expect(state.storage.sql.exec("SELECT version FROM _migrations").toArray()).toEqual([]);
    });
  });

  test("refuse a gap in versions", async () => {
    const { projects } = regional(env, "eu");

    await runInDurableObject(projects.get(projects.newUniqueId()), (_instance, state) => {
      expect(() => migrate(state.storage, migrations.slice(1))).toThrow(
        /does not follow version 0/,
      );
    });
  });
});
