/**
 * The schema of a Project object is migrated object by object, on first access, inside the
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
      throw new Error(`Project migration ${migration.version} does not follow version ${reached}.`);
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
