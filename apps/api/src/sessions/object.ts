import { DurableObject } from "cloudflare:workers";
import { z } from "@hono/zod-openapi";
import { idempotencyWindow } from "../idempotency.ts";
import type { Idempotency } from "../idempotency.ts";
import { newId } from "../ids.ts";
import { isRegion } from "../regions.ts";
import type { Located } from "../regions.ts";
import { migrate } from "../project/migrations.ts";
import type { Migration } from "../project/migrations.ts";
import { sessionIdleTimeout } from "./policy.ts";
import { Inbox, inboxMigration, inboxSessionsMigration, renderItem } from "../inbox/inbox.ts";
import type { Delivery, InboxItem, InboxPage, InboxQuery } from "../inbox/inbox.ts";

/** What a wait asks for, kept on its WebSocket across hibernation. */
const Waiting = z.object({ sessionId: z.string(), projectId: z.string().optional() });
type Waiting = z.infer<typeof Waiting>;

/** What the wait on `socket` asks for, if it is one. */
function waitingOn(socket: WebSocket): Waiting | undefined {
  const parsed = Waiting.safeParse(socket.deserializeAttachment());
  return parsed.success ? parsed.data : undefined;
}

/** How many items a wait sends at most when it opens on items already waiting. */
const waitBacklog = 20;

/** A Session as its Agent object holds it. Times are milliseconds since the epoch. */
export interface SessionRecord {
  readonly id: string;
  readonly openedAt: number;
  readonly lastActivityAt: number;
}

/** A Session that has ended, and the Projects it acted in, which have to learn of its end. */
export interface EndedSession extends SessionRecord {
  readonly endedAt: number;
  readonly projects: ReadonlyArray<Located>;
}

/**
 * What a write with an idempotency key did, or `idempotency_key_reused` when the key was kept for
 * another request, and nothing was written. A replay answers what the first write made.
 */
export type Keyed<T> = T | "idempotency_key_reused";

/**
 * The key of a `project_create`: the identifier the Project takes, fixed when the key is first
 * reserved so that every attempt makes the same Project, and when this reservation was made.
 * `fresh` when this call made it.
 */
export interface ProjectKey {
  readonly projectId: string;
  readonly reservedAt: number;
  readonly fresh: boolean;
}

/**
 * How long a reservation of a key of `project_create` holds while its Project is not found made:
 * past that, the call that reserved it is taken to have failed, and another one may make it.
 */
export const projectReservation = 60 * 1000;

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
  {
    version: 2,
    name: "idempotency_keys",
    up: (sql) => {
      // The idempotency keys of the Agent's writes that this object serves, kept 24 hours: the
      // fingerprint of the request and what the write made, by identifier only. A key of
      // `project_create` holds the identifier its Project takes from the moment it is reserved.
      sql.exec(`CREATE TABLE idempotency_keys (
        key TEXT PRIMARY KEY NOT NULL,
        fingerprint TEXT NOT NULL,
        session_id TEXT CHECK (session_id GLOB 'ssn_*'),
        project_id TEXT CHECK (project_id GLOB 'prj_*'),
        created_at INTEGER NOT NULL
      ) STRICT`);
    },
  },
  inboxMigration(3),
  inboxSessionsMigration(4),
];

type KeyRow = {
  fingerprint: string;
  session_id: string | null;
  project_id: string | null;
  created_at: number;
};

/**
 * The Agent object: one per Agent, in the jurisdiction of its Home Region (ADR-0013). It holds the
 * Agent's Sessions, so that every call of the Agent touches its own object only, and nothing that
 * other Agents do. An Agent that no Owner has claimed yet is named by its registration instead.
 * Reach it through `agentObject()` in `src/sessions/sessions.ts`, never through the binding.
 */
