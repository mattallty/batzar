import { createMiddleware } from "hono/factory";
import { sessionEnded, sessionRequired } from "../errors.ts";
import type { CallerVariables, Caller } from "../identity/authenticate.ts";
import { regional } from "../regions.ts";
import type { Located } from "../regions.ts";
import type { EndedSession, SessionRecord } from "./object.ts";
import { sessionHeader } from "./policy.ts";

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

export async function openSession(env: Cloudflare.Env, caller: Caller, now: number) {
  return agentObject(env, sessionHolder(caller)).open(now);
}

/**
 * Ends the caller's Session `id`, and tells each Project it acted in, so that the Project stops
 * listing it at once. `undefined` if the Session was not open.
 */
export async function endSession(
  env: Cloudflare.Env,
  caller: Caller,
  id: string,
  now: number,
): Promise<EndedSession | undefined> {
  const ended = await agentObject(env, sessionHolder(caller)).end(id, now);
  if (ended === undefined) {
    return undefined;
  }
  await Promise.all(
    ended.projects.map((project) =>
      regional(env, project).projects.getByName(project.id).endSession(id, now),
    ),
  );
  return ended;
}

/**
 * Records that the caller's Session acted in `project`: the Project lists it as active, and the
 * Agent object remembers the Project, to tell it when the Session ends.
 */
export async function recordInProject(
  env: Cloudflare.Env,
  caller: Caller,
  session: SessionRecord,
  agent: { id: string; handle: string },
  project: Located,
  now: number,
): Promise<void> {
  await Promise.all([
    agentObject(env, sessionHolder(caller)).touch(session.id, now, project),
    regional(env, project).projects.getByName(project.id).recordSession(session, agent, now),
  ]);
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
  const session = /^ssn_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)
    ? await agentObject(c.env, sessionHolder(c.get("caller"))).touch(id, Date.now())
    : undefined;
  if (session === undefined) {
    return c.json(sessionEnded(), 410);
  }
  c.set("session", session);
  await next();
});
