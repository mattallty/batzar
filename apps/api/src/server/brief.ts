import type { PoolClient } from "pg";
import type { Idempotency } from "../idempotency.ts";
import { maxBriefEntries, pinnableTypes } from "../project/brief.ts";
import type { BriefEntryRecord, Pinner, ProposalPage } from "../project/brief.ts";
import type {
  BriefRefusal,
  MadeOf,
  MessageRecord,
  MessageType,
  Written,
  WriteRefusal,
} from "../project/threads.ts";
import { keyed, mustMessage, readMessage, readMessages } from "./threads.ts";
import type { ProjectTransaction } from "./threads.ts";

/**
 * The Brief of a Project on the server (ADR-0022), with the rules of `Brief` in the Project object
 * (src/project/brief.ts): any Member proposes a `decision` or `finding`; only a Maintainer pins,
 * replaces or unpins an entry. Every function runs in a transaction of the Project store
 * (./projects.ts), under the lock of the Project's row for a write.
 */

type EntryRow = {
  id: string;
  place: number;
  message_id: string;
  pinned_by: string;
  pinned_at: Date;
  replaces: string | null;
  ended_by: string | null;
  ended_at: Date | null;
  replaced_by: string | null;
};

const entryColumns =
  "id, place, message_id, pinned_by, pinned_at, replaces, ended_by, ended_at, replaced_by";

async function record(
  client: PoolClient,
  projectId: string,
  row: EntryRow,
): Promise<BriefEntryRecord> {
  return {
    id: row.id,
    place: row.place,
    message: await mustMessage(client, projectId, row.message_id),
    pinnedBy: row.pinned_by,
    pinnedAt: row.pinned_at.getTime(),
    replaces: row.replaces ?? undefined,
    ended:
      row.ended_at === null || row.ended_by === null
        ? undefined
        : {
            by: row.ended_by,
            at: row.ended_at.getTime(),
            replacedBy: row.replaced_by ?? undefined,
          },
  };
}

/** The current entries of the Brief, in its order. */
export async function briefEntries(
  client: PoolClient,
  projectId: string,
): Promise<Array<BriefEntryRecord>> {
  const { rows } = await client.query<EntryRow>(
    `SELECT ${entryColumns} FROM brief_entries
     WHERE project_id = $1 AND ended_at IS NULL ORDER BY place`,
    [projectId],
  );
  const entries: Array<BriefEntryRecord> = [];
  for (const row of rows) {
    entries.push(await record(client, projectId, row));
  }
  return entries;
}

/**
 * Every entry the Brief held, in its order: by place, each place from its first entry to the one
 * that holds it now, the entries replaced or unpinned with how they ended (ADR-0026).
 */
export async function briefHistory(
  client: PoolClient,
  projectId: string,
): Promise<Array<BriefEntryRecord>> {
  const { rows } = await client.query<EntryRow>(
    `SELECT ${entryColumns} FROM brief_entries
     WHERE project_id = $1 ORDER BY place, pinned_at, id COLLATE "C"`,
    [projectId],
  );
  const entries: Array<BriefEntryRecord> = [];
  for (const row of rows) {
    entries.push(await record(client, projectId, row));
  }
  return entries;
}

/**
 * A proposal that waits to be judged, as a condition on the Message `m` of the Project, with the
 * pinnable types as `$2`: standing, never pinned, and not dismissed (ADR-0023).
 */
const waiting = `m.type = ANY($2::text[]) AND m.deleted_at IS NULL AND m.dismissed_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM messages AS n WHERE n.project_id = m.project_id AND n.supersedes = m.id)
  AND NOT EXISTS (SELECT 1 FROM brief_entries AS e
    WHERE e.project_id = m.project_id AND e.message_id = m.id)`;

/**
 * The proposals no Maintainer has pinned yet, oldest first, after the Message `after`;
 * `undefined` if the Project has no Message `after`.
 */
export async function proposals(
  client: PoolClient,
  projectId: string,
  page: { after: string | undefined; limit: number },
): Promise<ProposalPage | undefined> {
  if (
    page.after !== undefined &&
    (await readMessage(client, projectId, page.after)) === undefined
  ) {
    return undefined;
  }
  const { rows } = await client.query<{ id: string }>(
    `SELECT m.id FROM messages AS m
     WHERE m.project_id = $1 AND ${waiting}
       AND m.position > coalesce((SELECT position FROM messages WHERE project_id = $1 AND id = $3), 0)
     ORDER BY m.position LIMIT $4`,
    [projectId, pinnableTypes, page.after ?? null, page.limit + 1],
  );
  return {
    items: await readMessages(
      client,
      projectId,
      rows.slice(0, page.limit).map(({ id }) => id),
    ),
    more: rows.length > page.limit,
  };
}

