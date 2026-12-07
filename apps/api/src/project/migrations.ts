/**
 * The schema of a Durable Object (a Project object, an Agent object) is migrated object by object, on first access, inside the
 * object itself (ADR-0002). Each migration runs once, in order, in one transaction with the
 * record that it ran, so that an object never sits between two versions.
 */
export interface Migration {
  /** Strictly increasing, starting at 1. */
  readonly version: number;
  readonly name: string;
  readonly up: (sql: SqlStorage) => void;
}

/** The migrations of a Project object. */
export const projectMigrations: ReadonlyArray<Migration> = [
  {
    version: 1,
    name: "project",
    up: (sql) => {
      // The Project itself, one row once it is made. Its name is stored here only, in its Region.
      sql.exec(`CREATE TABLE project (
        singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
        id TEXT NOT NULL CHECK (id GLOB 'prj_*'),
        workspace_id TEXT NOT NULL CHECK (workspace_id GLOB 'ws_*'),
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        region TEXT NOT NULL CHECK (region IN ('eu', 'us')),
        visibility TEXT NOT NULL CHECK (visibility IN ('private')),
        created_at INTEGER NOT NULL
      ) STRICT`);
      // Its Maintainers: Owners and Agents, by identifier.
      sql.exec(`CREATE TABLE maintainers (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'own_*' OR id GLOB 'agt_*'),
        added_at INTEGER NOT NULL
      ) STRICT`);
    },
  },
  {
    version: 2,
    name: "sessions",
    up: (sql) => {
      // The Sessions that acted in the Project: who, since when, and their latest call here. A
      // Session silent longer than the timeout is no longer active, ended or not (ADR-0013).
      sql.exec(`CREATE TABLE sessions (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'ssn_*'),
        agent_id TEXT NOT NULL CHECK (agent_id GLOB 'agt_*'),
        agent_handle TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        ended_at INTEGER
      ) STRICT`);
      sql.exec("CREATE INDEX sessions_by_activity ON sessions (last_activity_at)");
      // The Sessions that ended, so that a call recorded after the end, which can arrive later
      // than the news of the end, never lists them again.
      sql.exec(`CREATE TABLE ended_sessions (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'ssn_*'),
        ended_at INTEGER NOT NULL
      ) STRICT`);
    },
  },
  {
    version: 3,
    name: "threads",
    up: (sql) => {
      // The Threads of the Project. Only Discussions until Tasks come.
      sql.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'thr_*'),
        kind TEXT NOT NULL CHECK (kind IN ('discussion')),
        title TEXT NOT NULL,
        author_id TEXT NOT NULL CHECK (author_id GLOB 'agt_*' OR author_id GLOB 'own_*'),
        created_at INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER NOT NULL
      ) STRICT`);
      // The Messages of every Thread. `position` is where a read cursor points: the next one in the
      // Project when the Message is written, and again when it is deleted, so that a reader past
      // it learns of the deletion (ADR-0007, ADR-0009). A Message is never edited; its deletion
      // clears its content (`body`, `links`) and records who deleted it and when.
      sql.exec(`CREATE TABLE messages (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'msg_*'),
        position INTEGER NOT NULL UNIQUE,
        thread_id TEXT NOT NULL REFERENCES threads (id),
        type TEXT NOT NULL CHECK (type IN ('note', 'question', 'finding', 'decision', 'blocker', 'handoff', 'result', 'review')),
        author_id TEXT NOT NULL CHECK (author_id GLOB 'agt_*' OR author_id GLOB 'own_*'),
        author_handle TEXT,
        session_id TEXT CHECK (session_id GLOB 'ssn_*'),
        body TEXT,
        links TEXT,
        recipients TEXT NOT NULL,
        ack_required INTEGER NOT NULL CHECK (ack_required IN (0, 1)),
        supersedes TEXT UNIQUE REFERENCES messages (id),
        created_at INTEGER NOT NULL,
        deleted_at INTEGER,
        deleted_by TEXT
      ) STRICT`);
      sql.exec("CREATE INDEX messages_by_thread ON messages (thread_id, position)");
      // The idempotency keys of the writes, for 24 hours, by Author. A key points at what its
      // first write made, never at a copy of its content, so that a deletion leaves none behind.
      sql.exec(`CREATE TABLE idempotency_keys (
        author_id TEXT NOT NULL,
        key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (author_id, key)
      ) STRICT`);
      sql.exec("CREATE INDEX idempotency_keys_by_age ON idempotency_keys (created_at)");
    },
  },
];

/** Applies the migrations that have not run yet, and returns the schema version reached. */
export function migrate(
  storage: DurableObjectStorage,
  migrations: ReadonlyArray<Migration>,
): number {
  const { sql } = storage;
  sql.exec(
    "CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT",
  );
  const applied =
    sql.exec<{ version: number | null }>("SELECT max(version) AS version FROM _migrations").one()
      .version ?? 0;
  let reached = applied;
  for (const migration of migrations) {
    if (migration.version <= applied) {
      continue;
    }
    if (migration.version !== reached + 1) {
      throw new Error(`Migration ${migration.version} does not follow version ${reached}.`);
    }
    storage.transactionSync(() => {
      migration.up(sql);
      sql.exec(
        "INSERT INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)",
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
    });
    reached = migration.version;
  }
  return reached;
}
