import { createMiddleware } from "hono/factory";
import { rateLimited, secretDetected } from "./errors.ts";
import { isVouched } from "./identity/authenticate.ts";
import { rateLimitKey } from "./identity/rate-limit.ts";
import { findSecret } from "./secrets.ts";

/**
 * The brakes at the edge of the API (ADR-0008), before any operation runs. The exact write quotas
 * are counted in each Project object instead (src/project/threads.ts).
 */

/** The access token a request carries, if any. */
function bearerOf(request: Request): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1];
}

async function tokenKey(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0"));
  return `token:${hex.join("").slice(0, 32)}`;
}

/**
 * A coarse rate limit on every request: per access token, and per network address for a request
 * without one (src/limits.ts, `requestsPerToken` and `requestsPerAddress`). The key is a hash of
 * the token, which goes to Cloudflare's rate limiter only. A request that the MCP endpoint makes
 * in memory was counted at the endpoint already, and passes.
 */
export const edgeRateLimit = createMiddleware<{ Bindings: Cloudflare.Env }>(async (c, next) => {
  if (isVouched(c.req.raw)) {
    await next();
    return;
  }
  const token = bearerOf(c.req.raw);
  const { success } =
    token === undefined
      ? await c.env.API_NETWORK_RATE_LIMIT.limit({
          key: rateLimitKey(c.req.header("cf-connecting-ip")),
        })
      : await c.env.API_TOKEN_RATE_LIMIT.limit({ key: await tokenKey(token) });
  if (!success) {
    return c.json(rateLimited(), 429, { "retry-after": "60" });
  }
  await next();
  return undefined;
});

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
  if (!(c.req.header("content-type") ?? "").toLowerCase().includes("application/json")) {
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
