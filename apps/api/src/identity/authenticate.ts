import { createMiddleware } from "hono/factory";
import { agentRevoked, invalidToken, unauthenticated } from "../errors.ts";
import { regional } from "../regions.ts";
import type { Region } from "../regions.ts";
import { agentOf, recordActivity } from "./agents.ts";
import type { Agent } from "./agents.ts";
import { addresses, originOf } from "./issuers.ts";
import { registrationForToken } from "./registrations.ts";
import type { Registration } from "./registrations.ts";
import { tokenScope } from "./scope.ts";
import { verifyAccessToken } from "./tokens.ts";
import type { Env } from "../env.ts";

/** Who is calling an authenticated operation. */
export interface Caller {
  readonly region: Region;
  readonly registration: Registration;
  /** The claimed Agent, as stored now; `undefined` while the registration is unclaimed. */
  readonly agent: Agent | undefined;
  /** The scope of the token, or, once claimed, the one the Owner sets now. */
  readonly scope: ReadonlyArray<string>;
}

export type CallerVariables = { caller: Caller };

/**
 * Requests that another door of the API already authenticated, with their caller: the MCP
 * endpoint sends each tool's operations to the API in memory (ADR-0011). A request object made in
 * the Worker cannot come from the network, so nothing outside can claim a caller this way.
 */
const vouched = new WeakMap<Request, Caller>();

/** Lets `request`, made in the Worker, call the API as `caller`, whom its door authenticated. */
export function vouch(request: Request, caller: Caller): Request {
  vouched.set(request, caller);
  return request;
}

/** Whether `request` was made in the Worker for a caller that another door authenticated. */
export function isVouched(request: Request): boolean {
  return vouched.has(request);
}

/**
 * Lets a request through only with a valid access token of either Region, and tells the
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
    c.set("caller", known);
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
  const registration =
    token === undefined
      ? undefined
      : await registrationForToken(regional(c.env, token.region), token, now);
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
  if (registration.agent === undefined) {
    c.set("caller", { region: token.region, registration, agent: undefined, scope: token.scope });
    await next();
    return;
  }
  const standing = await agentOf(c.env, { ...registration, agent: registration.agent });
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
  await recordActivity(regional(c.env, registration.agent), agent, now);
  c.set("caller", {
    region: token.region,
    registration,
    agent,
    scope: tokenScope(agent.scope),
  });
  await next();
});
