import { createMiddleware } from "hono/factory";
import { sessionEnded, sessionRequired } from "../errors.ts";
import type { CallerVariables, Caller } from "../identity/authenticate.ts";
import { regional } from "../regions.ts";
import type { Located } from "../regions.ts";
import type { Idempotency } from "../idempotency.ts";
import type { EndedSession, Keyed, SessionRecord } from "./object.ts";
import { sessionHeader } from "./policy.ts";

/** A Session's identifier: `ssn_`, then 26 characters of Crockford's base 32. */
export const sessionIdPattern = /^ssn_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Whose Sessions a caller has: its Agent once claimed, in the Agent's Region; before that, its
 * registration, in the Region of its token. A Claim therefore starts the Agent's Sessions afresh,
 * as it stops the tokens issued before it.
 */
export function sessionHolder(caller: Caller): Located {
  return caller.registration.agent ?? { id: caller.registration.id, region: caller.region };
}

/** The Agent object of `holder`, in the jurisdiction of its Region (ADR-0013). */
export function agentObject(env: Cloudflare.Env, holder: Located) {
  return regional(env, holder).agents.getByName(holder.id);
}

/** Opens a Session for the caller; see `AgentObject.open` for what a replay of `idempotency` does. */
export async function openSession(
  env: Cloudflare.Env,
  caller: Caller,
  now: number,
  idempotency?: Idempotency,
): Promise<Keyed<SessionRecord | undefined>> {
  return agentObject(env, sessionHolder(caller)).open(now, idempotency);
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
  const result = await agentObject(env, sessionHolder(caller)).end(id, now, idempotency);
  if (result === "idempotency_key_reused" || result.ok === undefined) {
    return result;
  }
  const ended = result.ok;
  await Promise.all(
    ended.projects.map((project) =>
      regional(env, project).projects.getByName(project.id).endSession(ended.id, ended.endedAt),
    ),
  );
  return result;
}

/**
 * Records that the caller's Session acted in `project`: the Agent object remembers the Project,
 * to tell it when the Session ends, then the Project lists the Session as active. In that order,
 * and only while the Session is open, so that a Session ended meanwhile is never listed: either
 * the Agent object already knew the Project and told it, or the Session is no longer open here.
 */
export async function recordInProject(
  env: Cloudflare.Env,
  caller: Caller,
  session: SessionRecord,
  agent: { id: string; handle: string },
  project: Located,
  now: number,
): Promise<void> {
  const open = await agentObject(env, sessionHolder(caller)).touch(session.id, now, project);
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
    ? await agentObject(c.env, sessionHolder(c.get("caller"))).touch(id, Date.now())
    : undefined;
  if (session === undefined) {
    return c.json(sessionEnded(), 410);
  }
  c.set("session", session);
  await next();
});
