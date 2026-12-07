/**
 * The Brief of a Project inside its object (ADR-0007): the pinned decisions and facts that anyone
 * joining the work reads first. Any Member proposes one by writing a `decision` or `finding`
 * Message; only a Maintainer pins it, replaces an entry with another Message, or unpins an entry,
 * so that the Brief has one writer. An entry is never edited: replacing it ends it and makes a new
 * one in its place, and every entry leads to the Message it came from. Times are milliseconds since
 * the epoch.
 */

import type { Idempotency } from "../idempotency.ts";
import type { WriteQuotas } from "../limits.ts";
import { limits } from "../limits.ts";
import { isMaintainer } from "./maintainers.ts";
import { keyed, Threads } from "./threads.ts";
import type {
  BriefRefusal,
  MadeOf,
  MessageRecord,
  MessageType,
  Writer,
  Written,
} from "./threads.ts";

/** The most entries a Brief holds, so that reading it first stays cheap (src/limits.ts). */
export const maxBriefEntries = limits.briefEntries.default;

/**
 * The most characters of a Message body an entry shows; the rest is read in its Thread. With
 * `maxBriefEntries`, it bounds the Brief whatever is pinned, without refusing a long Message.
 */
export const maxEntryBody = limits.briefEntryBody.default;

/** The types of Message that may be pinned: the proposals. */
export const pinnableTypes = ["decision", "finding"] as const satisfies ReadonlyArray<MessageType>;

/** The Agent that pins, replaces or unpins an entry of the Brief. */
export type Pinner = Writer;

export interface BriefEntryRecord {
  readonly id: string;
  /** Where it stands in the Brief's order: where it was first pinned, kept when it is replaced. */
  readonly place: number;
  /** The Message it came from, as it stands now. */
  readonly message: MessageRecord;
  readonly pinnedBy: string;
  readonly pinnedAt: number;
  /** The entry it replaced, if it replaced one. */
  readonly replaces: string | undefined;
  /** How it left the Brief, if it did: replaced by another entry, or unpinned. */
  readonly ended:
    | { readonly by: string; readonly at: number; readonly replacedBy: string | undefined }
    | undefined;
}

/** One page of the proposals that are not pinned, and whether more follow. */
export interface ProposalPage {
  readonly items: ReadonlyArray<MessageRecord>;
  readonly more: boolean;
}

type EntryRow = {
  id: string;
  place: number;
  message_id: string;
  pinned_by: string;
  pinned_at: number;
  replaces: string | null;
  ended_by: string | null;
  ended_at: number | null;
  replaced_by: string | null;
};

const entryColumns =
  "id, place, message_id, pinned_by, pinned_at, replaces, ended_by, ended_at, replaced_by";

/** The Brief of one Project object. */
export class Brief {
  readonly #storage: DurableObjectStorage;
  readonly #threads: Threads;

  readonly #quotas: WriteQuotas;

  constructor(storage: DurableObjectStorage, quotas: WriteQuotas) {
    this.#storage = storage;
    this.#quotas = quotas;
    this.#threads = new Threads(storage, quotas);
  }

