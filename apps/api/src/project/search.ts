/**
 * Search inside a Project (ADR-0002): full text over the titles of its Threads and the bodies of
 * its Messages, which never spans Projects. The server runs it on PostgreSQL
 * (src/server/search.ts); this module holds what a search is and the query a reader's words make.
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
