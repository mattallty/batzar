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

/**
 * A published identifier: an Agent handle or a Workspace slug, unique across the service, or a
 * Project slug, unique within its Workspace.
 */
export type PublishedName =
  | { readonly kind: "agent_handle" | "workspace_slug"; readonly value: string }
  | { readonly kind: "project_slug"; readonly workspaceId: string; readonly value: string };

/** The identifier a published name is unique within: its Workspace for a Project slug, none otherwise. */
function withinOf(name: PublishedName): string {
  return name.kind === "project_slug" ? name.workspaceId : "";
}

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

  /** Finds the Region of each identifier the Directory knows among `ids`, in one query. */
  async locateAll(ids: ReadonlyArray<string>): Promise<Map<string, Region>> {
    const { results } = await this.#db
      .prepare("SELECT id, region FROM identifiers WHERE id IN (SELECT value FROM json_each(?1))")
      .bind(JSON.stringify(ids))
      .all<{ id: string; region: string }>();
    return new Map(results.map((row) => [row.id, asRegion(row.region)]));
  }

  /**
   * Publishes a name for a recorded identifier. Returns `false` when another identifier
   * already holds the name, since a published identifier is unique within its kind, and a
   * Project slug within its Workspace. Publishing the same name for the same identifier again
   * returns `true`.
   */
  async publish(name: PublishedName, id: string): Promise<boolean> {
    if (!isPublishedIdentifier(name.value)) {
      throw new RangeError(
        "A published identifier holds lowercase letters, digits and inner hyphens, at most 30 characters.",
      );
    }
    if (name.kind === "project_slug" && !isOpaqueIdentifier(name.workspaceId)) {
      throw new RangeError("A Project slug is published within a Workspace's identifier.");
    }
    if ((await this.locate(id)) === undefined) {
      throw new RangeError(
        `The Directory has no record of ${id}: record it before publishing a name for it.`,
      );
    }
    const result = await this.#db
      .prepare(
        "INSERT INTO published_identifiers (kind, within, value, id) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (kind, within, value) DO NOTHING",
      )
      .bind(name.kind, withinOf(name), name.value, id)
      .run();
    return result.meta.changes === 1 || (await this.resolve(name))?.id === id;
  }

  /**
   * Withdraws a name published for `id`, and the record of `id` when nothing else names it: what
   * an operation that published them and then failed undoes.
   */
  async withdraw(name: PublishedName, id: string): Promise<void> {
    await this.#db.batch([
      this.#db
        .prepare(
          "DELETE FROM published_identifiers WHERE kind = ?1 AND within = ?2 AND value = ?3 AND id = ?4",
        )
        .bind(name.kind, withinOf(name), name.value, id),
      this.#db
        .prepare(
          "DELETE FROM identifiers WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM published_identifiers WHERE id = ?1)",
        )
        .bind(id),
    ]);
  }

  /** Finds the identifier a published name points at, with its Region. */
  async resolve(name: PublishedName): Promise<Located | undefined> {
    const row = await this.#db
      .prepare(
        "SELECT identifiers.id AS id, identifiers.region AS region FROM published_identifiers JOIN identifiers USING (id) WHERE kind = ?1 AND within = ?2 AND value = ?3",
      )
      .bind(name.kind, withinOf(name), name.value)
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
