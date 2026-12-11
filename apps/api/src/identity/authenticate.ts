import { createMiddleware } from "hono/factory";
import { agentRevoked, invalidToken, unauthenticated } from "../errors.ts";
import { recordActivity, standingOf } from "./agents.ts";
import type { Agent } from "./agents.ts";
import { addresses, originOf } from "./issuers.ts";
import { namesItsAgent } from "./registrations.ts";
import type { Registration } from "./registrations.ts";
import { tokenScope } from "./scope.ts";
import { verifyAccessToken } from "./tokens.ts";
import type { Env } from "../env.ts";
import { sessionHeader } from "../sessions/policy.ts";
import type { SessionRecord } from "../sessions/store.ts";

/** Who is calling an authenticated operation. */
export interface Caller {
  readonly registration: Registration;
  /** The claimed Agent, as stored now; `undefined` while the registration is unclaimed. */
  readonly agent: Agent | undefined;
  /** The scope of the token, or, once claimed, the one the Owner sets now. */
  readonly scope: ReadonlyArray<string>;
}

/**
 * The Session that a call names in its `Batzar-Session` header, as authentication read it in the
 * same statement as the token's registration and its Agent (#248): `open` is `undefined` when it
 * has ended or is not the caller's. `withSession` takes it from there.
 */
export interface NamedSession {
  readonly id: string;
  readonly open: SessionRecord | undefined;
}

export type CallerVariables = { caller: Caller; namedSession?: NamedSession };

/**
 * Requests that another door of the API already authenticated, with their caller and, when the
 * door read it with the token, the Session they name: the MCP endpoint sends each tool's
 * operations to the API in memory (ADR-0011). A request object made in the process cannot come
 * from the network, so nothing outside can claim a caller this way.
 */
const vouched = new WeakMap<Request, { caller: Caller; namedSession: NamedSession | undefined }>();

/**
 * Lets `request`, made in the process, call the API as `caller`, whom its door authenticated.
 * `namedSession` is the Session the request names, as the door read it in the statement that read
 * the token (#268): `withSession` takes it from there, as it does for a call over HTTP.
 */
export function vouch(request: Request, caller: Caller, namedSession?: NamedSession): Request {
  vouched.set(request, { caller, namedSession });
  return request;
}

/** Whether `request` was made in the process for a caller that another door authenticated. */
export function isVouched(request: Request): boolean {
  return vouched.has(request);
}

/**
 * Lets a request through only with a valid access token, and tells the
 * operation who calls. Without one, it answers 401 with the `WWW-Authenticate` header that
 * starts auth.md's discovery: it names the protected resource metadata, which leads to the
 * authorization servers and their `agent_auth` block.
 *
 * The Agent of a claimed registration is read on every call, so that what its Owner does applies
 * to its next call: a revoked Agent is refused with an error that says so, a registration replaced
 * by a newer one attached to the Agent is refused, and the scope is the one the Owner sets now,
 * not the one the token was issued with. The call is recorded as the Agent's last activity.
 */
export const authenticate = createMiddleware<{
  Bindings: Env;
  Variables: CallerVariables;
}>(async (c, next) => {
  const known = vouched.get(c.req.raw);
  if (known !== undefined) {
    c.set("caller", known.caller);
    if (known.namedSession !== undefined) {
      c.set("namedSession", known.namedSession);
    }
    await next();
    return;
  }
  const origin = originOf(c.req.url);
  const challenge = `Bearer resource_metadata="${addresses(origin).protectedResourceMetadata}"`;
  const header = c.req.header("authorization");
  const bearer = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header ?? "")?.[1];
  if (bearer === undefined) {
    c.header("WWW-Authenticate", challenge);
    return c.json(unauthenticated(addresses(origin).skill), 401);
  }
  const now = Date.now();
  const token = await verifyAccessToken(c.env, origin, bearer);
  // The registration, its Agent and the Session the call names: one statement (#248).
  const sessionId = c.req.header(sessionHeader)?.trim();
  const read =
    token === undefined
      ? undefined
      : await c.env.STORES.accounts.registrations.authenticating(
          token.registrationId,
          token.jti,
          now,
          sessionId === "" ? undefined : sessionId,
        );
  const registration =
    read !== undefined && token !== undefined && namesItsAgent(read.registration, token.agentId)
      ? read.registration
      : undefined;
  const refuse = () => {
    c.header(
      "WWW-Authenticate",
      `${challenge}, error="invalid_token", error_description="The access token is expired, revoked or unknown."`,
    );
    return c.json(invalidToken(), 401);
  };
  if (token === undefined || registration === undefined) {
    return refuse();
  }
  if (sessionId !== undefined && sessionId !== "") {
    c.set("namedSession", { id: sessionId, open: read?.session });
  }
  if (registration.agentId === undefined) {
    c.set("caller", { registration, agent: undefined, scope: token.scope });
    await next();
    return;
  }
  const standing = standingOf(registration, read?.agent);
  if (standing.state === "revoked") {
    c.header(
      "WWW-Authenticate",
      `${challenge}, error="invalid_token", error_description="The Owner of this Agent revoked it."`,
    );
    return c.json(agentRevoked(), 401);
  }
  if (standing.state !== "active") {
    return refuse();
  }
  const { agent } = standing;
  await recordActivity(c.env.STORES, agent, now);
  c.set("caller", {
    registration,
    agent,
    scope: tokenScope(agent.scope),
  });
  await next();
});
