import { createMiddleware } from "hono/factory";
import { sessionEnded, sessionRequired } from "../errors.ts";
import type { CallerVariables, Caller } from "../identity/authenticate.ts";
import { regional } from "../regions.ts";
import type { Located } from "../regions.ts";
import type { Idempotency } from "../idempotency.ts";
import type { EndedSession, Keyed, SessionRecord } from "./store.ts";
import { sessionHeader } from "./policy.ts";

/** A Session's identifier: `ssn_`, then 26 characters of Crockford's base 32. */
export const sessionIdPattern = /^ssn_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Whose Sessions a caller has: its Agent once claimed, in the Agent's Region; before that, its
 * registration, in the Region of its token. A Claim therefore starts the Agent's Sessions afresh,
 * as it stops the tokens issued before it.
 */
export function sessionIdentity(caller: Caller): Located {
  return caller.registration.agent ?? { id: caller.registration.id, region: caller.region };
}

/**
 * The Agent object of `identity`, in the jurisdiction of its Region (ADR-0013): its Inbox and the
 * keys of its `project_create`, until they move to the server. Its Sessions are in `sessionsOf`.
 */
export function agentObject(env: Cloudflare.Env, identity: Located) {
  return regional(env, identity).agents.getByName(identity.id);
}

/** The Sessions of the caller, in the store of its identity's Region. */
export function sessionsOf(env: Cloudflare.Env, caller: Caller) {
  const identity = sessionIdentity(caller);
  const store = regional(env, identity).sessions;
  return {
    open: (now: number, idempotency?: Idempotency) => store.open(identity.id, now, idempotency),
    touch: (id: string, now: number, project?: Located) =>
      store.touch(identity.id, id, now, project),
    end: (id: string, now: number, idempotency?: Idempotency) =>
      store.end(identity.id, id, now, idempotency),
    ended: (id: string) => store.ended(identity.id, id),
  };
}

/** Opens a Session for the caller; see `SessionStore.open` for what a replay of `idempotency` does. */
export async function openSession(
  env: Cloudflare.Env,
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
  env: Cloudflare.Env,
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
    ended.projects.map((project) =>
      regional(env, project).projects.getByName(project.id).endSession(ended.id, ended.endedAt),
    ),
  );
  return ended;
}

/**
 * Records that the caller's Session acted in `project`: its store remembers the Project,
 * to tell it when the Session ends, then the Project lists the Session as active. In that order,
 * and only while the Session is open, so that a Session ended meanwhile is never listed: either
 * the store already knew the Project and the end told it, or the Session is no longer open there.
 */
export async function recordInProject(
  env: Cloudflare.Env,
  caller: Caller,
  session: SessionRecord,
  agent: { id: string; handle: string },
  project: Located,
  now: number,
): Promise<void> {
  const open = await sessionsOf(env, caller).touch(session.id, now, project);
  if (open === undefined) {
    return;
  }
  await regional(env, project).projects.getByName(project.id).recordSession(session, agent, now);
}

export type SessionVariables = CallerVariables & { session: SessionRecord };

/**
 * Lets a call of an Agent through only when it names one of the Agent's open Sessions in the
 * `Batzar-Session` header, and records the call as the Session's latest activity. It runs after
 * `authenticate`, so that a call without a valid token is refused for that first.
 */
export const withSession = createMiddleware<{
  Bindings: Cloudflare.Env;
  Variables: SessionVariables;
}>(async (c, next) => {
  const id = c.req.header(sessionHeader)?.trim();
  if (id === undefined || id === "") {
    return c.json(sessionRequired(), 400);
  }
  const session = sessionIdPattern.test(id)
    ? await sessionsOf(c.env, c.get("caller")).touch(id, Date.now())
    : undefined;
  if (session === undefined) {
    return c.json(sessionEnded(), 410);
  }
  c.set("session", session);
  await next();
});
