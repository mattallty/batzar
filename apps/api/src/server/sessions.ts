import type { Pool, PoolClient } from "pg";
import { idempotencyWindow } from "../idempotency.ts";
import type { Idempotency } from "../idempotency.ts";
import { newId } from "../ids.ts";
import { isRegion } from "../regions.ts";
import type { Located } from "../regions.ts";
import { sessionIdleTimeout } from "../sessions/policy.ts";
import type { EndedSession, Keyed, SessionRecord, SessionStore } from "../sessions/store.ts";
import { inTransaction } from "./sql.ts";
import { notifyWaits } from "./waits.ts";

/**
 * How often a call records its Session's latest activity at most (ADR-0022): a call within a
 * minute of the recorded one writes nothing, which the 30 minutes of silence allow. The silence is
 * counted from the recorded activity, so a Session may expire up to a minute before 30 minutes
 * have passed since its latest call.
 */
export const activityGranularity = 60 * 1000;

type Queryable = Pick<Pool | PoolClient, "query">;

type SessionRow = { id: string; opened_at: Date; last_activity_at: Date };

type KeyRow = { fingerprint: string; session_id: string };

const sessionColumns = "id, opened_at, last_activity_at";

function record(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    openedAt: row.opened_at.getTime(),
    lastActivityAt: row.last_activity_at.getTime(),
  };
}

/** The idle timeout of a Session, as an interval PostgreSQL adds to its latest activity. */
const idleTimeout = `${sessionIdleTimeout} milliseconds`;

/**
 * The Sessions on the server: the rows of `sessions`, `session_projects` and `session_keys`
 * (migrations/postgres/0002_sessions.sql), in place of the Agent object of the Workers runtime.
 * Times come from the API's clock, never from the database's.
 */
export function serverSessions(pool: Pool): SessionStore {
  return {
    open(identityId, now, idempotency) {
      if (idempotency === undefined) {
        return insert(pool, identityId, now);
      }
      return inTransaction(pool, async (client) => {
        const kept = await keptKey(client, identityId, idempotency, now);
        if (kept === "idempotency_key_reused") {
          return kept;
        }
        if (kept !== undefined) {
          return openSession(client, identityId, kept.session_id, now);
        }
        const opened = await insert(client, identityId, now);
        await keep(client, identityId, idempotency, opened.id, now);
        return opened;
      });
    },

    async touch(identityId, id, now, project) {
      if (project === undefined) {
        return touched(pool, identityId, id, now, false);
      }
      // The Session and whether it knows the Project, in one statement (#244).
      const { rows } = await pool.query<SessionRow & { known: boolean }>(
        `SELECT ${sessionColumns}, EXISTS (
           SELECT 1 FROM session_projects WHERE session_id = $1 AND project_id = $3
         ) AS known
         FROM sessions WHERE id = $1 AND identity_id = $2 AND ended_at IS NULL`,
        [id, identityId, project.id],
      );
      const [row] = rows;
      if (row === undefined) {
        return undefined;
      }
      if (row.known) {
        // The end of the Session tells this Project already: nothing to add. A Session read
        // within the minute of its last activity, and not past its deadline, needs no more.
        const session = record(row);
        const fresh =
          now - session.lastActivityAt < activityGranularity &&
          now < session.lastActivityAt + sessionIdleTimeout;
        return fresh ? session : touched(pool, identityId, id, now, false);
      }
      return inTransaction(pool, async (client) => {
        // The Session's row stays locked until the Project is recorded, so that an end that runs
        // meanwhile waits for it and tells this Project, or ends the Session first, and then this
        // finds it ended.
        const session = await touched(client, identityId, id, now, true);
        if (session !== undefined) {
          await client.query(
            "INSERT INTO session_projects (session_id, project_id, project_region) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
            [id, project.id, project.region],
          );
        }
        return session;
      });
    },

    end(identityId, id, now, idempotency) {
      return inTransaction(pool, async (client): Promise<Keyed<EndedSession | undefined>> => {
        const kept = await keptKey(client, identityId, idempotency, now);
        if (kept === "idempotency_key_reused") {
          return kept;
        }
        if (kept !== undefined) {
          const ended = await endedSession(client, identityId, kept.session_id);
          return ended === undefined
            ? undefined
            : { ...ended, projects: await projectsOf(client, ended.id) };
        }
        const session = await openSession(client, identityId, id, now, true);
        if (session === undefined) {
          return undefined;
        }
        await client.query(
          "UPDATE sessions SET ended_at = $2, end_reason = 'ended' WHERE id = $1",
          [id, new Date(now)],
        );
        // The waits of the Session close as it ends, in whichever process holds them.
        await notifyWaits(client, { session: id });
        if (idempotency !== undefined) {
          await keep(client, identityId, idempotency, id, now);
        }
        return { ...session, endedAt: now, projects: await projectsOf(client, id) };
      });
    },

    ended(identityId, id) {
      return endedSession(pool, identityId, id);
    },
  };
}

/** Opens a new Session of `identityId`. */
async function insert(db: Queryable, identityId: string, now: number): Promise<SessionRecord> {
  const id = newId("ssn", now);
  await db.query(
    "INSERT INTO sessions (id, identity_id, opened_at, last_activity_at) VALUES ($1, $2, $3, $3)",
    [id, identityId, new Date(now)],
  );
  return { id, openedAt: now, lastActivityAt: now };
}

