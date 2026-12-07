/**
 * Search inside a Project object (ADR-0002): a full-text index of the titles of its Threads and
 * the bodies of its Messages, kept in the object so that it stays in the Project's Region and
 * never spans Projects. Every write that makes a Thread or a Message indexes it in the same
 * transaction, and the deletion of a Message takes its content out of the index with it.
 */

import type { MessageRecord, MessageType, ThreadRecord } from "./threads.ts";

/** What a search may be narrowed to. */
export interface SearchFilter {
  readonly threadId?: string | undefined;
  /** The Author of the Message, or of the Thread for a title. */
  readonly authorId?: string | undefined;
  /** Only Messages of these types; titles are then left out. */
  readonly types?: ReadonlyArray<MessageType> | undefined;
  /** Whether Messages corrected by another are found too. */
  readonly includeSuperseded: boolean;
}

/** One thing a search found: the title of a Thread, or a Message in it. */
export interface SearchHit {
  readonly matched: "title" | "body";
  /** The words around what matched, the matched ones between `**`. */
  readonly excerpt: string;
  readonly thread: ThreadRecord;
  /** The Message whose body matched; `undefined` when the title did. */
  readonly message: MessageRecord | undefined;
}

export interface SearchPage {
  readonly items: ReadonlyArray<SearchHit>;
  readonly more: boolean;
}

/** How much more a word of a title weighs than a word of a body. */
const titleWeight = 4;

/** Indexes the title of a new Thread. Call it inside the transaction that makes the Thread. */
export function indexTitle(sql: SqlStorage, threadId: string, title: string): void {
  const { id } = sql
    .exec<{ id: number }>(
      "INSERT INTO search_entries (thread_id, message_id) VALUES (?, NULL) RETURNING id",
      threadId,
    )
    .one();
  sql.exec("INSERT INTO search (rowid, title) VALUES (?, ?)", id, title);
}

/** Indexes the body of a new Message. Call it inside the transaction that writes the Message. */
export function indexBody(
  sql: SqlStorage,
  threadId: string,
  messageId: string,
  body: string,
): void {
  const { id } = sql
    .exec<{ id: number }>(
      "INSERT INTO search_entries (thread_id, message_id) VALUES (?, ?) RETURNING id",
      threadId,
      messageId,
    )
    .one();
  sql.exec("INSERT INTO search (rowid, body) VALUES (?, ?)", id, body);
}

/**
 * Takes the body of a Message out of the index, when its content is deleted. The index deletes
 * securely, so that no trace of the words stays in its pages.
 */
export function unindex(sql: SqlStorage, messageId: string): void {
  const [entry] = sql
    .exec<{ id: number }>("SELECT id FROM search_entries WHERE message_id = ?", messageId)
    .toArray();
  if (entry === undefined) {
    return;
  }
  sql.exec("DELETE FROM search WHERE rowid = ?", entry.id);
  sql.exec("DELETE FROM search_entries WHERE id = ?", entry.id);
}

/**
 * The full-text query for what a reader typed: every word must be found, a "phrase between double
 * quotes" as it stands, and the last word also as the start of a longer one. No operator of the
 * index is exposed, so that no input is a syntax error. `undefined` when nothing in it can be
 * searched, as it holds no letter or digit.
 */
export function matchOf(typed: string): string | undefined {
  const terms: Array<{ text: string; phrase: boolean }> = [];
  typed.split('"').forEach((segment, at) => {
    // Odd segments lie between double quotes; an unclosed quote runs to the end.
    if (at % 2 === 1) {
      terms.push({ text: segment, phrase: true });
    } else {
      for (const word of segment.split(/\s+/u)) {
        terms.push({ text: word, phrase: false });
      }
    }
  });
  const searchable = terms.filter((term) => /[\p{L}\p{N}]/u.test(term.text));
  const last = searchable.at(-1);
  if (last === undefined) {
    return undefined;
  }
  return searchable
    .map((term) => `"${term.text.trim()}"${term === last && !term.phrase ? "*" : ""}`)
    .join(" ");
}

type HitRow = { thread_id: string; message_id: string | null; excerpt: string };

/**
 * One page of what `match` finds in the Project, the most relevant first, a title weighing more
 * than a body, and the latest indexed first among equals. `offset` hits are skipped.
 */
export function search(
  sql: SqlStorage,
  match: string,
  filter: SearchFilter,
  page: { offset: number; limit: number },
  read: {
    thread: (id: string) => ThreadRecord | undefined;
    message: (id: string) => MessageRecord | undefined;
  },
): SearchPage {
  const types = filter.types === undefined ? null : JSON.stringify(filter.types);
  const rows = sql
    .exec<HitRow>(
      `SELECT e.thread_id, e.message_id,
         snippet(search, -1, '**', '**', '…', 16) AS excerpt
       FROM search
       JOIN search_entries AS e ON e.id = search.rowid
       JOIN threads AS t ON t.id = e.thread_id
       LEFT JOIN messages AS m ON m.id = e.message_id
       WHERE search MATCH ?
         AND (? IS NULL OR e.thread_id = ?)
         AND (? IS NULL OR coalesce(m.author_id, t.author_id) = ?)
         AND (? IS NULL OR m.type IN (SELECT value FROM json_each(?)))
         AND (? = 1 OR m.id IS NULL
              OR NOT EXISTS (SELECT 1 FROM messages AS next WHERE next.supersedes = m.id))
       ORDER BY bm25(search, ?, 1.0), search.rowid DESC
       LIMIT ? OFFSET ?`,
      match,
      filter.threadId ?? null,
      filter.threadId ?? null,
      filter.authorId ?? null,
      filter.authorId ?? null,
      types,
      types,
      filter.includeSuperseded ? 1 : 0,
      titleWeight,
      page.limit + 1,
      page.offset,
    )
    .toArray();
  const items = rows.slice(0, page.limit).flatMap((row): Array<SearchHit> => {
    const thread = read.thread(row.thread_id);
    const message = row.message_id === null ? undefined : read.message(row.message_id);
    if (thread === undefined || (row.message_id !== null && message === undefined)) {
      return [];
    }
    return [
      {
        matched: message === undefined ? "title" : "body",
        excerpt: row.excerpt,
        thread,
        message,
      },
    ];
  });
  return { items, more: rows.length > page.limit };
}
