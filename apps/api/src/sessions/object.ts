import { DurableObject } from "cloudflare:workers";
import { newId } from "../ids.ts";
import { isRegion } from "../regions.ts";
import type { Located } from "../regions.ts";
import { migrate } from "../project/migrations.ts";
import type { Migration } from "../project/migrations.ts";
import { sessionIdleTimeout } from "./policy.ts";

/** A Session as its Agent object holds it. Times are milliseconds since the epoch. */
export interface SessionRecord {
  readonly id: string;
  readonly openedAt: number;
  readonly lastActivityAt: number;
}

/** A Session that has just ended, and the Projects it acted in, which have to learn of its end. */
export interface EndedSession extends SessionRecord {
  readonly projects: ReadonlyArray<Located>;
}

type SessionRow = { id: string; opened_at: number; last_activity_at: number };

/** The migrations of an Agent object. */
export const agentMigrations: ReadonlyArray<Migration> = [
  {
    version: 1,
    name: "sessions",
    up: (sql) => {
      // The Sessions of the Agent. An ended one keeps its row, with why it ended.
      sql.exec(`CREATE TABLE sessions (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'ssn_*'),
        opened_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        ended_at INTEGER,
        end_reason TEXT CHECK (end_reason IN ('ended', 'expired'))
      ) STRICT`);
      // The Projects each Session acted in, by identifier and Region: no content (ADR-0001).
      sql.exec(`CREATE TABLE session_projects (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        project_id TEXT NOT NULL CHECK (project_id GLOB 'prj_*'),
        project_region TEXT NOT NULL CHECK (project_region IN ('eu', 'us')),
        PRIMARY KEY (session_id, project_id)
      ) STRICT`);
    },
  },
];

/**
 * The Agent object: one per Agent, in the jurisdiction of its Home Region (ADR-0013). It holds the
 * Agent's Sessions, so that every call of the Agent touches its own object only, and nothing that
 * other Agents do. An Agent that no Owner has claimed yet is named by its registration instead.
 * Reach it through `agentObject()` in `src/sessions/sessions.ts`, never through the binding.
 */
export class AgentObject extends DurableObject<Cloudflare.Env> {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage, agentMigrations);
    });
  }

  /** Opens a new Session. */
  open(now: number): SessionRecord {
    const id = newId("ssn", now);
    this.ctx.storage.sql.exec(
      "INSERT INTO sessions (id, opened_at, last_activity_at) VALUES (?, ?, ?)",
      id,
      now,
      now,
    );
    return { id, openedAt: now, lastActivityAt: now };
  }

  /**
   * Records a call of the Session `id`, in `project` if the call acts in one, and returns the
   * Session. A Session that has ended, that stayed silent too long, or that is not this Agent's,
   * returns `undefined`; one found silent too long is ended then, as expired.
   */
  touch(id: string, now: number, project?: Located): SessionRecord | undefined {
    const { sql } = this.ctx.storage;
    return this.ctx.storage.transactionSync(() => {
      const session = this.#open(id, now);
      if (session === undefined) {
        return undefined;
      }
      sql.exec("UPDATE sessions SET last_activity_at = ? WHERE id = ?", now, id);
      if (project !== undefined) {
        sql.exec(
          "INSERT OR IGNORE INTO session_projects (session_id, project_id, project_region) VALUES (?, ?, ?)",
          id,
          project.id,
          project.region,
        );
      }
      return { ...session, lastActivityAt: now };
    });
  }

  /** Ends the Session `id` at the Agent's request. `undefined` if it was not open. */
  end(id: string, now: number): EndedSession | undefined {
    const { sql } = this.ctx.storage;
    return this.ctx.storage.transactionSync(() => {
      const session = this.#open(id, now);
      if (session === undefined) {
        return undefined;
      }
      sql.exec("UPDATE sessions SET ended_at = ?, end_reason = 'ended' WHERE id = ?", now, id);
      const projects = sql
        .exec<{ project_id: string; project_region: string }>(
          "SELECT project_id, project_region FROM session_projects WHERE session_id = ? ORDER BY project_id",
          id,
        )
        .toArray()
        .flatMap(({ project_id: projectId, project_region: region }) =>
          isRegion(region) ? [{ id: projectId, region }] : [],
        );
      return { ...session, projects };
    });
  }

  /** The Session `id` if it has ended, with when it did. */
  ended(id: string): (SessionRecord & { readonly endedAt: number }) | undefined {
    const [row] = this.ctx.storage.sql
      .exec<SessionRow & { ended_at: number }>(
        "SELECT id, opened_at, last_activity_at, ended_at FROM sessions WHERE id = ? AND ended_at IS NOT NULL",
        id,
      )
      .toArray();
    return row === undefined
      ? undefined
      : {
          id: row.id,
          openedAt: row.opened_at,
          lastActivityAt: row.last_activity_at,
          endedAt: row.ended_at,
        };
  }

  /** The Session `id` while it is open; ended as expired if it stayed silent too long. */
  #open(id: string, now: number): SessionRecord | undefined {
    const { sql } = this.ctx.storage;
    const [row] = sql
      .exec<SessionRow>(
        "SELECT id, opened_at, last_activity_at FROM sessions WHERE id = ? AND ended_at IS NULL",
        id,
      )
      .toArray();
    if (row === undefined) {
      return undefined;
    }
    const deadline = row.last_activity_at + sessionIdleTimeout;
    if (now >= deadline) {
      sql.exec(
        "UPDATE sessions SET ended_at = ?, end_reason = 'expired' WHERE id = ?",
        deadline,
        id,
      );
      return undefined;
    }
    return { id: row.id, openedAt: row.opened_at, lastActivityAt: row.last_activity_at };
  }
}