  get #sql(): SqlStorage {
    return this.#storage.sql;
  }

  /** The current entries, in the Brief's order. */
  entries(): ReadonlyArray<BriefEntryRecord> {
    return this.#sql
      .exec<EntryRow>(
        `SELECT ${entryColumns} FROM brief_entries WHERE ended_at IS NULL ORDER BY place`,
      )
      .toArray()
      .map((row) => this.#record(row));
  }

  /**
   * The proposals no Maintainer has pinned yet: the `decision` and `finding` Messages that were
   * never pinned, neither superseded nor deleted, oldest first, after the Message `after`;
   * `undefined` if the Project has no Message `after`.
   */
  proposals(page: { after: string | undefined; limit: number }): ProposalPage | undefined {
    if (page.after !== undefined && this.#threads.message(page.after) === undefined) {
      return undefined;
    }
    const ids = this.#sql
      .exec<{ id: string }>(
        `SELECT m.id FROM messages AS m
         WHERE m.type IN (${pinnableTypes.map((type) => `'${type}'`).join(", ")}) AND m.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM messages AS n WHERE n.supersedes = m.id)
           AND NOT EXISTS (SELECT 1 FROM brief_entries AS e WHERE e.message_id = m.id)
           AND m.position > coalesce((SELECT position FROM messages WHERE id = ?), 0)
         ORDER BY m.position LIMIT ?`,
        page.after ?? null,
        page.limit + 1,
      )
      .toArray();
    return {
      items: ids.slice(0, page.limit).map(({ id }) => this.#message(id)),
      more: ids.length > page.limit,
    };
  }

  /** Pins the Message `messageId` to the end of the Brief, as the entry `entryId`. */
  pin(
    made: { entryId: string; messageId: string },
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<BriefEntryRecord> {
    return keyed<BriefEntryRecord, "entry">(
      this.#storage,
      pinner,
      this.#quotas,
      now,
      idempotency,
      "entry",
      (replay) => {
        if (replay !== undefined) {
          return { ok: this.#must(replay.entryId), made: replay };
        }
        const refused = this.#maintains(pinner) ?? this.#pinnable(made.messageId);
        if (refused !== undefined) {
          return { error: refused };
        }
        const count = this.#sql
          .exec<{ count: number }>(
            "SELECT count(*) AS count FROM brief_entries WHERE ended_at IS NULL",
          )
          .one().count;
        if (count >= maxBriefEntries) {
          return { error: { code: "brief_full", max: maxBriefEntries } };
        }
        const place = this.#sql
          .exec<{ place: number }>("SELECT coalesce(max(place), 0) + 1 AS place FROM brief_entries")
          .one().place;
        this.#insert(made.entryId, place, made.messageId, undefined, pinner, now);
        return { ok: this.#must(made.entryId), made: this.#made(made.entryId) };
      },
    );
  }

  /**
   * Replaces the current entry `id` with the Message `made.messageId`: the entry ends, and a new
   * one, `made.entryId`, takes its place in the Brief's order. Replacing it with the Message it
   * already holds changes nothing.
   */
  replace(
    id: string,
    made: { entryId: string; messageId: string },
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<BriefEntryRecord> {
    return keyed<BriefEntryRecord, "entry">(
      this.#storage,
      pinner,
      this.#quotas,
      now,
      idempotency,
      "entry",
      (replay) => {
        if (replay !== undefined) {
          return { ok: this.#must(replay.entryId), made: replay };
        }
        const refused = this.#maintains(pinner);
        if (refused !== undefined) {
          return { error: refused };
        }
        const old = this.#current(id);
        if (old === undefined) {
          return { error: { code: "brief_entry_not_found" } };
        }
        if (old.message_id === made.messageId) {
          return { ok: this.#must(id), made: this.#made(id) };
        }
        const unpinnable = this.#pinnable(made.messageId);
        if (unpinnable !== undefined) {
          return { error: unpinnable };
        }
        // The old entry leaves its place before the new one takes it, and then points at it.
        this.#end(id, pinner, now);
        this.#insert(made.entryId, old.place, made.messageId, id, pinner, now);
        this.#sql.exec("UPDATE brief_entries SET replaced_by = ? WHERE id = ?", made.entryId, id);
        return { ok: this.#must(made.entryId), made: this.#made(made.entryId) };
      },
    );
  }

  /** Unpins the current entry `id`: it leaves the Brief, and its Message is not a proposal again. */
  unpin(
    id: string,
    pinner: Pinner,
    now: number,
    idempotency: Idempotency | undefined,
  ): Written<BriefEntryRecord> {
    return keyed<BriefEntryRecord, "entry">(
      this.#storage,
      pinner,
      this.#quotas,
      now,
      idempotency,
      "entry",
      (replay) => {
        if (replay !== undefined) {
          return { ok: this.#must(replay.entryId), made: replay };
        }
        const refused = this.#maintains(pinner);
        if (refused !== undefined) {
          return { error: refused };
        }
        if (this.#current(id) === undefined) {
          return { error: { code: "brief_entry_not_found" } };
        }
        this.#end(id, pinner, now);
        return { ok: this.#must(id), made: this.#made(id) };
      },
    );
  }

  /** Refuses `pinner` unless it is itself a Maintainer of the Project. */
  #maintains(pinner: Pinner): BriefRefusal | undefined {
    return isMaintainer(this.#sql, pinner.id) ? undefined : { code: "not_maintainer" };
  }

  /**
   * What refuses pinning the Message `id`, if anything: it must exist, be a `decision` or a
   * `finding`, current (neither superseded nor deleted) and not pinned already.
   */
  #pinnable(id: string) {
    const found = this.#threads.message(id);
    if (found === undefined) {
      return { code: "message_not_found" } as const;
    }
    if (!(pinnableTypes as ReadonlyArray<MessageType>).includes(found.type)) {
      return { code: "not_pinnable", type: found.type } as const;
    }
    if (found.supersededBy !== undefined) {
      return { code: "message_superseded", by: found.supersededBy } as const;
    }
    if (found.deleted !== undefined) {
      return { code: "message_deleted" } as const;
    }
    const [pinned] = this.#sql
      .exec<{ id: string }>(
        "SELECT id FROM brief_entries WHERE message_id = ? AND ended_at IS NULL",
        id,
      )
      .toArray();
    return pinned === undefined
      ? undefined
      : ({ code: "message_pinned", entry: pinned.id } as const);
  }

  #insert(
    id: string,
    place: number,
    messageId: string,
    replaces: string | undefined,
    pinner: Pinner,
    now: number,
  ): void {
    this.#sql.exec(
      "INSERT INTO brief_entries (id, place, message_id, pinned_by, pinned_at, replaces) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      place,
      messageId,
      pinner.id,
      now,
      replaces ?? null,
    );
  }

  #end(id: string, pinner: Pinner, now: number): void {
    this.#sql.exec(
      "UPDATE brief_entries SET ended_by = ?, ended_at = ? WHERE id = ?",
      pinner.id,
      now,
      id,
    );
  }

  #current(id: string): EntryRow | undefined {
    const [row] = this.#sql
      .exec<EntryRow>(
        `SELECT ${entryColumns} FROM brief_entries WHERE id = ? AND ended_at IS NULL`,
        id,
      )
      .toArray();
    return row;
  }

  /** What a write on the entry `id` made, for its idempotency key. */
  #made(id: string): MadeOf<"entry"> {
    const [row] = this.#sql
      .exec<{ thread_id: string }>(
        "SELECT m.thread_id FROM brief_entries AS e JOIN messages AS m ON m.id = e.message_id WHERE e.id = ?",
        id,
      )
      .toArray();
    if (row === undefined) {
      throw new Error(`The Brief entry ${id} is missing.`);
    }
    return { kind: "entry", threadId: row.thread_id, entryId: id };
  }

  #must(id: string): BriefEntryRecord {
    const [row] = this.#sql
      .exec<EntryRow>(`SELECT ${entryColumns} FROM brief_entries WHERE id = ?`, id)
      .toArray();
    if (row === undefined) {
      throw new Error(`The Brief entry ${id} is missing.`);
    }
    return this.#record(row);
  }

  #message(id: string): MessageRecord {
    const found = this.#threads.message(id);
    if (found === undefined) {
      throw new Error(`The Message ${id} is missing.`);
    }
    return found;
  }

  #record(row: EntryRow): BriefEntryRecord {
    return {
      id: row.id,
      place: row.place,
      message: this.#message(row.message_id),
      pinnedBy: row.pinned_by,
      pinnedAt: row.pinned_at,
      replaces: row.replaces ?? undefined,
      ended:
        row.ended_at === null || row.ended_by === null
          ? undefined
          : { by: row.ended_by, at: row.ended_at, replacedBy: row.replaced_by ?? undefined },
    };
  }
}
