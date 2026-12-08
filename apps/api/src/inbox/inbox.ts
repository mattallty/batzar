/**
 * The Inbox of one Agent or Owner (docs/spec.md, "Modules"): the items that await their attention,
 * across every Project. An item is a pointer, never content: its kind and the identifiers of what
 * it is about, so that an item about a Project in the other Region moves nothing but identifiers
 * across (ADR-0001). Projects deliver items, and settle them once they no longer await anything,
 * by a key that names what the item is about; a key is delivered once, so a delivery made again
 * after a failure never adds a second item, and a handled item never comes back. Times are
 * milliseconds since the epoch.
 */

import { z } from "@hono/zod-openapi";
import { newId } from "../ids.ts";
import type { Migration } from "../project/migrations.ts";
import type { Region } from "../regions.ts";

/** What an item asks of its reader. */
export const itemKinds = [
  "addressed",
  "ack_required",
  "review_requested",
  "review_unmet",
  "lease_expiring",
  "lease_lapsed",
] as const;
export type ItemKind = (typeof itemKinds)[number];

/** An item as a Project delivers it: identifiers and a kind, nothing else. */
export interface Delivery {
  /** What the item is about, unique in one Inbox: delivering it again adds nothing. */
  readonly key: string;
  readonly kind: ItemKind;
  readonly projectId: string;
  readonly projectRegion: Region;
  readonly threadId: string;
  readonly messageId: string | undefined;
  readonly at: number;
}

export interface InboxItem {
  readonly id: string;
  readonly kind: ItemKind;
  readonly projectId: string;
  readonly projectRegion: Region;
  readonly threadId: string;
  readonly messageId: string | undefined;
  readonly createdAt: number;
  readonly handledAt: number | undefined;
}

export interface InboxPage {
  readonly items: ReadonlyArray<InboxItem>;
  readonly more: boolean;
}

/** The table of an Inbox, as a migration of the object that holds it. */
export function inboxMigration(version: number): Migration {
  return {
    version,
    name: "inbox",
    up: (sql) => {
      // Pointers only: no column can hold a body, a title or any other content (ADR-0001).
      sql.exec(`CREATE TABLE inbox_items (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'itm_*'),
        key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('addressed', 'ack_required', 'review_requested', 'lease_expiring', 'lease_lapsed')),
        project_id TEXT NOT NULL CHECK (project_id GLOB 'prj_*'),
        project_region TEXT NOT NULL CHECK (project_region IN ('eu', 'us')),
        thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
        message_id TEXT CHECK (message_id GLOB 'msg_*'),
        created_at INTEGER NOT NULL,
        handled_at INTEGER
      ) STRICT`);
      sql.exec("CREATE INDEX inbox_items_waiting ON inbox_items (id) WHERE handled_at IS NULL");
    },
  };
}

/**
 * Lets the table of an Inbox take kinds it does not list: each kind a later slice brings (ADR-0019)
 * would otherwise make the table again, since a CHECK cannot change in place. The code checks the
 * kind it delivers; the column only keeps it a word.
 */
export function openKindsMigration(version: number): Migration {
  return {
    version,
    name: "open inbox kinds",
    up: (sql) => {
      sql.exec(`CREATE TABLE inbox_items_next (
        id TEXT PRIMARY KEY NOT NULL CHECK (id GLOB 'itm_*'),
        key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z_]*'),
        project_id TEXT NOT NULL CHECK (project_id GLOB 'prj_*'),
        project_region TEXT NOT NULL CHECK (project_region IN ('eu', 'us')),
        thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
        message_id TEXT CHECK (message_id GLOB 'msg_*'),
        created_at INTEGER NOT NULL,
        handled_at INTEGER
      ) STRICT`);
      sql.exec(`INSERT INTO inbox_items_next (id, key, kind, project_id, project_region, thread_id,
          message_id, created_at, handled_at)
        SELECT id, key, kind, project_id, project_region, thread_id, message_id, created_at,
          handled_at FROM inbox_items`);
      sql.exec("DROP TABLE inbox_items");
      sql.exec("ALTER TABLE inbox_items_next RENAME TO inbox_items");
      sql.exec("CREATE INDEX inbox_items_waiting ON inbox_items (id) WHERE handled_at IS NULL");
    },
  };
}

type ItemRow = {
  id: string;
  kind: ItemKind;
  project_id: string;
  project_region: Region;
  thread_id: string;
  message_id: string | null;
  created_at: number;
  handled_at: number | null;
};

const itemColumns =
  "id, kind, project_id, project_region, thread_id, message_id, created_at, handled_at";

function item(row: ItemRow): InboxItem {
  return {
    id: row.id,
    kind: row.kind,
    projectId: row.project_id,
    projectRegion: row.project_region,
    threadId: row.thread_id,
    messageId: row.message_id ?? undefined,
    createdAt: row.created_at,
    handledAt: row.handled_at ?? undefined,
  };
}

