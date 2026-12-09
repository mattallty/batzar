import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { migrate, projectMigrations } from "../../../src/project/migrations.ts";
import type { Migration } from "../../../src/project/migrations.ts";
import { projectObjects } from "../../../src/regions.ts";

// A Project object runs the real migrations when it starts, so these come after them.
const base = projectMigrations.length;

/** Back to the schema before the review policy, whose migration runs again. */
function beforeReviewPolicy(sql: SqlStorage): void {
  sql.exec("DROP TABLE reviews");
  sql.exec("ALTER TABLE project DROP COLUMN review_policy");
  sql.exec(
    "ALTER TABLE project ADD COLUMN review_required INTEGER NOT NULL DEFAULT 0 CHECK (review_required IN (0, 1))",
  );
}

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

/**
 * Takes back what the holders migration and the lapsed Leases one made, which run again after an
 * older one.
 */
function undoHolders(sql: SqlStorage): void {
  sql.exec("DROP TABLE lapsed_leases");
  sql.exec("DROP TABLE holder_items");
  sql.exec("ALTER TABLE tasks DROP COLUMN holder_agent_id");
  sql.exec("ALTER TABLE outbox DROP COLUMN session_id");
}

describe("Project object migrations", () => {
  test("apply in order, once each", async () => {
    const stub = projectObjects(env, "eu").newUniqueId();

    await runInDurableObject(projectObjects(env, "eu").get(stub), (_instance, state) => {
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
    const projects = projectObjects(env, "us");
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
    const projects = projectObjects(env, "eu");

    await runInDurableObject(projects.get(projects.newUniqueId()), (_instance, state) => {
      expect(() => migrate(state.storage, migrations.slice(1))).toThrow(
        new RegExp(`does not follow version ${base}`),
      );
    });
  });

  test("record whom a Project's outbox may have addressed before deletion, and keep its rows", async () => {
    const projects = projectObjects(env, "eu");
    const deletion = projectMigrations.find((migration) => migration.name === "deletion");
    if (deletion === undefined) {
      throw new Error("The deletion migration is missing.");
    }

    await runInDurableObject(projects.get(projects.newUniqueId()), (_instance, state) => {
      const { sql } = state.storage;
      // Back to the schema before deletion, with what a Project held then.
      sql.exec("DROP TABLE inbox_recipients");
      sql.exec("ALTER TABLE project DROP COLUMN deleted_at");
      sql.exec("ALTER TABLE project DROP COLUMN erase_at");
      // And the columns of the migrations after it, which run again.
      for (const column of [
        "workspace_writes_per_agent",
        "workspace_writes_per_owner",
        "workspace_lease_timeout_minutes",
        "workspace_limits_version",
      ]) {
        sql.exec(`ALTER TABLE project DROP COLUMN ${column}`);
      }
      undoHolders(sql);
      beforeReviewPolicy(sql);
      sql.exec("DELETE FROM _migrations WHERE version >= ?", deletion.version);
      const thread = "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA";
      sql.exec(
        "INSERT INTO maintainers (id, added_at) VALUES ('own_01KBX4ZJ3W8R5Q7N2M6P9T0VCA', 1)",
      );
      sql.exec(
        "INSERT INTO sessions (id, agent_id, agent_handle, opened_at, last_activity_at) VALUES ('ssn_01KBX4ZJ3W8R5Q7N2M6P9T0VCA', 'agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCS', 'worker', 1, 1)",
      );
      sql.exec(
        "INSERT INTO threads (id, kind, title, author_id, created_at, last_message_at) VALUES (?, 'discussion', 'Title', 'agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA', 1, 1)",
        thread,
      );
      sql.exec(
        `INSERT INTO messages (id, position, thread_id, type, author_id, body, recipients, ack_required, created_at)
         VALUES ('msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA', 1, ?, 'note', 'agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA', 'Hi', '["agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCT"]', 0, 1)`,
        thread,
      );
      sql.exec(
        "INSERT INTO outbox (recipient, action, key, kind, thread_id, created_at, next_at) VALUES ('agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCU', 'deliver', 'message:x', 'addressed', ?, 1, 1)",
        thread,
      );

      expect(migrate(state.storage, projectMigrations)).toBe(base);
      const recipients = sql
        .exec<{ id: string }>("SELECT id FROM inbox_recipients ORDER BY id")
        .toArray()
        .map(({ id }) => id);
      expect(recipients).toEqual([
        "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
        "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCS",
        "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCT",
        "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCU",
        "own_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
      ]);
      expect(sql.exec("SELECT key FROM outbox").toArray()).toEqual([{ key: "message:x" }]);
    });
  });

  test("index what a Project held before search, but the content of deleted Messages", async () => {
    const projects = projectObjects(env, "eu");
    const search = projectMigrations.find((migration) => migration.name === "search");
    if (search === undefined) {
      throw new Error("The search migration is missing.");
    }

    await runInDurableObject(projects.get(projects.newUniqueId()), (_instance, state) => {
      const { sql } = state.storage;
      // Back to the schema before search, with what a Project held then.
      sql.exec("DROP TABLE search");
      sql.exec("DROP TABLE search_entries");
      // And the tables of the migrations after it, which run again.
      sql.exec("DROP TABLE writes");
      sql.exec("DROP TABLE inbox_recipients");
      sql.exec("ALTER TABLE project DROP COLUMN deleted_at");
      sql.exec("ALTER TABLE project DROP COLUMN erase_at");
      for (const column of ["writes_per_agent", "writes_per_owner", "lease_timeout_minutes"]) {
        sql.exec(`ALTER TABLE project DROP COLUMN ${column}`);
      }
      sql.exec("DROP INDEX leases_by_expiry");
      sql.exec("ALTER TABLE leases DROP COLUMN timeout");
      for (const column of [
        "workspace_writes_per_agent",
        "workspace_writes_per_owner",
        "workspace_lease_timeout_minutes",
        "workspace_limits_version",
      ]) {
        sql.exec(`ALTER TABLE project DROP COLUMN ${column}`);
      }
      undoHolders(sql);
      beforeReviewPolicy(sql);
      sql.exec("DELETE FROM _migrations WHERE version >= ?", search.version);
      const thread = "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA";
      const author = "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA";
      sql.exec(
        "INSERT INTO threads (id, kind, title, author_id, created_at, last_message_at) VALUES (?, 'discussion', 'Kept title', ?, 1, 1)",
        thread,
        author,
      );
      const message = (id: string, position: number, body: string | null) =>
        sql.exec(
          `INSERT INTO messages (id, position, thread_id, type, author_id, body, recipients, ack_required, created_at)
           VALUES (?, ?, ?, 'note', ?, ?, '[]', 0, 1)`,
          id,
          position,
          thread,
          author,
          body,
        );
      message("msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA", 1, "A kept body");
      message("msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCB", 2, null);

      expect(migrate(state.storage, projectMigrations)).toBe(base);
      const found = (match: string) =>
        sql
          .exec(
            "SELECT e.message_id FROM search JOIN search_entries AS e ON e.id = search.rowid WHERE search MATCH ? ORDER BY e.id",
            match,
          )
          .toArray();
      expect(found("kept")).toEqual([
        { message_id: null },
        { message_id: "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" },
      ]);
      expect(sql.exec("SELECT count(*) AS rows FROM search_entries").one()).toEqual({ rows: 2 });
    });
  });

  test("keep every Message, and what points at one, when the types widen to progress", async () => {
    const projects = projectObjects(env, "eu");
    const progress = projectMigrations.find((migration) => migration.name === "progress");
    if (progress === undefined) {
      throw new Error("The progress migration is missing.");
    }

    await runInDurableObject(projects.get(projects.newUniqueId()), (_instance, state) => {
      const { sql } = state.storage;
      // The columns of the migrations after it, which run again.
      for (const column of [
        "workspace_writes_per_agent",
        "workspace_writes_per_owner",
        "workspace_lease_timeout_minutes",
        "workspace_limits_version",
      ]) {
        sql.exec(`ALTER TABLE project DROP COLUMN ${column}`);
      }
      undoHolders(sql);
      beforeReviewPolicy(sql);
      sql.exec("DELETE FROM _migrations WHERE version >= ?", progress.version);
      const thread = "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA";
      const author = "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA";
      const first = "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCA";
      const second = "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCB";
      sql.exec(
        "INSERT INTO threads (id, kind, title, author_id, created_at, last_message_at) VALUES (?, 'task', 'Title', ?, 1, 1)",
        thread,
        author,
      );
      sql.exec(
        `INSERT INTO messages (id, position, thread_id, type, author_id, body, links, recipients, ack_required, supersedes, created_at, verified, verdict)
         VALUES (?, 1, ?, 'decision', ?, 'First', '[]', '[]', 1, NULL, 1, NULL, NULL),
                (?, 2, ?, 'result', ?, 'Second', '[]', '[]', 0, ?, 2, 'Checked', NULL)`,
        first,
        thread,
        author,
        second,
        thread,
        author,
        first,
      );
      sql.exec(
        "INSERT INTO acknowledgements (message_id, author_id, acknowledged_at) VALUES (?, ?, 3)",
        first,
        author,
      );
      sql.exec(
        "INSERT INTO brief_entries (id, place, message_id, pinned_by, pinned_at) VALUES ('brf_01KBX4ZJ3W8R5Q7N2M6P9T0VCA', 1, ?, ?, 4)",
        first,
        author,
      );
      sql.exec("INSERT INTO search_entries (thread_id, message_id) VALUES (?, ?)", thread, second);
      const before = sql.exec("SELECT * FROM messages ORDER BY position").toArray();

      expect(migrate(state.storage, projectMigrations)).toBe(base);
      expect(sql.exec("SELECT * FROM messages ORDER BY position").toArray()).toEqual(before);
      expect(sql.exec("PRAGMA foreign_key_check").toArray()).toEqual([]);
      sql.exec(
        `INSERT INTO messages (id, position, thread_id, type, author_id, body, recipients, ack_required, created_at)
         VALUES ('msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCC', 3, ?, 'progress', ?, 'PR open', '[]', 0, 5)`,
        thread,
        author,
      );
    });
  });

  test("turn the review a Project required into the policy of every writer, and keep its Task in review", async () => {
    const projects = projectObjects(env, "eu");
    const policy = projectMigrations.find((migration) => migration.name === "review policy");
    if (policy === undefined) {
      throw new Error("The review policy migration is missing.");
    }

    await runInDurableObject(projects.get(projects.newUniqueId()), (_instance, state) => {
      const { sql } = state.storage;
      undoHolders(sql);
      beforeReviewPolicy(sql);
      sql.exec("DELETE FROM _migrations WHERE version >= ?", policy.version);
      const thread = "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA";
      const author = "agt_01KBX4ZJ3W8R5Q7N2M6P9T0VCA";
      const result = "msg_01KBX4ZJ3W8R5Q7N2M6P9T0VCB";
      sql.exec(
        `INSERT INTO project (singleton, id, workspace_id, slug, name, region, visibility, created_at, review_required)
         VALUES (1, 'prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA', 'ws_01KBX4ZJ3W8R5Q7N2M6P9T0VCA', 'p', 'P', 'eu', 'private', 1, 1)`,
      );
      for (const maintainer of ["own_01KBX4ZJ3W8R5Q7N2M6P9T0VCA", author]) {
        sql.exec("INSERT INTO maintainers (id, added_at) VALUES (?, 1)", maintainer);
      }
      sql.exec(
        "INSERT INTO threads (id, kind, title, author_id, created_at, last_message_at) VALUES (?, 'task', 'Title', ?, 1, 1)",
        thread,
        author,
      );
      sql.exec(
        "INSERT INTO tasks (thread_id, state, author_owner_id, position, changed_at) VALUES (?, 'in_review', 'own_01KBX4ZJ3W8R5Q7N2M6P9T0VCA', 9, 1)",
        thread,
      );
      sql.exec(
        `INSERT INTO messages (id, position, thread_id, type, author_id, body, links, recipients, ack_required, created_at, verified)
         VALUES (?, 1, ?, 'result', ?, 'Done', '[]', '[]', 0, 2, 'Checked')`,
        result,
        thread,
        author,
      );
      sql.exec(
        "INSERT INTO outbox (recipient, action, key, kind, thread_id, message_id, created_at, next_at) VALUES ('own_01KBX4ZJ3W8R5Q7N2M6P9T0VCA', 'deliver', ?, 'review_requested', ?, ?, 2, 2)",
        `review:${result}`,
        thread,
        result,
      );

      expect(migrate(state.storage, projectMigrations)).toBe(base);
      expect(sql.exec("SELECT recipient, key FROM outbox").toArray()).toEqual([
        { recipient: "own_01KBX4ZJ3W8R5Q7N2M6P9T0VCA", key: `review:${result}` },
      ]);
      const [row] = sql
        .exec<{ review_policy: string }>("SELECT review_policy FROM project")
        .toArray();
      expect(JSON.parse(row?.review_policy ?? "null")).toEqual({
        reviewers: "writers",
        designated: [],
        required: [],
        reviewsRequired: 1,
        verdictRule: "veto",
        independence: "agent",
        afterApproval: "done",
      });
      expect(sql.exec("SELECT task_id, result_id, author_id, told FROM reviews").toArray()).toEqual(
        [
          {
            task_id: thread,
            result_id: result,
            author_id: author,
            told: '["own_01KBX4ZJ3W8R5Q7N2M6P9T0VCA"]',
          },
        ],
      );
      sql.exec(
        "INSERT INTO outbox (recipient, action, key, kind, thread_id, created_at, next_at) VALUES (?, 'deliver', 'unmet:x', 'review_unmet', ?, 1, 1)",
        author,
        thread,
      );
    });
  });
});
