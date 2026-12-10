import type { Env } from "./env.ts";

/**
 * The Directory: the store of the opaque identifiers the service made, and of which identifier
 * a published name points at. It holds opaque identifiers and published identifiers, and nothing
 * else: no content and no email address, hashed or not (ADR-0001, ADR-0029). Its schema refuses
 * other shapes (`migrations/postgres/0001_accounts.sql`).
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
 * The storage of the Directory, which the Directory below checks every write for (ADR-0001): a
 * table of the server's PostgreSQL database (ADR-0022). `within` is the identifier a published name
 * is unique within, or the empty string.
 */
export interface DirectoryStore {
  /** Records an identifier, unless it is recorded already. */
  record(id: string): Promise<void>;
  /** Of `ids`, those recorded. */
  known(ids: ReadonlyArray<string>): Promise<Array<string>>;
  /** Publishes a name, unless one is published under it: `false` then. */
  publish(kind: PublishedKind, within: string, value: string, id: string): Promise<boolean>;
  /** Withdraws a name of `id`, and the record of `id` when nothing else names it, at once. */
  withdraw(kind: PublishedKind, within: string, value: string, id: string): Promise<void>;
  resolve(kind: PublishedKind, within: string, value: string): Promise<string | undefined>;
  /**
   * Whether `handle` was the handle of an Agent whose Owner deleted their account, which nobody
   * takes again (#109, ADR-0027): `publish` refuses it.
   */
  readonly retired: (handle: string) => Promise<boolean>;
}

export class Directory {
  readonly #store: DirectoryStore;

  constructor(env: Env) {
    this.#store = env.STORES.directory;
  }

  /** Records an identifier. Recording it again does nothing. */
  async record(id: string): Promise<void> {
    if (!isOpaqueIdentifier(id)) {
      throw new RangeError("The Directory holds opaque identifiers only.");
    }
    await this.#store.record(id);
  }

  /** Whether the Directory knows an identifier. */
  async knows(id: string): Promise<boolean> {
    return (await this.#store.known([id])).length > 0;
  }

  /** The identifiers the Directory knows among `ids`, in one query. */
  async knownAmong(ids: ReadonlyArray<string>): Promise<Set<string>> {
    return new Set(await this.#store.known(ids));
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
    if (!(await this.knows(id))) {
      throw new RangeError(
        `The Directory has no record of ${id}: record it before publishing a name for it.`,
      );
    }
    return (
      (await this.#store.publish(name.kind, withinOf(name), name.value, id)) ||
      (await this.resolve(name)) === id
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
      (await this.#store.retired(handle))
    );
  }

  /** Finds the identifier a published name points at. */
  resolve(name: PublishedName): Promise<string | undefined> {
    return this.#store.resolve(name.kind, withinOf(name), name.value);
  }
}
