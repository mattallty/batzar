import { createMiddleware } from "hono/factory";
import { invalidToken, unauthenticated } from "../errors.ts";
import { regional } from "../regions.ts";
import type { Region } from "../regions.ts";
import { addresses, originOf } from "./issuers.ts";
import { registrationForToken } from "./registrations.ts";
import type { Registration } from "./registrations.ts";
import { verifyAccessToken } from "./tokens.ts";

/** Who is calling an authenticated operation. */
export interface Caller {
  readonly region: Region;
  readonly registration: Registration;
  readonly scope: ReadonlyArray<string>;
}

export type CallerVariables = { caller: Caller };

/**
 * Lets a request through only with a valid access token of either Region, and tells the
 * operation who calls. Without one, it answers 401 with the `WWW-Authenticate` header that
 * starts auth.md's discovery: it names the protected resource metadata, which leads to the
 * authorization servers and their `agent_auth` block.
 */
export const authenticate = createMiddleware<{
  Bindings: Cloudflare.Env;
  Variables: CallerVariables;
}>(async (c, next) => {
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
  if (token === undefined || registration === undefined) {
    c.header(
      "WWW-Authenticate",
      `${challenge}, error="invalid_token", error_description="The access token is expired, revoked or unknown."`,
    );
    return c.json(invalidToken(), 401);
  }
  c.set("caller", { region: token.region, registration, scope: token.scope });
  await next();
});