/**
 * The Session `id` of `identityId` while it is open, locked for the rest of the transaction if
 * `lock`; ended as expired, and `undefined`, if it stayed silent too long.
 */
async function openSession(
  db: Queryable,
  identityId: string,
  id: string,
  now: number,
  lock = false,
  again = true,
): Promise<SessionRecord | undefined> {
  const { rows } = await db.query<SessionRow>(
    `SELECT ${sessionColumns} FROM sessions WHERE id = $1 AND identity_id = $2 AND ended_at IS NULL${lock ? " FOR NO KEY UPDATE" : ""}`,
    [id, identityId],
  );
  const [row] = rows;
  if (row === undefined) {
    return undefined;
  }
  const session = record(row);
  if (now >= session.lastActivityAt + sessionIdleTimeout) {
    // Ended at its deadline, unless a call recorded since kept it open: then it is read again,
    // as that call left it.
    const expired = await db.query(
      `UPDATE sessions SET ended_at = last_activity_at + $3::interval, end_reason = 'expired'
       WHERE id = $1 AND ended_at IS NULL AND last_activity_at + $3::interval <= $2`,
      [id, new Date(now), idleTimeout],
    );
    return expired.rowCount === 0 && again
      ? openSession(db, identityId, id, now, lock, false)
      : undefined;
  }
  return session;
}

/**
 * Records a call of the Session `id` of `identityId`, at most once a minute, and returns the
 * Session while it is open. With `lock`, its row stays locked for the rest of the transaction.
 */
async function touched(
  db: Queryable,
  identityId: string,
  id: string,
  now: number,
  lock: boolean,
): Promise<SessionRecord | undefined> {
  const session = await openSession(db, identityId, id, now, lock);
  if (session === undefined) {
    return undefined;
  }
  if (now - session.lastActivityAt < activityGranularity) {
    return session;
  }
  const recorded = await db.query(
    "UPDATE sessions SET last_activity_at = $2 WHERE id = $1 AND ended_at IS NULL AND last_activity_at < $2",
    [id, new Date(now)],
  );
  if (recorded.rowCount === 0) {
    // Another call went first: it recorded a later activity, or found the Session expired.
    return openSession(db, identityId, id, now, lock, false);
  }
  return { ...session, lastActivityAt: now };
}

/** The Session `id` of `identityId` if it has ended, with when it did. */
async function endedSession(
  db: Queryable,
  identityId: string,
  id: string,
): Promise<(SessionRecord & { readonly endedAt: number }) | undefined> {
  const { rows } = await db.query<SessionRow & { ended_at: Date }>(
    `SELECT ${sessionColumns}, ended_at FROM sessions WHERE id = $1 AND identity_id = $2 AND ended_at IS NOT NULL`,
    [id, identityId],
  );
  const [row] = rows;
  return row === undefined ? undefined : { ...record(row), endedAt: row.ended_at.getTime() };
}

/** The Projects the Session `id` acted in. */
async function projectsOf(db: Queryable, id: string): Promise<Array<Located>> {
  const { rows } = await db.query<{ project_id: string; project_region: string }>(
    `SELECT project_id, project_region FROM session_projects WHERE session_id = $1 ORDER BY project_id COLLATE "C"`,
    [id],
  );
  return rows.flatMap(({ project_id: projectId, project_region: region }) =>
    isRegion(region) ? [{ id: projectId, region }] : [],
  );
}

/**
 * The key `idempotency` of `identityId` as it is kept, after forgetting the identity's keys older than
 * the window: `idempotency_key_reused` if it came with another request. Two writes with one key
 * wait for each other until the first commits, so that the second replays it.
 */
async function keptKey(
  client: PoolClient,
  identityId: string,
  idempotency: Idempotency | undefined,
  now: number,
): Promise<KeyRow | "idempotency_key_reused" | undefined> {
  if (idempotency === undefined) {
    return undefined;
  }
  // No row may exist yet to lock: the key itself is locked.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `session_key:${identityId}:${idempotency.key}`,
  ]);
  await client.query("DELETE FROM session_keys WHERE identity_id = $1 AND created_at <= $2", [
    identityId,
    new Date(now - idempotencyWindow),
  ]);
  const { rows } = await client.query<KeyRow>(
    "SELECT fingerprint, session_id FROM session_keys WHERE identity_id = $1 AND key = $2",
    [identityId, idempotency.key],
  );
  const [kept] = rows;
  if (kept === undefined) {
    return undefined;
  }
  return kept.fingerprint === idempotency.fingerprint ? kept : "idempotency_key_reused";
}

/** Keeps `idempotency` with the Session the write opened or ended. */
async function keep(
  client: PoolClient,
  identityId: string,
  idempotency: Idempotency,
  sessionId: string,
  now: number,
): Promise<void> {
  await client.query(
    "INSERT INTO session_keys (identity_id, key, fingerprint, session_id, created_at) VALUES ($1, $2, $3, $4, $5)",
    [identityId, idempotency.key, idempotency.fingerprint, sessionId, new Date(now)],
  );
}
