import type { Idempotency } from "../idempotency.ts";
import type { Keyed } from "../sessions/store.ts";
import type { InboxItem, InboxPage, InboxQuery } from "./inbox.ts";

/**
 * Whose Inbox a call reads: an Agent's, as one of its Sessions sees it, or an Owner's. An Agent is
 * named by its identity (`sessionIdentity()` in src/sessions/sessions.ts): the Agent once claimed,
 * or else its registration, which no Project knows and whose Inbox stays empty.
 */
export type Reader =
  | { readonly agent: string; readonly sessionId: string }
  | { readonly owner: string };

/** One page of an Inbox to read, for `InboxStore.list`. */
export type InboxRead = Omit<InboxQuery, "sessionId">;

/**
 * The Inboxes of one Region (ADR-0022): those of the Agents and the Owners whose Home Region it
 * is. Projects write their items, in the transaction of the change that makes them
 * (src/server/inbox-items.ts); this store reads them, marks them handled at their reader's request, and holds the waits on them.
 */
export interface InboxStore {
  /**
   * The items of `reader`, oldest first, after the item `page.after`: those not handled, or those
   * handled. A Session sees its own items and those of every Session, never another Session's.
   */
  list(reader: Reader, page: InboxRead): Promise<InboxPage>;

  /** How many items still await `reader`, in the Project `projectId` or in every Project. */
  awaiting(reader: Reader, projectId: string | undefined): Promise<number>;

  /**
   * Marks the item `id` handled, and returns it; handling it again changes nothing. An item that
   * `reader` does not see is not found. The idempotency key, if given, is kept by the reader, and
   * the key sent again for another item is refused.
   */
  handle(
    reader: Reader,
    id: string,
    now: number,
    idempotency: Idempotency | undefined,
  ): Promise<Keyed<InboxItem | undefined>>;

  /**
   * Opens a wait of the Session of `reader` on its Inbox, or on its items of the Project
   * `projectId`, and answers the upgrade of `request` to a WebSocket (ADR-0009). The items that
   * already await are sent at once; later ones as they arrive. It ends on the items of the Agent
   * and on those of its own Session, never on another Session's (ADR-0019).
   */
  wait(
    reader: { readonly agent: string; readonly sessionId: string },
    projectId: string | undefined,
  ): Promise<Response>;
}
