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

/** The migrations of a Project object. The first tables arrive with Projects. */
export const projectMigrations: ReadonlyArray<Migration> = [];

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
