import pg from "pg";
import type { Pool, PoolClient } from "pg";
import { renderItem } from "../inbox/inbox.ts";
import { LocalSocket, offer } from "../local-socket.ts";
import { logServerEvent } from "../request-log.ts";
import { itemOf, itemColumns, visible } from "./inboxes.ts";
import type { ItemRow } from "./inboxes.ts";

/**
 * The waits of one process of the server (ADR-0022): each a WebSocket that the process accepted,
 * held in its memory, and woken through PostgreSQL's `NOTIFY`. A transaction that puts an item in
 * an Inbox notifies the channel `batzar_waits` on commit (migrations/postgres/0009_wait_notify.sql),
 * and so do the end of a Session, the deletion of a Project and an Owner's departure from its
 * Workspace, which close waits; every process listens there on a connection of its own, and wakes
 * the waits it holds that the notification concerns. A notification sent while that connection
 * is down is lost: once it is back, the process checks every wait it holds.
 */

/** The channel the waits listen on. */
export const waitsChannel = "batzar_waits";

/**
 * What a notification on the channel says: an item awaits `recipient`, the Session `session`
 * ended, the Project `project` was deleted, or, given `recipients`, those Agents lost access to it
 * (#95). Identifiers only (ADR-0001).
 */
export type WaitNotice =
  | { readonly recipient: string }
  | { readonly session: string }
  | { readonly project: string; readonly recipients?: ReadonlyArray<string> };

/** Notifies the waits of every process of `notice`, on the commit of the transaction of `client`. */
export async function notifyWaits(client: PoolClient, notice: WaitNotice): Promise<void> {
  await client.query("SELECT pg_notify($1, $2)", [waitsChannel, JSON.stringify(notice)]);
}

/** How many items a wait sends at most at once, as the Agent object does. */
const waitBacklog = 20;

/**
 * How often a wait records its Session's activity: well within the 30 minutes of silence after
 * which a Session expires, so that a Session with a wait open stays alive, as on Workers.
 */
export const waitKeepAliveMs = 10 * 60 * 1000;

/** How long a process waits before it connects again to listen, doubled up to `max`. */
export const reconnectDelayMs = { first: 1000, max: 30_000 };

/** The name the listening connection gives PostgreSQL, so that an operator can find it. */
export const listeningApplication = "batzar_waits";

/** One wait this process holds. */
interface Wait {
  readonly recipient: string;
  readonly sessionId: string;
  readonly projectId: string | undefined;
  readonly socket: LocalSocket;
  /** The items sent already, by identifier: none is sent twice. */
  readonly sent: Set<string>;
  /** When the wait last recorded its Session's activity. */
  touchedAt: number;
  /** The check under way, after which the next one runs: one at a time per wait. */
  checking: Promise<void>;
}

/** The waits of one process, and its connection that listens for what wakes them. */
export class Waits {
  readonly #pool: Pool;
  readonly #databaseUrl: string;
  readonly #held = new Set<Wait>();
  #listener: pg.Client | undefined;
  #reconnect: NodeJS.Timeout | undefined;
  readonly #firstDelay: number;
  #delay: number;
  #stopped = false;

  /** `listenAgainAfterMs`: the first delay before listening again once the connection drops. */
  constructor(pool: Pool, databaseUrl: string, listenAgainAfterMs = reconnectDelayMs.first) {
    this.#pool = pool;
    this.#databaseUrl = databaseUrl;
    this.#firstDelay = listenAgainAfterMs;
    this.#delay = listenAgainAfterMs;
  }

  /** Starts listening. A database that does not answer is tried again later, as on a drop. */
  async start(): Promise<void> {
    await this.#listen();
  }

  /**
   * Opens a wait of the Session of `reader` on its Inbox, or on its items of `projectId`, and
   * answers with the end of a local socket that the upgrade claims (src/local-socket.ts). The
   * items already awaiting are sent at once, so that none that arrived between a listing and the
   * wait is missed.
   */
  async open(
    reader: { readonly agent: string; readonly sessionId: string },
    projectId: string | undefined,
  ): Promise<Response> {
    const [held, given] = LocalSocket.pair();
    const wait: Wait = {
      recipient: reader.agent,
      sessionId: reader.sessionId,
      projectId,
      socket: held,
      sent: new Set(),
      touchedAt: Date.now(),
      checking: Promise.resolve(),
    };
    held.addEventListener("message", ({ data }) => {
      // The keepalive of a wait, answered as the Workers runtime answers it.
      if (data === "ping" && !held.closed) {
        held.send("pong");
      }
    });
    held.addEventListener("close", () => {
      this.#ended(wait);
    });
    held.accept();
    this.#held.add(wait);
    this.#check(wait, "oldest");
    await wait.checking;
    if (this.#stopped) {
      // Opened as the process stops: its client opens it again on another process.
      held.close(1012, "server_restarting");
    }
    return offer(given);
  }

  /**
   * Records the activity of the Sessions whose waits last did so `waitKeepAliveMs` ago or more,
   * as the server runs its jobs: a Session with a wait open does not expire. It records it
   * whatever the silence before, since the wait kept the Session alive all along.
   */
  async keepAlive(now: number): Promise<void> {
    const due = [...this.#held].filter((wait) => now - wait.touchedAt >= waitKeepAliveMs);
    if (due.length === 0) {
      return;
    }
    await this.#pool.query(
      `UPDATE sessions SET last_activity_at = $2
       WHERE id = ANY($1) AND ended_at IS NULL AND last_activity_at < $2`,
      [[...new Set(due.map((wait) => wait.sessionId))], new Date(now)],
    );
    for (const wait of due) {
      wait.touchedAt = now;
    }
  }