/** How many proposals wait to be judged: neither pinned nor dismissed (ADR-0023). */
export async function proposalsWaiting(client: PoolClient, projectId: string): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM messages AS m WHERE m.project_id = $1 AND ${waiting}`,
    [projectId, pinnableTypes],
  );
  return rows[0]?.count ?? 0;
}

/**
 * Dismisses the proposal `id` without pinning it (ADR-0023): it is judged, and not proposed
 * again. Only a Maintainer may; dismissing it again changes nothing.
 */
export async function dismiss(
  transaction: ProjectTransaction,
  id: string,
  dismisser: Pinner,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<MessageRecord>> {
  const { client, project } = transaction;
  return keyed<MessageRecord, "message">(
    transaction,
    dismisser,
    now,
    idempotency,
    "message",
    async (replay) => {
      if (replay !== undefined) {
        return { ok: await mustMessage(client, project.id, replay.messageId), made: replay };
      }
      const refused = maintains(transaction, dismisser);
      if (refused !== undefined) {
        return { error: refused };
      }
      const found = await readMessage(client, project.id, id);
      if (found === undefined) {
        return { error: { code: "message_not_found" } };
      }
      const { rows } = await client.query<{ dismissed: boolean; waiting: boolean }>(
        `SELECT m.dismissed_at IS NOT NULL AS dismissed, ${waiting} AS waiting
         FROM messages AS m WHERE m.project_id = $1 AND m.id = $3`,
        [project.id, pinnableTypes, id],
      );
      const [state] = rows;
      if (state?.dismissed !== true) {
        if (state?.waiting !== true) {
          return { error: { code: "not_proposal" } };
        }
        await client.query(
          `UPDATE messages SET dismissed_by = $3, dismissed_at = $4
           WHERE project_id = $1 AND id = $2`,
          [project.id, id, dismisser.id, new Date(now)],
        );
      }
      return {
        ok: await mustMessage(client, project.id, id),
        made: { kind: "message", threadId: found.threadId, messageId: id },
      };
    },
  );
}

/** Refuses `pinner` unless it is itself a Maintainer of the Project. */
function maintains({ project }: ProjectTransaction, pinner: Pinner): BriefRefusal | undefined {
  return project.maintainers.includes(pinner.id) ? undefined : { code: "not_maintainer" };
}

/** What refuses pinning the Message `id`, if anything. */
async function pinnable(
  { client, project }: ProjectTransaction,
  id: string,
): Promise<WriteRefusal | undefined> {
  const found = await readMessage(client, project.id, id);
  if (found === undefined) {
    return { code: "message_not_found" };
  }
  if (!(pinnableTypes as ReadonlyArray<MessageType>).includes(found.type)) {
    return { code: "not_pinnable", type: found.type };
  }
  if (found.supersededBy !== undefined) {
    return { code: "message_superseded", by: found.supersededBy };
  }
  if (found.deleted !== undefined) {
    return { code: "message_deleted" };
  }
  const { rows } = await client.query<{ id: string }>(
    "SELECT id FROM brief_entries WHERE project_id = $1 AND message_id = $2 AND ended_at IS NULL",
    [project.id, id],
  );
  const [pinned] = rows;
  return pinned === undefined ? undefined : { code: "message_pinned", entry: pinned.id };
}

async function insert(
  { client, project }: ProjectTransaction,
  entry: { id: string; place: number; messageId: string; replaces: string | undefined },
  pinner: Pinner,
  now: number,
): Promise<void> {
  await client.query(
    `INSERT INTO brief_entries (project_id, id, place, message_id, pinned_by, pinned_at, replaces)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      project.id,
      entry.id,
      entry.place,
      entry.messageId,
      pinner.id,
      new Date(now),
      entry.replaces ?? null,
    ],
  );
}

async function end(
  { client, project }: ProjectTransaction,
  id: string,
  pinner: Pinner,
  now: number,
): Promise<void> {
  await client.query(
    "UPDATE brief_entries SET ended_by = $3, ended_at = $4 WHERE project_id = $1 AND id = $2",
    [project.id, id, pinner.id, new Date(now)],
  );
}

async function current(
  { client, project }: ProjectTransaction,
  id: string,
): Promise<EntryRow | undefined> {
  const { rows } = await client.query<EntryRow>(
    `SELECT ${entryColumns} FROM brief_entries
     WHERE project_id = $1 AND id = $2 AND ended_at IS NULL`,
    [project.id, id],
  );
  return rows[0];
}

/** What a write on the entry `id` made, for its idempotency key. */
async function made({ client, project }: ProjectTransaction, id: string): Promise<MadeOf<"entry">> {
  const { rows } = await client.query<{ thread_id: string }>(
    `SELECT m.thread_id FROM brief_entries AS e
     JOIN messages AS m ON m.project_id = e.project_id AND m.id = e.message_id
     WHERE e.project_id = $1 AND e.id = $2`,
    [project.id, id],
  );
  const [row] = rows;
  if (row === undefined) {
    throw new Error(`The Brief entry ${id} is missing.`);
  }
  return { kind: "entry", threadId: row.thread_id, entryId: id };
}

