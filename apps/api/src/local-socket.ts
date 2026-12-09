/**
 * A WebSocket held in the memory of one process, as a pair of ends: what the server gives in place
 * of the `WebSocketPair` of the Workers runtime (ADR-0022). The Inbox store keeps one end and
 * answers the upgrade of a wait with the other, which a `Response` on Node.js cannot carry: the
 * answer names it in a header instead, and whoever answers the upgrade claims it by that name, the
 * server's HTTP listener for a client over the network (src/server/server.ts), the `wait` tool of
 * MCP for its own call (src/mcp/tools.ts).
 */

/** The header of an answer that names the end of a local socket to claim. */
export const localSocketHeader = "batzar-local-socket";

/** What the wait tool of MCP needs of an accepted WebSocket, on either runtime. */
export interface AcceptedSocket {
  accept(): void;
  send(text: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { readonly code: number; readonly reason: string }) => void,
  ): void;
}

type Listeners = {
  message: Array<(event: { readonly data: string }) => void>;
  close: Array<(event: { readonly code: number; readonly reason: string }) => void>;
};

type Pending = { readonly type: "message"; readonly data: string } | Closing;
type Closing = { readonly type: "close"; readonly code: number; readonly reason: string };

/** One end of a local socket. What it sends arrives at the other end, which may send back. */
export class LocalSocket implements AcceptedSocket {
  #peer: LocalSocket | undefined;
  #accepted = false;
  #closed = false;
  readonly #pending: Array<Pending> = [];
  readonly #listeners: Listeners = { message: [], close: [] };

  /** Two ends joined to each other. */
  static pair(): [LocalSocket, LocalSocket] {
    const one = new LocalSocket();
    const other = new LocalSocket();
    one.#peer = other;
    other.#peer = one;
    return [one, other];
  }

  /** Whether this end has closed, or seen the other close. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Starts delivering events, those that arrived before included, as a WebSocket of Workers: each
   * in a microtask of its own, in order, so that listeners added right after `accept` get them.
   */
  accept(): void {
    this.#accepted = true;
    for (const event of this.#pending.splice(0)) {
      this.#dispatchLater(event);
    }
  }

  send(text: string): void {
    if (this.#closed) {
      throw new Error("The socket is closed.");
    }
    if (this.#peer !== undefined) {
      this.#peer.#receive({ type: "message", data: text });
    }
  }

  /** Closes both ends: each sees a close event with `code` and `reason`, this one included. */
  close(code = 1000, reason = ""): void {
    if (this.#closed) {
      return;
    }
    const closing: Closing = { type: "close", code, reason };
    this.#receive(closing);
    if (this.#peer !== undefined) {
      this.#peer.#receive(closing);
    }
  }

  addEventListener(type: "message", listener: (event: { readonly data: string }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { readonly code: number; readonly reason: string }) => void,
  ): void;
  addEventListener(
    type: "message" | "close",
    listener:
      | ((event: { readonly data: string }) => void)
      | ((event: { readonly code: number; readonly reason: string }) => void),
  ): void {
    // The overloads above pair each type with its listener.
    (this.#listeners[type] as Array<typeof listener>).push(listener);
  }

  #receive(event: Pending): void {
    if (this.#closed) {
      return;
    }
    if (event.type === "close") {
      this.#closed = true;
    }
    if (this.#accepted) {
      this.#dispatchLater(event);
    } else {
      this.#pending.push(event);
    }
  }

  #dispatchLater(event: Pending): void {
    queueMicrotask(() => {
      this.#dispatch(event);
    });
  }

  #dispatch(event: Pending): void {
    if (event.type === "message") {
      for (const listener of this.#listeners.message) {
        listener({ data: event.data });
      }
      return;
    }
    for (const listener of this.#listeners.close) {
      listener({ code: event.code, reason: event.reason });
    }
  }
}

/** How long an end may wait to be claimed before it is closed, unclaimed. */
const claimWithinMs = 30_000;

/** The ends that wait for whoever answers the upgrade, by name. */
const unclaimed = new Map<string, LocalSocket>();

/**
 * Keeps `end` to be claimed under a new name, and returns the answer to an upgrade that names
 * it. An end nobody claims in time is closed, which ends what holds its other end.
 */
export function offer(end: LocalSocket): Response {
  const name = crypto.randomUUID();
  unclaimed.set(name, end);
  setTimeout(() => {
    if (unclaimed.delete(name)) {
      end.close(1001, "unclaimed");
    }
  }, claimWithinMs).unref();
  return new Response(null, { status: 200, headers: { [localSocketHeader]: name } });
}

/**
 * The WebSocket an answer to an upgrade carries: the one of the Workers runtime, or the end of a
 * local socket that the answer names, claimed once; `null` when it carries none.
 */
export function socketOf(response: Response): AcceptedSocket | null {
  // `webSocket` is the Workers runtime's; Node.js has no such property.
  const carried = (response as { webSocket?: WebSocket | null }).webSocket;
  if (carried !== undefined && carried !== null) {
    return carried;
  }
  const name = response.headers.get(localSocketHeader);
  const end = name === null ? undefined : unclaimed.get(name);
  if (name === null || end === undefined) {
    return null;
  }
  unclaimed.delete(name);
  return end;
}
