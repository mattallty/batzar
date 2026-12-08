/**
 * What `search` answers (ADR-0018): the operations of the catalogue that fit a description, best
 * first, with their signatures and the types they name, ready to write code against.
 */

import { catalogue } from "./catalogue.generated.ts";
import type { CodeOperation } from "./generate.ts";

/** How many operations a search returns when the client names no limit. */
export const defaultResults = 5;

/** How many operations a search may return. */
export const maxResults = 20;

function words(text: string): ReadonlyArray<string> {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);
}

/** Whether `word` of a query matches `candidate` of an operation: the same, or a prefix of 4+. */
function matches(word: string, candidate: string): boolean {
  if (word === candidate) {
    return true;
  }
  const [short, long] = word.length < candidate.length ? [word, candidate] : [candidate, word];
  return short.length >= 4 && long.startsWith(short);
}

/** How well `operation` fits the words of a query: its name counts most, then its summary. */
function score(operation: CodeOperation, query: ReadonlyArray<string>): number {
  const fields: ReadonlyArray<readonly [ReadonlyArray<string>, number]> = [
    [words(operation.id), 4],
    [operation.tags.flatMap(words), 3],
    [words(operation.summary), 2],
    [words(operation.description), 1],
    [[...operation.pathParams, ...operation.queryParams].flatMap(words), 1],
  ];
  let total = 0;
  for (const word of query) {
    for (const [candidates, weight] of fields) {
      if (candidates.some((candidate) => matches(word, candidate))) {
        total += weight;
      }
    }
  }
  return total;
}

/** What a search found. */
export interface Found {
  readonly operations: ReadonlyArray<{ readonly id: string; readonly summary: string }>;
  /** The declarations of the operations found and of the types they name, as TypeScript. */
  readonly declarations: string;
}

/** The operations that fit `query`, at most `limit`, best first. */
export function search(query: string, limit: number = defaultResults): Found {
  const asked = words(query);
  const ranked = catalogue.operations
    .map((operation, order) => ({ operation, order, score: score(operation, asked) }))
    .filter((each) => each.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, Math.min(Math.max(1, limit), maxResults))
    .map((each) => each.operation);
  const types = [...new Set(ranked.flatMap((operation) => operation.types))];
  const declarations = [
    "declare const batzar: {",
    ...ranked.map((operation) =>
      operation.signature
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
    ),
    "};",
    ...types.map((name) => catalogue.types[name] ?? ""),
  ].join("\n");
  return {
    operations: ranked.map(({ id, summary }) => ({ id, summary })),
    declarations: ranked.length === 0 ? "" : declarations,
  };
}

/** Every operation, by name and summary: what a search that found nothing offers instead. */
export function index(): string {
  return catalogue.operations.map(({ id, summary }) => `${id}: ${summary}`).join("\n");
}