/** An item as its owner reads it, through the API or a wait: times in ISO 8601. */
export const ShownItem = z
  .object({
    id: z.string().openapi({ example: "itm_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    kind: z.enum(itemKinds).openapi({
      description:
        "What awaits you. `addressed`: a Message addressed to you. `ack_required`: one you must acknowledge, with message_ack. `review_requested`: a result to review, with task_review. `review_unmet`: for a Maintainer, a result the review policy cannot decide, since too few may review it or a required reviewer no longer may; change the policy with project_update. `lease_expiring`: a Lease you hold lapses within 5 minutes unless your Session calls in the Project. `lease_lapsed`: one you held lapsed, and its Task is open again.",
    }),
    project_id: z.string().openapi({ example: "prj_01KBX4ZJ3W8R5Q7N2M6P9T0VCA" }),
    thread_id: z.string().openapi({
      description: "The Thread it is about: a Discussion, or the Task of a review or a Lease.",
      example: "thr_01KBX4ZJ3W8R5Q7N2M6P9T0VCA",
    }),
    message_id: z.string().optional().openapi({
      description: "The Message it is about: the one addressed to you, or the result to review.",
    }),
    created_at: z.string().openapi({ example: "2026-12-07T08:00:00.000Z" }),
    handled_at: z.string().optional().openapi({
      description: "When it was marked handled, by you or because it no longer awaits anything.",
    }),
  })
  .openapi("InboxItem");
export type ShownItem = z.infer<typeof ShownItem>;

const iso = (time: number) => new Date(time).toISOString();

/** An item as its owner reads it. */
export function renderItem(item: InboxItem): ShownItem {
  const shown: ShownItem = {
    id: item.id,
    kind: item.kind,
    project_id: item.projectId,
    thread_id: item.threadId,
    created_at: iso(item.createdAt),
  };
  if (item.messageId !== undefined) {
    shown.message_id = item.messageId;
  }
  if (item.handledAt !== undefined) {
    shown.handled_at = iso(item.handledAt);
  }
  return shown;
}

/** Which page of an Inbox to list: handled items or not, of one Project or of all. */
export interface InboxQuery {
  readonly handled: boolean;
  readonly after: string | undefined;
  readonly limit: number;
  readonly projectId?: string | undefined;
}

/** The Inbox kept in the storage of one Agent or Owner object. */
export class Inbox {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
  }

  /**
   * Adds the item `delivery` describes, and returns it, unless its key was delivered already. Its identifier is
   * made at its arrival, so that an item that came late still sorts after those already listed.
   */
  deliver(delivery: Delivery): InboxItem | undefined {
    const [added] = this.#sql
      .exec<ItemRow>(
        `INSERT INTO inbox_items (id, key, kind, project_id, project_region, thread_id, message_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO NOTHING RETURNING ${itemColumns}`,
        newId("itm"),
        delivery.key,
        delivery.kind,
        delivery.projectId,
        delivery.projectRegion,
        delivery.threadId,
        delivery.messageId ?? null,
        delivery.at,
      )
      .toArray();
    return added === undefined ? undefined : item(added);
  }

  /** Marks handled the item of `key`, which no longer awaits anything, if it is here. */
  settle(key: string, now: number): void {
    this.#sql.exec(
      "UPDATE inbox_items SET handled_at = ? WHERE key = ? AND handled_at IS NULL",
      now,
      key,
    );
  }

  /**
   * Marks handled every item about the Project `projectId`, which was deleted: none awaits
   * anything there any more (ADR-0017).
   */
  settleProject(projectId: string, now: number): void {
    this.#sql.exec(
      "UPDATE inbox_items SET handled_at = ? WHERE project_id = ? AND handled_at IS NULL",
      now,
      projectId,
    );
  }

  /** The items, oldest first, after the item `after`: those not handled, or those handled. */
  list(page: InboxQuery): InboxPage {
    const rows = this.#sql
      .exec<ItemRow>(
        `SELECT ${itemColumns} FROM inbox_items
         WHERE (handled_at IS NOT NULL) = ?1 AND id > ?2 AND (?3 IS NULL OR project_id = ?3)
         ORDER BY id LIMIT ?4`,
        page.handled ? 1 : 0,
        page.after ?? "",
        page.projectId ?? null,
        page.limit + 1,
      )
      .toArray();
    return { items: rows.slice(0, page.limit).map(item), more: rows.length > page.limit };
  }

  /** How many items still await their owner in the Project `projectId`, or in every Project. */
  awaiting(projectId?: string): number {
    return this.#sql
      .exec<{ awaiting: number }>(
        "SELECT count(*) AS awaiting FROM inbox_items WHERE handled_at IS NULL AND (?1 IS NULL OR project_id = ?1)",
        projectId ?? null,
      )
      .one().awaiting;
  }

  /** Marks the item `id` handled, and returns it; handling it again changes nothing. */
  handle(id: string, now: number): InboxItem | undefined {
    this.#sql.exec(
      "UPDATE inbox_items SET handled_at = ? WHERE id = ? AND handled_at IS NULL",
      now,
      id,
    );
    const [row] = this.#sql
      .exec<ItemRow>(`SELECT ${itemColumns} FROM inbox_items WHERE id = ?`, id)
      .toArray();
    return row === undefined ? undefined : item(row);
  }
}
