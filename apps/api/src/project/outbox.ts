/**
 * The outbox of a Project object: what it still has to tell the Inbox of an Agent or Owner,
 * written in the same transaction as the change that calls for it, so that nothing is lost when a
 * delivery fails. The Project's alarm sends the rows, in order for each recipient, and deletes
 * each once its Inbox has it; a row that fails is tried again later. A row sent twice, after a
 * failure that came once the Inbox had it, changes nothing: an Inbox takes a key once.
 */

import { Directory } from "../directory.ts";
import type { ItemKind } from "../inbox/inbox.ts";
import { regional } from "../regions.ts";
import type { Located } from "../regions.ts";
import { logProjectEvent } from "../request-log.ts";

/**
 * Something to tell the Inbox of `recipient`: deliver an item, to one of its Sessions or to all;
 * settle one; settle every item of the Project; give an item for the holder of a Task to another
 * of the Agent's Sessions, or to all of them; or take one out of the Inbox, as it follows the
 * Lease to another Agent (ADR-0019).
 */
export type Notice =
  | {
      readonly recipient: string;
      readonly action: "deliver";
      readonly key: string;
      readonly kind: ItemKind;
      readonly threadId: string;
      readonly messageId: string | undefined;
      readonly sessionId?: string | undefined;
    }
  | { readonly recipient: string; readonly action: "settle"; readonly key: string }
  | { readonly recipient: string; readonly action: "settle_project" }
  | {
      readonly recipient: string;
      readonly action: "reassign";
      readonly key: string;
      readonly sessionId: string | undefined;
    }
  | { readonly recipient: string; readonly action: "withdraw"; readonly key: string };

/**
 * How many times a row is tried before it is given up: about a day of backing off, an hour and a
 * half of doubling waits, then 22 waits of an hour.
 */
const maxAttempts = 33;

/** How long to wait before trying a row again after `attempts` failures. */
function backoff(attempts: number): number {
  return Math.min(5000 * 2 ** attempts, 60 * 60 * 1000);
}

type OutboxRow = {
  id: number;
  recipient: string;
  action: Notice["action"];
  key: string;
  kind: ItemKind | null;
  thread_id: string | null;
  message_id: string | null;
  session_id: string | null;
  created_at: number;
  attempts: number;
};

/** The rows due now that come first for their recipient. */
const heads = `FROM outbox AS o WHERE NOT EXISTS
  (SELECT 1 FROM outbox AS p WHERE p.recipient = o.recipient AND p.id < o.id)`;

/**
 * Queues `notices`, to be sent from now, and records each recipient, whose Inbox a deletion of the
 * Project settles (ADR-0017). Call it inside the transaction of the change.
 */
export function send(sql: SqlStorage, notices: ReadonlyArray<Notice>, now: number): void {
  for (const notice of notices) {
    sql.exec("INSERT OR IGNORE INTO inbox_recipients (id) VALUES (?)", notice.recipient);
    const item = notice.action === "deliver" ? notice : undefined;
    sql.exec(
      `INSERT INTO outbox (recipient, action, key, kind, thread_id, message_id, session_id,
         created_at, next_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      notice.recipient,
      notice.action,
      notice.action === "settle_project" ? "" : notice.key,
      item?.kind ?? null,
      item?.threadId ?? null,
      item?.messageId ?? null,
      (notice.action === "deliver" || notice.action === "reassign"
        ? notice.sessionId
        : undefined) ?? null,
      now,
      now,
    );
  }
}

/**
 * Replaces what the outbox still holds with one row per recipient it ever addressed, which settles
 * every item of the Project in their Inbox: what a deletion queues (ADR-0017). A delivery not
 * sent yet is dropped rather than sent and settled at once. Call it inside the transaction of the
 * deletion.
 */
export function settleEverywhere(sql: SqlStorage, now: number): void {
  sql.exec("DELETE FROM outbox");
  const recipients = sql
    .exec<{ id: string }>("SELECT id FROM inbox_recipients ORDER BY id")
    .toArray();
  send(
    sql,
    recipients.map(({ id }) => ({ recipient: id, action: "settle_project" as const })),
    now,
  );
}

/** When the next row is due, if any is left. */
export function nextSend(sql: SqlStorage): number | undefined {
  const [row] = sql
    .exec<{ next: number | null }>(`SELECT min(o.next_at) AS next ${heads}`)
    .toArray();
  return row?.next ?? undefined;
}

/** Sends the rows due at `now` for the Project `project`, in order for each recipient. */
export async function flush(
  sql: SqlStorage,
  env: Cloudflare.Env,
  project: Located,
  now: number,
): Promise<void> {
  const directory = new Directory(env);
  const regions = new Map<string, Located | undefined>();
  for (let round = 0; round < 100; round++) {
    const due = sql
      .exec<OutboxRow>(
        `SELECT o.id, o.recipient, o.action, o.key, o.kind, o.thread_id, o.message_id, o.session_id,
           o.created_at, o.attempts ${heads} AND o.next_at <= ? ORDER BY o.id LIMIT 50`,
        now,
      )
      .toArray();
    if (due.length === 0) {
      return;
    }
    await Promise.all(
      due.map(async (row) => {
        try {
          if (!regions.has(row.recipient)) {
            regions.set(row.recipient, await directory.locate(row.recipient));
          }
          const located = regions.get(row.recipient);
          if (located !== undefined) {
            await tell(env, located, project, row, now);
          }
          // An identifier the Directory does not know has no Inbox to deliver to.
          sql.exec("DELETE FROM outbox WHERE id = ?", row.id);
        } catch {
          if (row.attempts + 1 >= maxAttempts) {
            logProjectEvent({
              event: "outbox_row_given_up",
              project_id: project.id,
              recipient: row.recipient,
              action: row.action,
              key: row.key,
            });
            sql.exec("DELETE FROM outbox WHERE id = ?", row.id);
          } else {
            sql.exec(
              "UPDATE outbox SET attempts = attempts + 1, next_at = ? WHERE id = ?",
              now + backoff(row.attempts),
              row.id,
            );
          }
        }
      }),
    );
  }
}

/** Tells the Inbox of `recipient` what `row` says. */
async function tell(
  env: Cloudflare.Env,
  recipient: Located,
  project: Located,
  row: OutboxRow,
  now: number,
): Promise<void> {
  const storage = regional(env, recipient);
  if (row.action === "reassign") {
    await storage.agents
      .getByName(recipient.id)
      .reassign(row.key, row.session_id ?? undefined, now);
    return;
  }
  if (row.action === "withdraw") {
    await storage.agents.getByName(recipient.id).withdraw(row.key, now);
    return;
  }
  const inbox = recipient.id.startsWith("own_")
    ? storage.owners.getByName(recipient.id)
    : storage.agents.getByName(recipient.id);
  if (row.action === "settle") {
    await inbox.settle(row.key, now);
    return;
  }
  if (row.action === "settle_project") {
    await inbox.settleProject(project.id, now);
    return;
  }
  if (row.kind === null || row.thread_id === null) {
    throw new Error(`The outbox row ${row.id} lacks what an item needs.`);
  }
  await inbox.deliver({
    key: row.key,
    kind: row.kind,
    projectId: project.id,
    projectRegion: project.region,
    threadId: row.thread_id,
    messageId: row.message_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    at: row.created_at,
  });
}
