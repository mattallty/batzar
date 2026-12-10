import { isRegion } from "./regions.ts";
import { storesOf } from "./stores.ts";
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

/**
 * The storage of the Directory, which the Directory below checks every write for (ADR-0001). It has
 * two implementations until the switch to the server (ADR-0022): a D1 database
 * (src/accounts/d1-directory.ts), and a table of the server's PostgreSQL database. `within` is the
 * identifier a published name is unique within, or the empty string.
 */
export interface DirectoryStore {
  /** Records the Region of an identifier, unless it has one: then it keeps it. */
  record(id: string, region: Region): Promise<void>;
  regionOf(id: string): Promise<string | undefined>;
  regionsOf(ids: ReadonlyArray<string>): Promise<Array<{ id: string; region: string }>>;
  /** Publishes a name, unless one is published under it: `false` then. */
  publish(kind: PublishedKind, within: string, value: string, id: string): Promise<boolean>;
  /** Withdraws a name of `id`, and the record of `id` when nothing else names it, at once. */
  withdraw(kind: PublishedKind, within: string, value: string, id: string): Promise<void>;
  resolve(
    kind: PublishedKind,
    within: string,
    value: string,
  ): Promise<{ id: string; region: string } | undefined>;
  /**
   * Whether `handle` was the handle of an Agent whose Owner deleted their account, which nobody
   * takes again (#109, ADR-0027): `publish` refuses it. `undefined` on the Workers runtime, which
   * deletes no account.
   */
  readonly retired?: (handle: string) => Promise<boolean>;
}

export class Directory {
  readonly #store: DirectoryStore;

  constructor(env: Cloudflare.Env) {
    this.#store = storesOf(env).directory;
  }

  /** Records the Region of an identifier. A Region is fixed at creation, so a second call with another Region fails. */
  async record({ id, region }: Located): Promise<void> {
    if (!isOpaqueIdentifier(id)) {
      throw new RangeError("The Directory holds opaque identifiers only.");
    }
    await this.#store.record(id, region);
    const located = await this.locate(id);
    if (located?.region !== region) {
      throw new Error(`The identifier ${id} already belongs to another Region.`);
    }
  }

  /** Finds the Region of an identifier, or `undefined` when the Directory does not know it. */
  async locate(id: string): Promise<Located | undefined> {
    const region = await this.#store.regionOf(id);
    return region === undefined ? undefined : { id, region: asRegion(region) };
  }

  /** Finds the Region of each identifier the Directory knows among `ids`, in one query. */
  async locateAll(ids: ReadonlyArray<string>): Promise<Map<string, Region>> {
    const rows = await this.#store.regionsOf(ids);
    return new Map(rows.map((row) => [row.id, asRegion(row.region)]));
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
    return (
      (await this.#store.publish(name.kind, withinOf(name), name.value, id)) ||
      (await this.resolve(name))?.id === id
    );
  }

  /**
   * Withdraws a name published for `id`, and the record of `id` when nothing else names it: what
   * an operation that published them and then failed undoes.
   */
  async withdraw(name: PublishedName, id: string): Promise<void> {
    await this.#store.withdraw(name.kind, withinOf(name), name.value, id);
  }

  /**
   * Whether an Agent's handle is taken: published for an Agent, or retired with the account of a
   * deleted Owner (ADR-0027).
   */
  async handleTaken(handle: string): Promise<boolean> {
    return (
      (await this.resolve({ kind: "agent_handle", value: handle })) !== undefined ||
      ((await this.#store.retired?.(handle)) ?? false)
    );
  }

  /** Finds the identifier a published name points at, with its Region. */
  async resolve(name: PublishedName): Promise<Located | undefined> {
    const row = await this.#store.resolve(name.kind, withinOf(name), name.value);
    return row === undefined ? undefined : { id: row.id, region: asRegion(row.region) };
  }
}

function asRegion(value: string): Region {
  if (!isRegion(value)) {
    throw new Error("The Directory holds a Region it does not know.");
  }
  return value;
}
