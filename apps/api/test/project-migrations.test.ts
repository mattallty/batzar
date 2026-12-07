import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { migrate, projectMigrations } from "../src/project/migrations.ts";
import type { Migration } from "../src/project/migrations.ts";
import { regional } from "../src/regions.ts";

// A Project object runs the real migrations when it starts, so these come after them.
const base = projectMigrations.length;

const migrations: ReadonlyArray<Migration> = [
  {
    version: base + 1,
    name: "first_fixture",
    up: (sql) => void sql.exec("CREATE TABLE first_fixture (id TEXT PRIMARY KEY)"),
  },
  {
    version: base + 2,
    name: "second_fixture",
    up: (sql) => void sql.exec("CREATE TABLE second_fixture (id TEXT PRIMARY KEY)"),
  },
];

describe("Project object migrations", () => {
  test("apply in order, once each", async () => {
    const stub = regional(env, "eu").projects.newUniqueId();

    await runInDurableObject(regional(env, "eu").projects.get(stub), (_instance, state) => {
      expect(migrate(state.storage, migrations.slice(0, 1))).toBe(base + 1);
      expect(migrate(state.storage, migrations)).toBe(base + 2);
      expect(migrate(state.storage, migrations)).toBe(base + 2);
      const applied = state.storage.sql
        .exec("SELECT version, name FROM _migrations WHERE version > ? ORDER BY version", base)
        .toArray();
      expect(applied).toEqual([
        { version: base + 1, name: "first_fixture" },
        { version: base + 2, name: "second_fixture" },
      ]);
    });
  });

  test("leave nothing behind when one fails", async () => {
    const { projects } = regional(env, "us");
    const failing: ReadonlyArray<Migration> = [
      {
        version: base + 1,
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
      expect(
        state.storage.sql.exec("SELECT version FROM _migrations WHERE version > ?", base).toArray(),
      ).toEqual([]);
    });
  });

  test("refuse a gap in versions", async () => {
    const { projects } = regional(env, "eu");

    await runInDurableObject(projects.get(projects.newUniqueId()), (_instance, state) => {
      expect(() => migrate(state.storage, migrations.slice(1))).toThrow(
        new RegExp(`does not follow version ${base}`),
      );
    });
  });
});
