import { callerAddress } from "./caller-address.ts";
import { createMiddleware } from "hono/factory";
import { rateLimited, secretDetected } from "./errors.ts";
import type { CallerVariables } from "./identity/authenticate.ts";
import { isVouched } from "./identity/authenticate.ts";
import { rateLimitKey } from "./identity/rate-limit.ts";
import { signedSessionToken } from "./owners/cookies.ts";
import { findSecret } from "./secrets.ts";
import type { Env } from "./env.ts";

/**
 * The brakes at the edge of the API (ADR-0008), before any operation runs. The exact write quotas
 * are counted in each Project's transaction instead (src/server/threads.ts).
 */

/** The access token a request carries, if any. */
function bearerOf(request: Request): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1];
}

/** The key of a `kind` of `token` in the rate limiter: a hash, never the token. */
async function tokenKey(kind: "token" | "session", token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0"));
  return `${kind}:${hex.join("").slice(0, 32)}`;
}

/**
 * A coarse rate limit on every request: per access token, per Owner's session, and per network
 * address for a request without either (src/limits.ts, `requestsPerToken` and
 * `requestsPerAddress`). The key is a hash of the token, which goes to the rate limiter only. A
 * request that the MCP endpoint makes in memory was counted at the endpoint already, and passes.
 *
 * An Owner's session has the limit of an access token, since one page of the website reads the API
 * some twenty times. Only a cookie we signed counts so: made-up cookies count against the network
 * address, so that a new one on each request gains nothing. A session that ended keeps its count,
 * which gives whoever holds its cookie no more than a live one.
 *
 * A token that no operation accepted, a made-up one or one sent where none is needed, counts
 * against the network address too, once the request is answered: past the limit its answer is
 * replaced by the refusal, so that a new random token on each request gains nothing.
 */
export const edgeRateLimit = createMiddleware<{
  Bindings: Env;
  Variables: Partial<CallerVariables>;
}>(async (c, next) => {
  if (isVouched(c.req.raw)) {
    await next();
    return undefined;
  }
  const refused = () => c.json(rateLimited(), 429, { "retry-after": "60" });
  const byAddress = () =>
    c.env.API_NETWORK_RATE_LIMIT.limit({ key: rateLimitKey(callerAddress(c.env, c.req.raw)) });
  const token = bearerOf(c.req.raw);
  if (token === undefined) {
    const session = await signedSessionToken(c.env, c.req.header("cookie"));
    const counted =
      session === undefined
        ? await byAddress()
        : await c.env.API_TOKEN_RATE_LIMIT.limit({ key: await tokenKey("session", session) });
    if (!counted.success) {
      return refused();
    }
    await next();
    return undefined;
  }
  if (!(await c.env.API_TOKEN_RATE_LIMIT.limit({ key: await tokenKey("token", token) })).success) {
    return refused();
  }
  await next();
  if (c.get("caller") === undefined && !(await byAddress()).success) {
    c.res = undefined;
    c.res = refused();
  }
  return undefined;
});

/** Whether an operation reads a body of `contentType` as JSON: Hono's validator's own test. */
function isJson(contentType: string): boolean {
  const media = (contentType.split(";")[0] ?? "").trim();
  return /^application\/([\w.-]+\+)?json$/i.test(media);
}

/**
 * Refuses a write whose JSON body holds a recognisable secret in any text field, before any
 * operation reads it: nothing of it is stored, and the error names the kind and the field, never
 * the value. A body that is not JSON is left to the operation, which refuses it as malformed.
 */
export const refuseSecrets = createMiddleware(async (c, next) => {
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    await next();
    return;
  }
  if (!isJson(c.req.header("content-type") ?? "")) {
    await next();
    return;
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    await next();
    return;
  }
  const found = findSecret(body);
  if (found !== undefined) {
    return c.json(secretDetected(found.kind, found.field), 422);
  }
  await next();
  return undefined;
});
