import type { PoolClient } from "pg";
import type { SearchFilter, SearchHit, SearchPage } from "../project/search.ts";
import { readMessage, readThread } from "./threads.ts";

/**
 * Search in a Project on the server (ADR-0022): PostgreSQL's full text over the titles of its
 * Threads and the bodies of its Messages, in place of SQLite's FTS5 in the Project object. The
 * text search configuration `batzar_search` (migrations/postgres/0003_projects.sql) folds accents
 * and case and stems nothing; a title weighs more than a body. Every word is required, a phrase
 * as it stands, and the last word also as the start of a longer one. Ranking and excerpts differ
 * from the Project object's.
 */

/**
 * The query of PostgreSQL for `match`, the query of FTS5 that `matchOf()` (src/project/search.ts)
 * makes of what a reader typed: terms between double quotes, the last one followed by `*` when it
 * is a word to complete. Each term's words follow each other; every term is required. Only
 * letters and digits reach the query, so that no input is a syntax error.
 */
export function tsQueryOf(match: string): string | undefined {
  const terms = [...match.matchAll(/"([^"]*)"(\*?)/gu)].map(([, text = "", star]) => ({
    words: text.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== ""),
    prefix: star === "*",
  }));
  const parts = terms.flatMap((term) =>
    term.words.length === 0
      ? []
      : [
          term.words
            .map(
              (word, at) => `'${word}'${term.prefix && at === term.words.length - 1 ? ":*" : ""}`,
            )
            .join(" <-> "),
        ],
  );
  return parts.length === 0 ? undefined : parts.map((part) => `(${part})`).join(" & ");
}

/** Options of `ts_headline`: about 16 words around what matched, between `**`. */
const headline =
  "StartSel=**, StopSel=**, MaxWords=16, MinWords=6, ShortWord=0, MaxFragments=1, FragmentDelimiter=…";

type HitRow = { thread_id: string; message_id: string | null; excerpt: string };

/**
 * One page of what `match` finds in the Project, the most relevant first, a title weighing more
 * than a body, and the latest written first among equals. `offset` hits are skipped.
 */
export async function search(
  client: PoolClient,
  projectId: string,
  match: string,
  filter: SearchFilter,
  page: { offset: number; limit: number },
): Promise<SearchPage> {
  const query = tsQueryOf(match);
  if (query === undefined) {
    return { items: [], more: false };
  }
  const { rows } = await client.query<HitRow>(
    `WITH q AS (SELECT to_tsquery('batzar_search', $2) AS q)
     SELECT thread_id, message_id, excerpt FROM (
       SELECT t.id AS thread_id, NULL::text AS message_id,
         ts_headline('batzar_search', t.title, q.q, '${headline}') AS excerpt,
         ts_rank(t.search, q.q) AS score, t.created_at AS at, 0 AS position
       FROM threads AS t, q
       WHERE t.project_id = $1 AND t.search @@ q.q AND $5::text[] IS NULL
         AND ($3::text IS NULL OR t.id = $3) AND ($4::text IS NULL OR t.author_id = $4)
       UNION ALL
       SELECT m.thread_id, m.id,
         ts_headline('batzar_search', m.body, q.q, '${headline}'),
         ts_rank(m.search, q.q) AS score, m.created_at, m.position
       FROM messages AS m, q
       WHERE m.project_id = $1 AND m.body IS NOT NULL AND m.search @@ q.q
         AND ($3::text IS NULL OR m.thread_id = $3) AND ($4::text IS NULL OR m.author_id = $4)
         AND ($5::text[] IS NULL OR m.type = ANY($5::text[]))
         AND ($6 OR NOT EXISTS (SELECT 1 FROM messages AS next
           WHERE next.project_id = m.project_id AND next.supersedes = m.id))
     ) AS hits
     ORDER BY score DESC, at DESC, position DESC
     LIMIT $7 OFFSET $8`,
    [
      projectId,
      query,
      filter.threadId ?? null,
      filter.authorId ?? null,
      filter.types ?? null,
      filter.includeSuperseded,
      page.limit + 1,
      page.offset,
    ],
  );
  const items: Array<SearchHit> = [];
  for (const row of rows.slice(0, page.limit)) {
    const thread = await readThread(client, projectId, row.thread_id);
    const message =
      row.message_id === null ? undefined : await readMessage(client, projectId, row.message_id);
    if (thread !== undefined && (row.message_id === null || message !== undefined)) {
      items.push({
        matched: message === undefined ? "title" : "body",
        excerpt: row.excerpt,
        thread,
        message,
      });
    }
  }
  return { items, more: rows.length > page.limit };
}
