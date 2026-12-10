import { createMiddleware } from "hono/factory";
import { sessionEnded, sessionRequired } from "../errors.ts";
import type { CallerVariables, Caller } from "../identity/authenticate.ts";
import type { Idempotency } from "../idempotency.ts";
import type { EndedSession, Keyed, SessionRecord } from "./store.ts";
import { activityGranularity, sessionHeader } from "./policy.ts";
import type { Env } from "../env.ts";

/** A Session's identifier: `ssn_`, then 26 characters of Crockford's base 32. */
export const sessionIdPattern = /^ssn_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Whose Sessions a caller has: its Agent once claimed; before that, its registration. A Claim
 * therefore starts the Agent's Sessions afresh, as it stops the tokens issued before it.
 */
export function sessionIdentity(caller: Caller): string {
  return caller.registration.agentId ?? caller.registration.id;
}

/** The Sessions of the caller. */
export function sessionsOf(env: Env, caller: Caller) {
  const identity = sessionIdentity(caller);
  const store = env.STORES.sessions;
  return {
    open: (now: number, idempotency?: Idempotency) => store.open(identity, now, idempotency),
    touch: (id: string, now: number, projectId?: string) =>
      store.touch(identity, id, now, projectId),
    end: (id: string, now: number, idempotency?: Idempotency) =>
      store.end(identity, id, now, idempotency),
    ended: (id: string) => store.ended(identity, id),
  };
}

/** Opens a Session for the caller; see `SessionStore.open` for what a replay of `idempotency` does. */
export async function openSession(
  env: Env,
  caller: Caller,
  now: number,
  idempotency?: Idempotency,
): Promise<Keyed<SessionRecord | undefined>> {
  return sessionsOf(env, caller).open(now, idempotency);
}

/**
 * Ends the caller's Session `id`, and tells each Project it acted in, so that the Project stops
 * listing it at once. `undefined` if the Session was not open. A replay of `idempotency` returns
 * the Session as the first call ended it, and tells its Projects again, which changes nothing in
 * those that already know.
 */
export async function endSession(
  env: Env,
  caller: Caller,
  id: string,
  now: number,
  idempotency?: Idempotency,
): Promise<Keyed<EndedSession | undefined>> {
  const ended = await sessionsOf(env, caller).end(id, now, idempotency);
  if (ended === "idempotency_key_reused" || ended === undefined) {
    return ended;
  }
  await Promise.all(
    ended.projects.map((projectId) =>
      env.STORES.projects.of(projectId).endSession(ended.id, ended.endedAt),
    ),
  );
  return ended;
}

/**
 * Records that the caller's Session acted in `projectId`: its store remembers the Project,
 * to tell it when the Session ends, then the Project lists the Session as active. In that order,
 * and only while the Session is open, so that a Session ended meanwhile is never listed: either
 * the store already knew the Project and the end told it, or the Session is no longer open there.
 * It writes every time: call it only when `projectForAgent` with the Session says the call is not
 * `recorded`, or for a Project just made, so that most calls write nothing (#244, #248).
 */
export async function recordInProject(
  env: Env,
  caller: Caller,
  session: SessionRecord,
  agent: { id: string; handle: string },
  projectId: string,
  now: number,
): Promise<void> {
  const open = await sessionsOf(env, caller).touch(session.id, now, projectId);
  if (open === undefined) {
    return;
  }
  await env.STORES.projects.of(projectId).recordSession(session, agent, now);
}

export type SessionVariables = CallerVariables & { session: SessionRecord };

/**
 * Lets a call of an Agent through only when it names one of the Agent's open Sessions in the
 * `Batzar-Session` header, and records the call as the Session's latest activity. It runs after
 * `authenticate`, so that a call without a valid token is refused for that first.
 */
export const withSession = createMiddleware<{
  Bindings: Env;
  Variables: SessionVariables;
}>(async (c, next) => {
  const id = c.req.header(sessionHeader)?.trim();
  if (id === undefined || id === "") {
    return c.json(sessionRequired(), 400);
  }
  const now = Date.now();
  // Authentication read the Session in the statement that read the token (#248): one it found ended
  // needs no other read, and one whose activity was recorded within the minute needs no write.
  const named = c.get("namedSession");
  const read = named?.id === id ? named.open : "unread";
  const session = !sessionIdPattern.test(id)
    ? undefined
    : read === "unread" || (read !== undefined && now - read.lastActivityAt >= activityGranularity)
      ? await sessionsOf(c.env, c.get("caller")).touch(id, now)
      : read;
  if (session === undefined) {
    return c.json(sessionEnded(), 410);
  }
  c.set("session", session);
  await next();
});
