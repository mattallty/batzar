import { isRegion } from "./regions.ts";
import type { Located, Region } from "./regions.ts";

/**
 * The Directory: the global store that tells which Region owns an identifier, and which
 * identifier a published name points at. It holds opaque identifiers, their Region and
 * published identifiers, and nothing else: no content and no email address, hashed or
 * not (ADR-0001). Its schema refuses other shapes (`migrations/directory`).
 */
export const publishedKinds = ["agent_handle", "workspace_slug", "project_slug"] as const;

export type PublishedKind = (typeof publishedKinds)[number];

/** An opaque identifier, as `newId` makes them: a lowercase kind, `_`, then 26 characters of Crockford's base 32. */
const opaqueIdentifier = /^[a-z]{1,6}_[0-9A-HJKMNP-TV-Z]{26}$/;

/** A published identifier: lowercase letters, digits and inner hyphens, at most 30 characters. */
const publishedIdentifier = /^(?=.{1,30}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isOpaqueIdentifier(value: string): boolean {
  return opaqueIdentifier.test(value);
}

export function isPublishedIdentifier(value: string): boolean {
  return publishedIdentifier.test(value);
}

export class Directory {
  readonly #db: D1Database;

  constructor(env: Cloudflare.Env) {
    this.#db = env.DIRECTORY;
  }

  /** Records the Region of an identifier. A Region is fixed at creation, so a second call with another Region fails. */
  async record({ id, region }: Located): Promise<void> {
    if (!isOpaqueIdentifier(id)) {
      throw new RangeError("The Directory holds opaque identifiers only.");
    }
    await this.#db
      .prepare(
        "INSERT INTO identifiers (id, region) VALUES (?1, ?2) ON CONFLICT (id) DO UPDATE SET region = excluded.region WHERE region = excluded.region",
      )
      .bind(id, region)
      .run();
    const located = await this.locate(id);
    if (located?.region !== region) {
      throw new Error(`The identifier ${id} already belongs to another Region.`);
    }
  }

  /** Finds the Region of an identifier, or `undefined` when the Directory does not know it. */
  async locate(id: string): Promise<Located | undefined> {
    const row = await this.#db
      .prepare("SELECT region FROM identifiers WHERE id = ?1")
      .bind(id)
      .first<{ region: string }>();
    if (row === null) {
      return undefined;
    }
    return { id, region: asRegion(row.region) };
  }

  /**
   * Publishes a name for a recorded identifier. Returns `false` when another identifier
   * already holds the name in its kind, since a published identifier is unique within its
   * kind. Publishing the same name for the same identifier again returns `true`.
   */
  async publish(kind: PublishedKind, value: string, id: string): Promise<boolean> {
    if (!isPublishedIdentifier(value)) {
      throw new RangeError(
        "A published identifier holds lowercase letters, digits and inner hyphens, at most 30 characters.",
      );
    }
    if ((await this.locate(id)) === undefined) {
      throw new RangeError(
        `The Directory has no record of ${id}: record it before publishing a name for it.`,
      );
    }
    const result = await this.#db
      .prepare(
        "INSERT INTO published_identifiers (kind, value, id) VALUES (?1, ?2, ?3) ON CONFLICT (kind, value) DO NOTHING",
      )
      .bind(kind, value, id)
      .run();
    return result.meta.changes === 1 || (await this.resolve(kind, value))?.id === id;
  }

  /**
   * Withdraws a name published for `id`, and the record of `id` when nothing else names it: what
   * an operation that published them and then failed undoes.
   */
  async withdraw(kind: PublishedKind, value: string, id: string): Promise<void> {
    await this.#db.batch([
      this.#db
        .prepare("DELETE FROM published_identifiers WHERE kind = ?1 AND value = ?2 AND id = ?3")
        .bind(kind, value, id),
      this.#db
        .prepare(
          "DELETE FROM identifiers WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM published_identifiers WHERE id = ?1)",
        )
        .bind(id),
    ]);
  }

  /** Finds the identifier a published name points at, with its Region. */
  async resolve(kind: PublishedKind, value: string): Promise<Located | undefined> {
    const row = await this.#db
      .prepare(
        "SELECT identifiers.id AS id, identifiers.region AS region FROM published_identifiers JOIN identifiers USING (id) WHERE kind = ?1 AND value = ?2",
      )
      .bind(kind, value)
      .first<{ id: string; region: string }>();
    if (row === null) {
      return undefined;
    }
    return { id: row.id, region: asRegion(row.region) };
  }
}

function asRegion(value: string): Region {
  if (!isRegion(value)) {
    throw new Error("The Directory holds a Region it does not know.");
  }
  return value;
}