  /** Closes every wait, which its client opens again on another process, and stops listening. */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#reconnect);
    for (const wait of this.#held) {
      wait.socket.close(1012, "server_restarting");
    }
    await Promise.all([...this.#held].map((wait) => wait.checking));
    await this.#listener?.end().catch(() => undefined);
  }

  /** Connects to listen on the channel, then checks every wait held, which missed what passed. */
  async #listen(): Promise<void> {
    const listener = new pg.Client({
      connectionString: this.#databaseUrl,
      application_name: listeningApplication,
      // A connection that dies without a word, behind a NAT or a firewall, is noticed all the same.
      keepAlive: true,
      keepAliveInitialDelayMillis: 30_000,
    });
    listener.on("notification", (message) => {
      if (message.payload !== undefined) {
        this.#notified(message.payload);
      }
    });
    // A connection that fails emits `error`, then `end`: `end` connects again.
    listener.on("error", () => undefined);
    listener.on("end", () => {
      if (this.#listener === listener) {
        this.#listener = undefined;
        this.#lost();
      }
    });
    try {
      await listener.connect();
      await listener.query(`LISTEN ${waitsChannel}`);
    } catch {
      await listener.end().catch(() => undefined);
      this.#lost();
      return;
    }
    if (this.#stopped) {
      await listener.end();
      return;
    }
    this.#listener = listener;
    this.#delay = this.#firstDelay;
    for (const wait of this.#held) {
      this.#check(wait);
    }
  }

  /** The listening connection dropped, or could not open: it opens again after a delay. */
  #lost(): void {
    if (this.#stopped || this.#reconnect !== undefined) {
      return;
    }
    logServerEvent({ event: "waits_listening_lost", pid: process.pid });
    const delay = this.#delay;
    this.#delay = Math.min(this.#delay * 2, reconnectDelayMs.max);
    this.#reconnect = setTimeout(() => {
      this.#reconnect = undefined;
      void this.#listen();
    }, delay);
    this.#reconnect.unref();
  }

  /** Wakes or closes the waits that the notification `payload` concerns. */
  #notified(payload: string): void {
    let notice: unknown;
    try {
      notice = JSON.parse(payload);
    } catch {
      return;
    }
    if (typeof notice !== "object" || notice === null) {
      return;
    }
    for (const wait of this.#held) {
      if ("recipient" in notice && notice.recipient === wait.recipient) {
        this.#check(wait);
      } else if ("session" in notice && notice.session === wait.sessionId) {
        wait.socket.close(1000, "session_ended");
      } else if (
        "project" in notice &&
        notice.project === wait.projectId &&
        (!("recipients" in notice) ||
          (Array.isArray(notice.recipients) && notice.recipients.includes(wait.recipient)))
      ) {
        // Opened again, the wait is refused, as the Project is no longer found for its Agent: it
        // was deleted (ADR-0017), or the Agent's Owner left its Workspace (#95).
        wait.socket.close(4404, "project_not_found");
      }
    }
  }

  /**
   * Sends `wait` the items that await it and that it has not sent, after the check under way: the
   * `oldest` as it opens, as the Agent object does, and the `latest` as items arrive.
   */
  #check(wait: Wait, which: "oldest" | "latest" = "latest"): void {
    wait.checking = wait.checking.then(async () => {
      if (wait.socket.closed) {
        return;
      }
      try {
        const items = await this.#awaiting(wait, which);
        const fresh = items.filter((item) => !wait.sent.has(item.id));
        if (fresh.length === 0 || wait.socket.closed) {
          return;
        }
        for (const item of fresh) {
          wait.sent.add(item.id);
        }
        wait.socket.send(JSON.stringify({ items: fresh.map((item) => renderItem(item)) }));
      } catch {
        // A check that fails leaves the items in the Inbox: the next notification, or the next
        // reconnection, checks again, and the client reads the Inbox when its wait ends.
      }
    });
  }

  /** The `oldest` or the `latest` items that await `wait`, `waitBacklog` at most, oldest first. */
  async #awaiting(wait: Wait, which: "oldest" | "latest") {
    const { rows } = await this.#pool.query<ItemRow>(
      `SELECT ${itemColumns} FROM (
         SELECT ${itemColumns} FROM inbox_items
         WHERE ${visible} AND handled_at IS NULL AND ($3::text IS NULL OR project_id = $3)
         ORDER BY id COLLATE "C" ${which === "oldest" ? "ASC" : "DESC"} LIMIT $4
       ) awaiting ORDER BY id COLLATE "C"`,
      [wait.recipient, wait.sessionId, wait.projectId ?? null, waitBacklog],
    );
    return rows.map(itemOf);
  }

  /** A wait that ends counts as its Session's latest activity, as it kept the Session alive. */
  #ended(wait: Wait): void {
    if (!this.#held.delete(wait)) {
      return;
    }
    const now = Date.now();
    void this.#pool
      .query(
        `UPDATE sessions SET last_activity_at = GREATEST(last_activity_at, $2)
         WHERE id = $1 AND ended_at IS NULL`,
        [wait.sessionId, new Date(now)],
      )
      .catch(() => undefined);
  }
}
