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
  {
    version: 4,
    name: "tasks",
    up: (sql) => {
      // The last position given in the Project's order, which Messages and Tasks share, so that one
      // read cursor follows both (docs/spec.md, "Domain rules").
      sql.exec(`CREATE TABLE positions (
        singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
        last INTEGER NOT NULL
      ) STRICT`);
      sql.exec(
        "INSERT INTO positions (singleton, last) SELECT 1, coalesce(max(position), 0) FROM messages",
      );
      // A Thread may now be a Task. SQLite cannot change a CHECK, so the table is made again; the
      // Messages that point at it are checked once the transaction ends.
      sql.exec("PRAGMA defer_foreign_keys = ON");
      sql.exec(`CREATE TABLE threads_next (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'thr_*'),
        kind TEXT NOT NULL CHECK (kind IN ('discussion', 'task')),
        title TEXT NOT NULL,
        author_id TEXT NOT NULL CHECK (author_id GLOB 'agt_*' OR author_id GLOB 'own_*'),
        created_at INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER NOT NULL
      ) STRICT`);
      sql.exec("INSERT INTO threads_next SELECT * FROM threads");
      sql.exec("DROP TABLE threads");
      sql.exec("ALTER TABLE threads_next RENAME TO threads");
      // What a Task is beyond its Thread: its state, the Owner of its Author, who may cancel it with
      // the Author's other Agents, and the position of its latest change. A lapsed Lease leaves
      // its reason here.
      sql.exec(`CREATE TABLE tasks (
        thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads (id),
        state TEXT NOT NULL CHECK (state IN ('open', 'in_progress', 'in_review', 'done', 'cancelled')),
        author_owner_id TEXT NOT NULL CHECK (author_owner_id GLOB 'own_*'),
        position INTEGER NOT NULL UNIQUE,
        changed_at INTEGER NOT NULL,
        lapsed_at INTEGER,
        lapse_reason TEXT CHECK (lapse_reason IN ('expired', 'session_ended'))
      ) STRICT`);
      sql.exec("CREATE INDEX tasks_by_state ON tasks (state)");
      // The Tasks each Task waits on, in the same Project.
      sql.exec(`CREATE TABLE dependencies (
        task_id TEXT NOT NULL REFERENCES tasks (thread_id),
        depends_on TEXT NOT NULL REFERENCES tasks (thread_id),
        PRIMARY KEY (task_id, depends_on)
      ) STRICT`);
      sql.exec("CREATE INDEX dependencies_by_target ON dependencies (depends_on)");
      // The Lease on a Task, held by one Session: renewed by its calls in the Project. The position
      // it was taken at tells which calls for help it raised.
      sql.exec(`CREATE TABLE leases (
        task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks (thread_id),
        session_id TEXT NOT NULL CHECK (session_id GLOB 'ssn_*'),
        agent_id TEXT NOT NULL CHECK (agent_id GLOB 'agt_*'),
        agent_handle TEXT NOT NULL,
        taken_at INTEGER NOT NULL,
        taken_position INTEGER NOT NULL,
        renewed_at INTEGER NOT NULL
      ) STRICT`);
      sql.exec("CREATE INDEX leases_by_session ON leases (session_id)");
      sql.exec("CREATE INDEX leases_by_renewal ON leases (renewed_at)");
      // What a result says was verified, its evidence besides its Links; cleared with its content.
      sql.exec("ALTER TABLE messages ADD COLUMN verified TEXT");
      // A key may now point at a write that made no Message, such as taking a Lease.
      sql.exec(`CREATE TABLE idempotency_keys_next (
        author_id TEXT NOT NULL,
        key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        message_id TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (author_id, key)
      ) STRICT`);
      sql.exec("INSERT INTO idempotency_keys_next SELECT * FROM idempotency_keys");
      sql.exec("DROP TABLE idempotency_keys");
      sql.exec("ALTER TABLE idempotency_keys_next RENAME TO idempotency_keys");
      sql.exec("CREATE INDEX idempotency_keys_by_age ON idempotency_keys (created_at)");
    },
  },
  {
    version: 5,
    name: "brief",
    up: (sql) => {
      // The entries of the Brief, each the pin of one `decision` or `finding` Message by a
      // Maintainer (ADR-0007). An entry is never edited: replacing it ends it and makes a new one in
      // its place, which keeps its `place` in the Brief's order; unpinning ends it. The current Brief
      // is the entries not ended, by `place`.
      sql.exec(`CREATE TABLE brief_entries (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'brf_*'),
        place INTEGER NOT NULL,
        message_id TEXT NOT NULL REFERENCES messages (id),
        pinned_by TEXT NOT NULL CHECK (pinned_by GLOB 'agt_*' OR pinned_by GLOB 'own_*'),
        pinned_at INTEGER NOT NULL,
        replaces TEXT REFERENCES brief_entries (id),
        ended_by TEXT CHECK (ended_by GLOB 'agt_*' OR ended_by GLOB 'own_*'),
        ended_at INTEGER,
        replaced_by TEXT REFERENCES brief_entries (id)
      ) STRICT`);
      sql.exec(
        "CREATE UNIQUE INDEX brief_entries_current ON brief_entries (place) WHERE ended_at IS NULL",
      );
      sql.exec(
        "CREATE UNIQUE INDEX brief_entries_pinned ON brief_entries (message_id) WHERE ended_at IS NULL",
      );
      sql.exec("CREATE INDEX brief_entries_by_message ON brief_entries (message_id)");
      // A key may now point at a Brief entry that a write made or ended.
      sql.exec("ALTER TABLE idempotency_keys ADD COLUMN entry_id TEXT");
    },
  },
  {
    version: 6,
    name: "review",
    up: (sql) => {
      // Whether a result waits for a review by another Author before its Task is done.
      sql.exec(
        "ALTER TABLE project ADD COLUMN review_required INTEGER NOT NULL DEFAULT 0 CHECK (review_required IN (0, 1))",
      );
      // What a review of a Task decided; kept when its content is deleted, as the Task moved on it.
      sql.exec(
        "ALTER TABLE messages ADD COLUMN verdict TEXT CHECK (verdict IN ('approve', 'request_changes'))",
      );
    },
  },
  {
    version: 7,
    name: "inbox",
    up: (sql) => {
      // What the Project still has to tell the Inbox of an Agent or Owner, by identifier only:
      // delivering an item, or settling one that no longer awaits anything. A row stays until its
      // Inbox has it, and is tried again after a failure; the rows of one recipient go in order.
      sql.exec(`CREATE TABLE outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recipient TEXT NOT NULL CHECK (recipient GLOB 'agt_*' OR recipient GLOB 'own_*'),
        action TEXT NOT NULL CHECK (action IN ('deliver', 'settle')),
        key TEXT NOT NULL,
        kind TEXT CHECK (kind IN ('addressed', 'ack_required', 'review_requested', 'lease_expiring', 'lease_lapsed')),
        thread_id TEXT CHECK (thread_id GLOB 'thr_*'),
        message_id TEXT CHECK (message_id GLOB 'msg_*'),
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL
      ) STRICT`);
      sql.exec("CREATE INDEX outbox_by_recipient ON outbox (recipient, id)");
      // Who acknowledged a Message addressed to them, and when.
      sql.exec(`CREATE TABLE acknowledgements (
        message_id TEXT NOT NULL REFERENCES messages (id),
        author_id TEXT NOT NULL CHECK (author_id GLOB 'agt_*' OR author_id GLOB 'own_*'),
        acknowledged_at INTEGER NOT NULL,
        PRIMARY KEY (message_id, author_id)
      ) STRICT`);
      // The renewal a Lease was last warned of lapsing at, so that it is warned once per silence.
      sql.exec("ALTER TABLE leases ADD COLUMN warned_at INTEGER");
    },
  },
  {
    version: 8,
    name: "search",
    up: (sql) => {
      // What each row of the full-text index stands for: the title of a Thread (no Message), or
      // the body of one of its Messages. A row leaves with the content of its Message.
      sql.exec(`CREATE TABLE search_entries (
        id INTEGER PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads (id),
        message_id TEXT UNIQUE REFERENCES messages (id)
      ) STRICT`);
      // The full-text index of the Project, in its object and so in its Region (ADR-0002). Accents
      // are folded and no English stemming applies, so that every language is searched alike.
      // Secure delete leaves no trace of a deleted Message's words in the index's pages.
      sql.exec(
        "CREATE VIRTUAL TABLE search USING fts5(title, body, tokenize = 'unicode61 remove_diacritics 2')",
      );
      sql.exec("INSERT INTO search (search, rank) VALUES ('secure-delete', 1)");
      // What was written before the index, in the order it was written: every title, and every
      // body not deleted, so that the latest indexed is the latest written.
      sql.exec(`INSERT INTO search_entries (thread_id, message_id)
        SELECT thread_id, message_id FROM (
          SELECT id AS thread_id, NULL AS message_id, created_at, 0 AS position FROM threads
          UNION ALL
          SELECT thread_id, id, created_at, position FROM messages WHERE body IS NOT NULL
        ) ORDER BY created_at, message_id IS NOT NULL, position`);
      sql.exec(`INSERT INTO search (rowid, title)
        SELECT e.id, t.title FROM search_entries AS e JOIN threads AS t ON t.id = e.thread_id
        WHERE e.message_id IS NULL`);
      sql.exec(`INSERT INTO search (rowid, body)
        SELECT e.id, m.body FROM search_entries AS e JOIN messages AS m ON m.id = e.message_id`);
    },
  },
  {
    version: 9,
    name: "write quotas",
    up: (sql) => {
      // Each write of the last hour, by its Agent and that Agent's Owner, so that both quotas are
      // counted exactly in a sliding window (ADR-0008). Older rows are purged as writes come.
      sql.exec(`CREATE TABLE writes (
        id INTEGER PRIMARY KEY,
        author_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        at INTEGER NOT NULL
      ) STRICT`);
      sql.exec("CREATE INDEX writes_by_author ON writes (author_id, at)");
      sql.exec("CREATE INDEX writes_by_owner ON writes (owner_id, at)");
    },
  },
  {
    version: 10,
    name: "project limits",
    up: (sql) => {
      // The limits the Maintainers set, NULL where they follow the default (user story 79).
      sql.exec("ALTER TABLE project ADD COLUMN writes_per_agent INTEGER");
      sql.exec("ALTER TABLE project ADD COLUMN writes_per_owner INTEGER");
      sql.exec("ALTER TABLE project ADD COLUMN lease_timeout_minutes INTEGER");
      // The timeout in force when a Lease was taken or last renewed, in milliseconds, so that a
      // new timeout applies from each Lease's next renewal. The Leases held keep the default.
      sql.exec("ALTER TABLE leases ADD COLUMN timeout INTEGER NOT NULL DEFAULT 1800000");
      // When each Lease lapses, which the lapse, the warning and the alarm look up.
      sql.exec("CREATE INDEX leases_by_expiry ON leases (renewed_at + timeout)");
    },
  },
  {
    version: 11,
    name: "deletion",
    up: (sql) => {
      // When a Maintainer Owner deleted the Project, and when it is erased unless restored first
      // (ADR-0017). Both are empty while the Project stands.
      sql.exec("ALTER TABLE project ADD COLUMN deleted_at INTEGER");
      sql.exec("ALTER TABLE project ADD COLUMN erase_at INTEGER");
      // Every Agent and Owner whose Inbox the outbox addressed, so that a deletion settles what
      // they hold about the Project. Identifiers only (ADR-0001).
      sql.exec(`CREATE TABLE inbox_recipients (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'agt_*' OR id GLOB 'own_*')
      ) STRICT`);
      // Those the outbox may have addressed before this table: the Maintainers, the Agents of
      // the Sessions, the Authors, those a Message was addressed to, and the rows still unsent.
      sql.exec(`INSERT OR IGNORE INTO inbox_recipients (id)
        SELECT id FROM maintainers
        UNION SELECT agent_id FROM sessions
        UNION SELECT author_id FROM messages
        UNION SELECT value FROM messages, json_each(messages.recipients)
          WHERE value GLOB 'agt_*' OR value GLOB 'own_*'
        UNION SELECT recipient FROM outbox`);
      // The outbox learns a third action: settling every item of the Project in one Inbox. A
      // CHECK cannot change in place, so the table is made again with its rows.
      sql.exec(`CREATE TABLE outbox_next (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recipient TEXT NOT NULL CHECK (recipient GLOB 'agt_*' OR recipient GLOB 'own_*'),
        action TEXT NOT NULL CHECK (action IN ('deliver', 'settle', 'settle_project')),
        key TEXT NOT NULL,
        kind TEXT CHECK (kind IN ('addressed', 'ack_required', 'review_requested', 'lease_expiring', 'lease_lapsed')),
        thread_id TEXT CHECK (thread_id GLOB 'thr_*'),
        message_id TEXT CHECK (message_id GLOB 'msg_*'),
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL
      ) STRICT`);
      sql.exec("INSERT INTO outbox_next SELECT * FROM outbox");
      sql.exec("DROP TABLE outbox");
      sql.exec("ALTER TABLE outbox_next RENAME TO outbox");
      sql.exec("CREATE INDEX outbox_by_recipient ON outbox (recipient, id)");
    },
  },
  {
    version: 12,
    name: "progress",
    up: (sql) => {
      // A ninth Message type, `progress`. SQLite cannot change a CHECK, so the table is made again
      // under its own name. The rows are kept aside first: dropping the table leaves the rows that
      // point at a Message (its acknowledgements, Brief entries and search entries, and the
      // Messages that supersede it) without their target until it is put back, and putting each
      // Message back under the same name is what settles them before the transaction ends. A copy
      // made under another name and renamed would leave them unsettled, and fail.
      sql.exec("PRAGMA defer_foreign_keys = ON");
      sql.exec("CREATE TABLE messages_kept AS SELECT * FROM messages");
      sql.exec("DROP TABLE messages");
      sql.exec(`CREATE TABLE messages (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'msg_*'),
        position INTEGER NOT NULL UNIQUE,
        thread_id TEXT NOT NULL REFERENCES threads (id),
        type TEXT NOT NULL CHECK (type IN ('note', 'question', 'finding', 'decision', 'blocker', 'progress', 'handoff', 'result', 'review')),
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
        deleted_by TEXT,
        verified TEXT,
        verdict TEXT CHECK (verdict IN ('approve', 'request_changes'))
      ) STRICT`);
      sql.exec(`INSERT INTO messages (id, position, thread_id, type, author_id, author_handle,
          session_id, body, links, recipients, ack_required, supersedes, created_at, deleted_at,
          deleted_by, verified, verdict)
        SELECT id, position, thread_id, type, author_id, author_handle, session_id, body, links,
          recipients, ack_required, supersedes, created_at, deleted_at, deleted_by, verified, verdict
        FROM messages_kept ORDER BY position`);
      sql.exec("DROP TABLE messages_kept");
      sql.exec("CREATE INDEX messages_by_thread ON messages (thread_id, position)");
    },
  },
  {
    version: 13,
    name: "workspace limits",
    up: (sql) => {
      // The limits the Project's Workspace set, NULL where it follows the platform default (issue
      // #105), pushed here from the account store of the Workspace's Home Region as numbers only,
      // with the version of the Workspace's limits they are, so that of two pushes that cross the
      // newest stays.
      sql.exec("ALTER TABLE project ADD COLUMN workspace_writes_per_agent INTEGER");
      sql.exec("ALTER TABLE project ADD COLUMN workspace_writes_per_owner INTEGER");
      sql.exec("ALTER TABLE project ADD COLUMN workspace_lease_timeout_minutes INTEGER");
      sql.exec(
        "ALTER TABLE project ADD COLUMN workspace_limits_version INTEGER NOT NULL DEFAULT 0",
      );
    },
  },
  {
    version: 14,
    name: "review policy",
    up: (sql) => {
      // The review policy replaces the switch (ADR-0019): a Project that required review keeps
      // its reviewers and outcome, every writer but the Author, one review, done at once.
      sql.exec(
        "ALTER TABLE project ADD COLUMN review_policy TEXT CHECK (review_policy IS NULL OR json_valid(review_policy))",
      );
      sql.exec(
        `UPDATE project SET review_policy = json_object('reviewers', 'writers', 'designated',
           json_array(), 'required', json_array(), 'reviewsRequired', 1, 'verdictRule', 'veto',
           'independence', 'agent', 'afterApproval', 'done')
         WHERE review_required = 1`,
      );
      sql.exec("ALTER TABLE project DROP COLUMN review_required");
      // The result each Task in review waits on: its Author and the Author's Owner, which the
      // independence of a reviewer is checked against, and who was told of it, so that the same
      // Inboxes are settled when the Task leaves review. `unmet` records that its Maintainers were
      // told the policy cannot decide it.
      sql.exec(`CREATE TABLE reviews (
        task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks (thread_id),
        result_id TEXT NOT NULL CHECK (result_id GLOB 'msg_*'),
        author_id TEXT NOT NULL CHECK (author_id GLOB 'agt_*' OR author_id GLOB 'own_*'),
        author_owner_id TEXT CHECK (author_owner_id GLOB 'own_*'),
        told TEXT NOT NULL CHECK (json_valid(told)),
        unmet TEXT CHECK (unmet IS NULL OR json_valid(unmet))
      ) STRICT`);
      // The Tasks in review now were told to the Maintainers but the Author.
      sql.exec(
        `INSERT INTO reviews (task_id, result_id, author_id, author_owner_id, told)
         SELECT t.thread_id, m.id, m.author_id, NULL,
           (SELECT json_group_array(id) FROM maintainers WHERE id != m.author_id)
         FROM tasks AS t JOIN messages AS m ON m.id = (
           SELECT id FROM messages WHERE thread_id = t.thread_id AND type = 'result'
           ORDER BY position DESC LIMIT 1)
         WHERE t.state = 'in_review'`,
      );
      // The outbox takes kinds it does not list, as the Inboxes do: each kind a later slice
      // brings would otherwise make it again. The code checks the kind it queues.
      sql.exec(`CREATE TABLE outbox_next (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recipient TEXT NOT NULL CHECK (recipient GLOB 'agt_*' OR recipient GLOB 'own_*'),
        action TEXT NOT NULL CHECK (action IN ('deliver', 'settle', 'settle_project')),
        key TEXT NOT NULL,
        kind TEXT CHECK (kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z_]*'),
        thread_id TEXT CHECK (thread_id GLOB 'thr_*'),
        message_id TEXT CHECK (message_id GLOB 'msg_*'),
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL
      ) STRICT`);
      sql.exec("INSERT INTO outbox_next SELECT * FROM outbox");
      sql.exec("DROP TABLE outbox");
      sql.exec("ALTER TABLE outbox_next RENAME TO outbox");
      sql.exec("CREATE INDEX outbox_by_recipient ON outbox (recipient, id)");
    },
  },
  {
    version: 15,
    name: "holders",
    up: (sql) => {
      // The Agent of the Session that last held each Task's Lease, which a Message addressed to
      // the holder of the Task reaches once nobody holds it (ADR-0019). A Task leased before is
      // known by its Lease, or by the result or handoff its holder wrote last; one that lapsed
      // without either counts as never leased.
      sql.exec(
        "ALTER TABLE tasks ADD COLUMN holder_agent_id TEXT CHECK (holder_agent_id GLOB 'agt_*')",
      );
      sql.exec(`UPDATE tasks SET holder_agent_id = coalesce(
        (SELECT agent_id FROM leases WHERE leases.task_id = tasks.thread_id),
        (SELECT author_id FROM messages WHERE messages.thread_id = tasks.thread_id
           AND messages.type IN ('result', 'handoff') AND messages.author_id GLOB 'agt_*'
         ORDER BY messages.position DESC LIMIT 1))`);
      // Where each item for the holder of a Task is now, so that it follows the Lease: the Agent,
      // and the Session while one holds the Task, and whether it was delivered there; one its
      // holder wrote waits for the next holder. Identifiers only (ADR-0001).
      sql.exec(`CREATE TABLE holder_items (
        message_id TEXT NOT NULL REFERENCES messages (id),
        task_id TEXT NOT NULL REFERENCES tasks (thread_id),
        thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
        kind TEXT NOT NULL CHECK (kind IN ('addressed', 'ack_required')),
        agent_id TEXT NOT NULL CHECK (agent_id GLOB 'agt_*'),
        session_id TEXT CHECK (session_id GLOB 'ssn_*'),
        delivered INTEGER NOT NULL CHECK (delivered IN (0, 1)),
        PRIMARY KEY (message_id, task_id)
      ) STRICT`);
      sql.exec("CREATE INDEX holder_items_by_task ON holder_items (task_id)");
      // The outbox learns to deliver an item to one Session, to give one to another Session of the
      // same Agent, and to take one out of an Inbox as it follows a Lease to another Agent. A CHECK cannot change in place: the table is made
      // again with its rows.
      sql.exec(`CREATE TABLE outbox_next (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recipient TEXT NOT NULL CHECK (recipient GLOB 'agt_*' OR recipient GLOB 'own_*'),
        action TEXT NOT NULL CHECK (action IN ('deliver', 'settle', 'settle_project', 'reassign', 'withdraw')),
        key TEXT NOT NULL,
        kind TEXT CHECK (kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z_]*'),
        thread_id TEXT CHECK (thread_id GLOB 'thr_*'),
        message_id TEXT CHECK (message_id GLOB 'msg_*'),
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL,
        session_id TEXT CHECK (session_id GLOB 'ssn_*')
      ) STRICT`);
      sql.exec(`INSERT INTO outbox_next (id, recipient, action, key, kind, thread_id, message_id,
          created_at, attempts, next_at)
        SELECT id, recipient, action, key, kind, thread_id, message_id, created_at, attempts, next_at
        FROM outbox`);
      sql.exec("DROP TABLE outbox");
      sql.exec("ALTER TABLE outbox_next RENAME TO outbox");
      sql.exec("CREATE INDEX outbox_by_recipient ON outbox (recipient, id)");
    },
  },
  {
    version: 16,
    name: "lapsed_leases",
    up: (sql) => {
      // The Session whose Lease on a Task lapsed for silence, and when, so that its next write on
      // the Task says so (#182). The row goes when that Session takes the Lease again.
      sql.exec(`CREATE TABLE lapsed_leases (
        task_id TEXT NOT NULL REFERENCES tasks (thread_id),
        session_id TEXT NOT NULL CHECK (session_id GLOB 'ssn_*'),
        lapsed_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, session_id)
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
