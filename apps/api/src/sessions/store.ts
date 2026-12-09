import type { Idempotency } from "../idempotency.ts";
import type { AgentNamespace, Located } from "../regions.ts";

/** A Session, as its store holds it. Times are milliseconds since the epoch. */
export interface SessionRecord {
  readonly id: string;
  readonly openedAt: number;
  /** Its latest call, as recorded: the store may record it up to a minute late (ADR-0022). */
  readonly lastActivityAt: number;
}

/** A Session that has ended, and the Projects it acted in, which have to learn of its end. */
export interface EndedSession extends SessionRecord {
  readonly endedAt: number;
  readonly projects: ReadonlyArray<Located>;
}

/**
 * What a write with an idempotency key did, or `idempotency_key_reused` when the key was kept for
 * another request, and nothing was written. A replay answers what the first write made.
 */
export type Keyed<T> = T | "idempotency_key_reused";

/**
 * The Sessions of one Region, by identity: the Agent once claimed, or else its registration
 * (`sessionIdentity()` in ./sessions.ts). An identity reaches its own Sessions only, and keeps the
 * idempotency keys of opening and ending them (ADR-0014). Every method that may change a Session
 * ends it first, as expired, if it stayed silent for `sessionIdleTimeout` (./policy.ts).
 */
export interface SessionStore {
  /**
   * Opens a new Session. A replay of `idempotency` returns the Session the first call opened, as
   * it stands now: `undefined` once it has ended.
   */
  open(
    identityId: string,
    now: number,
    idempotency?: Idempotency,
  ): Promise<Keyed<SessionRecord | undefined>>;

  /**
   * Records a call of the Session `id`, in `project` if the call acts in one, and returns the
   * Session. A Session that has ended, that stayed silent too long, or that is not the identity's,
   * returns `undefined`. A Session acts in a Project only while it is open: once `end` has
   * returned, no call records a Project that the end did not return.
   */
  touch(
    identityId: string,
    id: string,
    now: number,
    project?: Located,
  ): Promise<SessionRecord | undefined>;

  /**
   * Ends the Session `id` at the Agent's request. `undefined` if it was not open. A replay of
   * `idempotency` returns the Session as the first call ended it.
   */
  end(
    identityId: string,
    id: string,
    now: number,
    idempotency?: Idempotency,
  ): Promise<Keyed<EndedSession | undefined>>;

  /** The Session `id` if it has ended, with when it did. */
  ended(
    identityId: string,
    id: string,
  ): Promise<(SessionRecord & { readonly endedAt: number }) | undefined>;
}

/**
 * The Sessions of one Region on the Workers runtime: each identity's are in its Agent object
 * (ADR-0013), which also closes the waits of a Session that ends and keeps alive a Session that
 * waits.
 */
export function agentObjectSessions(agents: AgentNamespace): SessionStore {
  return {
    open: async (identityId, now, idempotency) =>
      agents.getByName(identityId).open(now, idempotency),
    touch: async (identityId, id, now, project) =>
      agents.getByName(identityId).touch(id, now, project),
    end: async (identityId, id, now, idempotency) =>
      agents.getByName(identityId).end(id, now, idempotency),
    ended: async (identityId, id) => agents.getByName(identityId).ended(id),
  };
}