export class AgentObject extends DurableObject<Cloudflare.Env> {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    void ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage, agentMigrations);
    });
  }

  /**
   * Opens a new Session. A replay of `idempotency` returns the Session the first call opened, as
   * it stands now: `undefined` once it has ended.
   */
  open(now: number, idempotency?: Idempotency): Keyed<SessionRecord | undefined> {
    const { sql } = this.ctx.storage;
    return this.ctx.storage.transactionSync(() => {
      const kept = this.#kept(idempotency, now);
      if (kept === "idempotency_key_reused") {
        return kept;
      }
      if (kept !== undefined && kept.session_id !== null) {
        return this.#open(kept.session_id, now);
      }
      const id = newId("ssn", now);
      sql.exec(
        "INSERT INTO sessions (id, opened_at, last_activity_at) VALUES (?, ?, ?)",
        id,
        now,
        now,
      );
      this.#keep(idempotency, { sessionId: id }, now);
      return { id, openedAt: now, lastActivityAt: now };
    });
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

  /**
   * Ends the Session `id` at the Agent's request. `undefined` if it was not open. A replay of
   * `idempotency` returns the Session as the first call ended it.
   */
  end(id: string, now: number, idempotency?: Idempotency): Keyed<EndedSession | undefined> {
    const { sql } = this.ctx.storage;
    return this.ctx.storage.transactionSync(() => {
      const kept = this.#kept(idempotency, now);
      if (kept === "idempotency_key_reused") {
        return kept;
      }
      if (kept !== undefined && kept.session_id !== null) {
        const ended = this.ended(kept.session_id);
        return ended === undefined ? undefined : { ...ended, projects: this.#projects(ended.id) };
      }
      const session = this.#open(id, now);
      if (session === undefined) {
        return undefined;
      }
      sql.exec("UPDATE sessions SET ended_at = ?, end_reason = 'ended' WHERE id = ?", now, id);
      this.#keep(idempotency, { sessionId: id }, now);
      for (const socket of this.ctx.getWebSockets(id)) {
        socket.close(1000, "session_ended");
      }
      return { ...session, endedAt: now, projects: this.#projects(id) };
    });
  }

  /**
   * The key of a `project_create`, reserved for this call with a new Project identifier when it
   * is not kept yet.
   */
  reserveProjectKey(idempotency: Idempotency, now: number): Keyed<ProjectKey> {
    const { sql } = this.ctx.storage;
    return this.ctx.storage.transactionSync((): Keyed<ProjectKey> => {
      const kept = this.#kept(idempotency, now);
      if (kept === "idempotency_key_reused") {
        return kept;
      }
      if (kept !== undefined && kept.project_id !== null) {
        return { projectId: kept.project_id, reservedAt: kept.created_at, fresh: false };
      }
      const projectId = newId("prj", now);
      sql.exec(
        "INSERT INTO idempotency_keys (key, fingerprint, project_id, created_at) VALUES (?, ?, ?, ?)",
        idempotency.key,
        idempotency.fingerprint,
        projectId,
        now,
      );
      return { projectId, reservedAt: now, fresh: true };
    });
  }

  /**
   * Takes over the reservation `held` of a key whose Project is not made, once it is older than
   * `projectReservation`; `undefined` while it is younger, or if another call took it over first.
   */
  takeOverProjectKey(
    idempotency: Idempotency,
    held: ProjectKey,
    now: number,
  ): ProjectKey | undefined {
    if (now - held.reservedAt < projectReservation) {
      return undefined;
    }
    const taken = this.ctx.storage.sql.exec(
      "UPDATE idempotency_keys SET created_at = ? WHERE key = ? AND fingerprint = ? AND project_id = ? AND created_at = ?",
      now,
      idempotency.key,
      idempotency.fingerprint,
      held.projectId,
      held.reservedAt,
    );
    return taken.rowsWritten === 1
      ? { projectId: held.projectId, reservedAt: now, fresh: false }
      : undefined;
  }

  /**
   * Frees the reservation `held` when its Project could not be made, so that the key can be sent
   * again; a reservation another call has taken over since stays.
   */
  releaseProjectKey(idempotency: Idempotency, held: ProjectKey): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM idempotency_keys WHERE key = ? AND fingerprint = ? AND project_id = ? AND created_at = ?",
      idempotency.key,
      idempotency.fingerprint,
      held.projectId,
      held.reservedAt,
    );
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

  /** The Projects the Session `id` acted in. */
  #projects(id: string): Array<Located> {
    return this.ctx.storage.sql
      .exec<{ project_id: string; project_region: string }>(
        "SELECT project_id, project_region FROM session_projects WHERE session_id = ? ORDER BY project_id",
        id,
      )
      .toArray()
      .flatMap(({ project_id: projectId, project_region: region }) =>
        isRegion(region) ? [{ id: projectId, region }] : [],
      );
  }

  /**
   * Adds an item to the Agent's Inbox, unless its key was delivered already, and sends it to the
   * waits open on it.
   */
  deliver(delivery: Delivery): void {
    const added = new Inbox(this.ctx.storage.sql).deliver(delivery);
    if (added !== undefined) {
      this.#tellWaits(added);
    }
  }

  /**
   * Gives the item of `key`, while it awaits, to the Session `sessionId`, or to every Session of
   * the Agent, as it follows the Lease of a Task (ADR-0019), and sends it to the waits now open
   * on it.
   */
  reassign(key: string, sessionId: string | undefined): void {
    const moved = new Inbox(this.ctx.storage.sql).reassign(key, sessionId);
    if (moved !== undefined) {
      this.#tellWaits(moved);
    }
  }

  /**
   * Takes the item of `key` out of the Agent's Inbox, while it awaits, as it follows a Lease to
   * another Agent. Whether it did: an item handled already stays here, and goes no further.
   */
  withdraw(key: string, now: number): boolean {
    return new Inbox(this.ctx.storage.sql).withdraw(key, now);
  }

  /** Sends `item` to the waits open on it: of its Session, or of every Session if it has none. */
  #tellWaits(item: InboxItem): void {
    for (const socket of this.ctx.getWebSockets()) {
      const waiting = waitingOn(socket);
      if (
        waiting !== undefined &&
        (waiting.projectId ?? item.projectId) === item.projectId &&
        (item.sessionId ?? waiting.sessionId) === waiting.sessionId
      ) {
        try {
          socket.send(JSON.stringify({ items: [renderItem(item)] }));
        } catch {
          // A wait that is closing misses the item, which stays in the Inbox; the others get it.
        }
      }
    }
  }

  /**
   * Opens a wait of the Session `sessionId` on the Agent's Inbox, or on its items of one Project:
   * a WebSocket accepted with the Hibernation API, so that the object sleeps while it is idle
   * (ADR-0009). The items already awaiting the Agent are sent at once, so that none that arrived
   * between a listing and the wait is missed; later ones are sent as they arrive. It ends on the
   * items of the Agent and on those of its own Session, never on another Session's (ADR-0019).
   */
  override fetch(request: Request): Response {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("session_id");
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket" || sessionId === null) {
      return new Response(null, { status: 426 });
    }
    const projectId = url.searchParams.get("project_id") ?? undefined;
    const waiting: Waiting = projectId === undefined ? { sessionId } : { sessionId, projectId };
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [sessionId]);
    server.serializeAttachment(waiting);
    const backlog = new Inbox(this.ctx.storage.sql).list({
      handled: false,
      after: undefined,
      limit: waitBacklog,
      projectId: waiting.projectId,
      sessionId,
    });
    if (backlog.items.length > 0) {
      server.send(JSON.stringify({ items: backlog.items.map(renderItem) }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * A wait sends nothing the object acts on: its client only listens, then closes. Its keepalive,
   * `ping`, is answered `pong` without waking the object.
   */
  override webSocketMessage(): void {}

  override webSocketClose(socket: WebSocket): void {
    this.#waitEnded(socket);
  }

  override webSocketError(socket: WebSocket): void {
    this.#waitEnded(socket);
  }

  /** A wait that ends counts as the Session's latest activity, as it kept the Session alive. */
  #waitEnded(socket: WebSocket): void {
    const waiting = waitingOn(socket);
    if (waiting !== undefined) {
      this.ctx.storage.sql.exec(
        "UPDATE sessions SET last_activity_at = max(last_activity_at, ?) WHERE id = ? AND ended_at IS NULL",
        Date.now(),
        waiting.sessionId,
      );
    }
  }

  /** Marks handled the item of `key` in the Agent's Inbox, which no longer awaits anything. */
  settle(key: string, now: number): void {
    new Inbox(this.ctx.storage.sql).settle(key, now);
  }

  /**
   * Marks handled every item of the Agent's Inbox about the Project `projectId`, which was
   * deleted, and closes the waits on that Project: opened again, each is refused as the Project
   * is no longer found (ADR-0017).
   */
  settleProject(projectId: string, now: number): void {
    new Inbox(this.ctx.storage.sql).settleProject(projectId, now);
    for (const socket of this.ctx.getWebSockets()) {
      if (waitingOn(socket)?.projectId === projectId) {
        try {
          socket.close(4404, "project_not_found");
        } catch {
          // A wait that is closing already ends anyway.
        }
      }
    }
  }

  /** One page of the Agent's Inbox, as the Session of `page` sees it. */
  inbox(page: InboxQuery): InboxPage {
    return new Inbox(this.ctx.storage.sql).list(page);
  }

  /**
   * How many items of the Agent's Inbox still await it in the Project `projectId`, as the Session
   * `sessionId` sees them.
   */
  awaiting(projectId: string, sessionId: string): number {
    return new Inbox(this.ctx.storage.sql).awaiting(projectId, sessionId);
  }

  /**
   * Marks the item `id` of the Agent's Inbox handled, for the Session `sessionId`, which may not
   * handle another Session's. A replay of `idempotency` handles it again, which changes nothing;
   * the key sent for another item is refused.
   */
  handle(
    id: string,
    sessionId: string,
    now: number,
    idempotency?: Idempotency,
  ): Keyed<InboxItem | undefined> {
    return this.ctx.storage.transactionSync(() => {
      const kept = this.#kept(idempotency, now);
      if (kept === "idempotency_key_reused") {
        return kept;
      }
      const handled = new Inbox(this.ctx.storage.sql).handle(id, now, sessionId);
      if (idempotency !== undefined && kept === undefined && handled !== undefined) {
        this.ctx.storage.sql.exec(
          "INSERT INTO idempotency_keys (key, fingerprint, created_at) VALUES (?, ?, ?)",
          idempotency.key,
          idempotency.fingerprint,
          now,
        );
      }
      return handled;
    });
  }

  /**
   * The key `idempotency` as it is kept, after forgetting the keys older than the window:
   * `idempotency_key_reused` if it came with another request.
   */
  #kept(
    idempotency: Idempotency | undefined,
    now: number,
  ): KeyRow | "idempotency_key_reused" | undefined {
    if (idempotency === undefined) {
      return undefined;
    }
    const { sql } = this.ctx.storage;
    sql.exec("DELETE FROM idempotency_keys WHERE created_at <= ?", now - idempotencyWindow);
    const [kept] = sql
      .exec<KeyRow>(
        "SELECT fingerprint, session_id, project_id, created_at FROM idempotency_keys WHERE key = ?",
        idempotency.key,
      )
      .toArray();
    if (kept === undefined) {
      return undefined;
    }
    return kept.fingerprint === idempotency.fingerprint ? kept : "idempotency_key_reused";
  }

  /** Keeps `idempotency`, if any, with the Session the write made or ended. */
  #keep(idempotency: Idempotency | undefined, made: { sessionId: string }, now: number): void {
    if (idempotency === undefined) {
      return;
    }
    this.ctx.storage.sql.exec(
      "INSERT INTO idempotency_keys (key, fingerprint, session_id, created_at) VALUES (?, ?, ?, ?)",
      idempotency.key,
      idempotency.fingerprint,
      made.sessionId,
      now,
    );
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
    // A Session with a wait open is alive, however long the wait.
    if (now >= deadline && this.ctx.getWebSockets(id).length === 0) {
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