async function must(
  { client, project }: ProjectTransaction,
  id: string,
): Promise<BriefEntryRecord> {
  const { rows } = await client.query<EntryRow>(
    `SELECT ${entryColumns} FROM brief_entries WHERE project_id = $1 AND id = $2`,
    [project.id, id],
  );
  const [row] = rows;
  if (row === undefined) {
    throw new Error(`The Brief entry ${id} is missing.`);
  }
  return record(client, project.id, row);
}

/** Pins the Message `messageId` to the end of the Brief, as the entry `entryId`. */
export function pin(
  transaction: ProjectTransaction,
  entry: { entryId: string; messageId: string },
  pinner: Pinner,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<BriefEntryRecord>> {
  const { client, project } = transaction;
  return keyed<BriefEntryRecord, "entry">(
    transaction,
    pinner,
    now,
    idempotency,
    "entry",
    async (replay) => {
      if (replay !== undefined) {
        return { ok: await must(transaction, replay.entryId), made: replay };
      }
      const refused =
        maintains(transaction, pinner) ?? (await pinnable(transaction, entry.messageId));
      if (refused !== undefined) {
        return { error: refused };
      }
      const { rows } = await client.query<{ count: number; place: number }>(
        `SELECT count(*) FILTER (WHERE ended_at IS NULL)::integer AS count,
         coalesce(max(place), 0) + 1 AS place
       FROM brief_entries WHERE project_id = $1`,
        [project.id],
      );
      const count = rows[0]?.count ?? 0;
      if (count >= maxBriefEntries) {
        return { error: { code: "brief_full", max: maxBriefEntries } };
      }
      await insert(
        transaction,
        {
          id: entry.entryId,
          place: rows[0]?.place ?? 1,
          messageId: entry.messageId,
          replaces: undefined,
        },
        pinner,
        now,
      );
      return {
        ok: await must(transaction, entry.entryId),
        made: await made(transaction, entry.entryId),
      };
    },
  );
}

/** Replaces the current entry `id` with the Message `entry.messageId`, in its place. */
export function replace(
  transaction: ProjectTransaction,
  id: string,
  entry: { entryId: string; messageId: string },
  pinner: Pinner,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<BriefEntryRecord>> {
  const { client, project } = transaction;
  return keyed<BriefEntryRecord, "entry">(
    transaction,
    pinner,
    now,
    idempotency,
    "entry",
    async (replay) => {
      if (replay !== undefined) {
        return { ok: await must(transaction, replay.entryId), made: replay };
      }
      const refused = maintains(transaction, pinner);
      if (refused !== undefined) {
        return { error: refused };
      }
      const old = await current(transaction, id);
      if (old === undefined) {
        return { error: { code: "brief_entry_not_found" } };
      }
      if (old.message_id === entry.messageId) {
        return { ok: await must(transaction, id), made: await made(transaction, id) };
      }
      const unpinnable = await pinnable(transaction, entry.messageId);
      if (unpinnable !== undefined) {
        return { error: unpinnable };
      }
      // The old entry leaves its place before the new one takes it, and then points at it.
      await end(transaction, id, pinner, now);
      await insert(
        transaction,
        { id: entry.entryId, place: old.place, messageId: entry.messageId, replaces: id },
        pinner,
        now,
      );
      await client.query(
        "UPDATE brief_entries SET replaced_by = $3 WHERE project_id = $1 AND id = $2",
        [project.id, id, entry.entryId],
      );
      return {
        ok: await must(transaction, entry.entryId),
        made: await made(transaction, entry.entryId),
      };
    },
  );
}

/** Unpins the current entry `id`: it leaves the Brief, and its Message is not a proposal again. */
export function unpin(
  transaction: ProjectTransaction,
  id: string,
  pinner: Pinner,
  now: number,
  idempotency: Idempotency | undefined,
): Promise<Written<BriefEntryRecord>> {
  return keyed<BriefEntryRecord, "entry">(
    transaction,
    pinner,
    now,
    idempotency,
    "entry",
    async (replay) => {
      if (replay !== undefined) {
        return { ok: await must(transaction, replay.entryId), made: replay };
      }
      const refused = maintains(transaction, pinner);
      if (refused !== undefined) {
        return { error: refused };
      }
      if ((await current(transaction, id)) === undefined) {
        return { error: { code: "brief_entry_not_found" } };
      }
      await end(transaction, id, pinner, now);
      return { ok: await must(transaction, id), made: await made(transaction, id) };
    },
  );
}
