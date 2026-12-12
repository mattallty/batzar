import { callerAddress } from "../caller-address.ts";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Api, ApiEnv } from "../app.ts";
import { rateLimitKey } from "../identity/rate-limit.ts";
import { sendEmail, takeFromBudget } from "../email.ts";
import {
  basePath,
  cookiePrefix,
  ownerAuth,
  passkeyChallengeCookie,
  siteOrigin,
  waitlistedCode,
} from "./auth.ts";
import { addToCount, takeFromCount } from "./counters.ts";
import { codeEmail } from "./messages.ts";
import { personalWorkspace } from "./workspaces.ts";
import { recentSignInSeconds, wrongCodesPerHour } from "./policy.ts";
import { authSecret, emailKey, signedCookieValue } from "./signing.ts";
import { checkTurnstile, turnstileSiteKey } from "./turnstile.ts";
import { isOperator } from "./waitlist.ts";
import type { TurnstilePurpose } from "./turnstile.ts";
import type { Env } from "../env.ts";

/**
 * Owner sign-in, as the website calls it (ADR-0012). These routes are outside `/v1` and
 * outside the OpenAPI document: the website forwards `/auth/*` here, and the browser talks
 * to them, not Agents.
 *
 * - `POST /auth/code` sends a code to the email address;
 * - `POST /auth/code/verify` signs in with it, or, for an address with no account that may not
 *   create one yet, puts it on the Waitlist (ADR-0033);
 * - `GET /auth/passkey/options` starts a passkey ceremony;
 * - `POST /auth/passkey/verify` finishes it;
 * - `GET /auth/session` says who is signed in;
 * - `POST /auth/sign-out` signs out.
 * Once signed in, the website calls `/auth/...` for the few operations of Better Auth listed in
 * `betterAuthPaths`; nothing else of Better Auth is reachable.
 */
type OwnerContext = Context<ApiEnv>;

/** What reading the signed-in Owner needs of a request: its bindings and what the browser sent. */
type OwnerRequest = Pick<OwnerContext, "env" | "req">;

/** The operations of Better Auth that the website may call once signed in. */
const betterAuthPaths = [
  "get-session",
  "update-user",
  "passkey/generate-register-options",
  "passkey/verify-registration",
  "passkey/list-user-passkeys",
  "passkey/update-passkey",
  "passkey/delete-passkey",
] as const;

function failure(
  c: OwnerContext,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  hint: string,
) {
  c.header("Cache-Control", "no-store");
  return c.json({ code, message, hint }, status);
}

/** Calls an operation of Better Auth, as the browser would have. */
export function forward(
  c: OwnerRequest,
  path: string,
  init: { method: string; body?: string; cookie?: string | null },
): Promise<Response> {
  const headers = new Headers();
  for (const name of ["origin", "user-agent", "content-type"]) {
    const value = c.req.header(name);
    if (value !== undefined) {
      headers.set(name, value);
    }
  }
  const cookie = init.cookie === undefined ? c.req.header("cookie") : init.cookie;
  if (cookie !== undefined && cookie !== null) {
    headers.set("cookie", cookie);
  }
  if (init.body !== undefined) {
    headers.set("content-type", "application/json");
  }
  const url = new URL(`${basePath}/${path}`, c.req.url);
  return ownerAuth(c.env).handler(
    new Request(url, { method: init.method, headers, body: init.body }),
  );
}

/** Cookie values by name, as the browser sent them. */
function cookies(header: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0) {
      map.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
    }
  }
  return map;
}

/** The name Better Auth gives one of its cookies, with or without the secure prefix. */
function cookieName(c: OwnerRequest, name: string): string {
  const secure = new URL(c.env.SITE_ORIGIN).protocol === "https:";
  return `${secure ? "__Secure-" : ""}${cookiePrefix}.${name}`;
}

const CodeRequest = z.object({
  email: z.email().max(254),
  turnstile_token: z.string().min(1).max(4096),
});
const CodeVerification = z.object({ email: z.email().max(254), code: z.string().regex(/^\d{6}$/) });

async function readJson<T>(c: OwnerContext, schema: z.ZodType<T>): Promise<T | undefined> {
  if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
    return undefined;
  }
  try {
    const parsed = schema.safeParse(await c.req.json());
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function secureCookies(c: OwnerContext): boolean {
  return new URL(c.env.SITE_ORIGIN).protocol === "https:";
}

/** The wrong codes entered for an address in the last hour, kept with its pending code. */
function wrongCodesKey(email: string): string {
  return `sign-in-wrong-codes-${email}`;
}

/**
 * Counts an attempt as a wrong code before it is checked, and returns the count: attempts made
 * at once then each see the others. An attempt that turns out right is taken back.
 */
async function countAttempt(env: Env, email: string): Promise<number> {
  return addToCount(env.STORES.accounts, wrongCodesKey(email), 60 * 60);
}

async function takeBackAttempt(env: Env, email: string): Promise<void> {
  await takeFromCount(env.STORES.accounts, wrongCodesKey(email));
}

/**
 * Ends the session this browser held before it signed in again, if any, so that whoever used it
 * before is signed out for good: the new session's cookie already replaces its cookie.
 */
export async function endPreviousSession(c: OwnerContext): Promise<void> {
  if (cookies(c.req.header("cookie")).has(cookieName(c, "session_token"))) {
    await forward(c, "sign-out", { method: "POST", body: "{}" });
  }
}

/** Ends the session this browser holds, if any, and returns the header that expires its cookie. */
async function signOut(c: OwnerContext): Promise<Array<string>> {
  const jar = cookies(c.req.header("cookie"));
  const name = cookieName(c, "session_token");
  if (!jar.has(name)) {
    return [];
  }
  // Ends the session itself, not only the cookie. A session that is no longer live answers with
  // an error, and its cookie is expired all the same.
  await forward(c, "sign-out", { method: "POST", body: "{}" });
  const secure = secureCookies(c);
  return [`${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`];
}

/**
 * The headers that expire every session cookie this browser holds, for an account deleted with
 * its sessions (#109): nothing is left to sign out of.
 */
export function expiredSessionCookies(c: OwnerContext): Array<string> {
  const jar = cookies(c.req.header("cookie"));
  const secure = secureCookies(c);
  const name = cookieName(c, "session_token");
  return jar.has(name)
    ? [`${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`]
    : [];
}

/** The challenge of the passkey ceremony this browser started, if its cookie's signature is ours. */
async function passkeyChallenge(c: OwnerContext): Promise<string | undefined> {
  const cookie = cookies(c.req.header("cookie")).get(cookieName(c, passkeyChallengeCookie));
  return cookie === undefined ? undefined : signedCookieValue(authSecret(c.env), cookie);
}

/** Deletes the challenge of a passkey ceremony, once it is no longer needed. */
async function forgetChallenge(env: Env, token: string | undefined): Promise<void> {
  if (token !== undefined) {
    await env.STORES.accounts.verifications.deleteAuthenticationChallenge(token);
  }
}

/** What stands before a sign-in code or a Waitlist entry, and how it went. */
export type HumanCheck = "passed" | "not_set_up" | "unavailable" | "failed" | "rate_limited";

/**
 * Checks the Turnstile token of a request for a sign-in code or to join the Waitlist, each with the
 * action of its page, then counts it against the limits of sign-in codes, per network address and
 * per email address. Turnstile
 * comes first, so that a script cannot spend someone else's share of the limits. Joining the
 * Waitlist is counted apart from codes, under the same limits, so that it never holds up a
 * sign-in.
 */
export async function checkHumanWithinLimits(
  c: OwnerContext,
  token: string,
  email: string,
  purpose: TurnstilePurpose,
): Promise<HumanCheck> {
  if (turnstileSiteKey(c.env) === undefined) {
    return "not_set_up";
  }
  const turnstile = await checkTurnstile(c.env, token, purpose);
  if (turnstile !== "passed") {
    return turnstile;
  }
  const prefix = purpose === "code" ? "" : `${purpose}:`;
  const network = await c.env.CODE_NETWORK_RATE_LIMIT.limit({
    key: `${prefix}${rateLimitKey(callerAddress(c.env, c.req.raw))}`,
  });
  const address = await c.env.CODE_EMAIL_RATE_LIMIT.limit({
    key: `${prefix}${await emailKey(c.env, email)}`,
  });
  return network.success && address.success ? "passed" : "rate_limited";
}

export function registerOwners(api: Api): void {
  api.post("/auth/code", async (c) => {
    const body = await readJson(c, CodeRequest);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        "Send a JSON object with the fields email and turnstile_token.",
        'For example {"email":"ada@example.com","turnstile_token":"…"}.',
      );
    }
    const email = body.email.toLowerCase();
    const checked = await checkHumanWithinLimits(c, body.turnstile_token, email, "code");
    if (checked === "not_set_up") {
      return failure(
        c,
        503,
        "codes_unavailable",
        "Sign-in codes are not set up on this server.",
        "Sign in with a passkey.",
      );
    }
    if (checked === "unavailable") {
      c.header("Retry-After", "60");
      return failure(
        c,
        503,
        "codes_unavailable",
        "The check that a person is asking could not be made right now.",
        "Try again in a minute, or sign in with a passkey.",
      );
    }
    if (checked === "failed") {
      return failure(
        c,
        403,
        "challenge_failed",
        "The check that a person is asking failed or expired.",
        "Reload the page and try again.",
      );
    }
    if (checked === "rate_limited") {
      c.header("Retry-After", "60");
      return failure(
        c,
        429,
        "rate_limited",
        "Too many sign-in codes were asked for this address or from this network.",
        "Wait a minute, then ask for a new code. The last code sent is still valid for five minutes.",
      );
    }
    if (!(await takeFromBudget(c.env, "code"))) {
      c.header("Retry-After", "3600");
      return failure(
        c,
        503,
        "codes_paused",
        "Too many sign-in codes were sent in the last 24 hours, so sending them is paused.",
        "Sign in with a passkey, or try again in an hour.",
      );
    }
    // Made here and sent here, rather than through Better Auth's endpoint, which answers that a
    // code is on its way even when sending it failed. A code that could not be sent is removed,
    // so that nothing waits on it. The budget keeps the email counted: the quota may have too.
    try {
      const code = await ownerAuth(c.env).api.createVerificationOTP({
        body: { email, type: "sign-in" },
      });
      try {
        await sendEmail(c.env, codeEmail(email, code, siteOrigin(c.env)));
      } catch (error) {
        await c.env.STORES.accounts.verifications.delete(`sign-in-otp-${email}`);
        throw error;
      }
    } catch {
      return failure(
        c,
        502,
        "code_not_sent",
        "The sign-in code could not be sent.",
        "Try again in a moment.",
      );
    }
    c.header("Cache-Control", "no-store");
    return c.json({ sent: true, expires_in: 300 });
  });

  // What the sign-in page needs before asking for a code: the Turnstile site key.
  api.get("/auth/code/options", (c) => {
    const key = turnstileSiteKey(c.env);
    if (key === undefined) {
      return failure(
        c,
        503,
        "codes_unavailable",
        "Sign-in codes are not set up on this server.",
        "Sign in with a passkey.",
      );
    }
    c.header("Cache-Control", "no-store");
    return c.json({ turnstile_site_key: key });
  });

  api.post("/auth/code/verify", async (c) => {
    const body = await readJson(c, CodeVerification);
    const email = body?.email.toLowerCase();
    if (body === undefined || email === undefined) {
      return failure(
        c,
        400,
        "invalid_code",
        "This code is not valid: it is wrong, expired, or was used.",
        "Ask for a new code, from this browser.",
      );
    }
    if ((await countAttempt(c.env, email)) > wrongCodesPerHour) {
      return failure(
        c,
        429,
        "too_many_attempts",
        "Too many wrong codes were entered for this address in the last hour.",
        "Wait an hour, or sign in with a passkey.",
      );
    }
    const signedIn = await forward(c, "sign-in/email-otp", {
      method: "POST",
      body: JSON.stringify({ email, otp: body.code }),
    });
    // The code was right, but the address may not create an account yet (ADR-0033).
    const waitlisted = signedIn.status === 403 && (await errorCodeOf(signedIn)) === waitlistedCode;
    if (signedIn.ok || signedIn.status >= 500 || waitlisted) {
      await takeBackAttempt(c.env, email);
    }
    if (waitlisted) {
      return failure(
        c,
        403,
        "waitlisted",
        "This address has no account yet, and is now on the Waitlist: creating an account needs an Operator's Admission or an invitation to a Workspace.",
        "Wait for the email that tells you that you can create your account, then sign up again.",
      );
    }
    if (signedIn.status >= 500) {
      return failure(c, 500, "internal_error", "The sign-in failed on our side.", "Try again.");
    }
    if (!signedIn.ok) {
      const tooMany = (await signedIn.clone().text()).includes("TOO_MANY_ATTEMPTS");
      return failure(
        c,
        400,
        tooMany ? "too_many_attempts" : "invalid_code",
        tooMany
          ? "This code was tried too many times and no longer works."
          : "This code is not valid: it is wrong, expired, or was used.",
        "Ask for a new code.",
      );
    }
    // Written on the answer itself: Hono would replace the session cookie with its own.
    await endPreviousSession(c);
    return signedInAnswer(signedIn);
  });

  api.get("/auth/passkey/options", async (c) => {
    // Each ceremony writes to the account store, so it is counted like codes are.
    const network = await c.env.CODE_NETWORK_RATE_LIMIT.limit({
      key: `passkey:${rateLimitKey(callerAddress(c.env, c.req.raw))}`,
    });
    if (!network.success) {
      c.header("Retry-After", "60");
      return failure(
        c,
        429,
        "rate_limited",
        "Too many passkey sign-ins were started from this network.",
        "Wait a minute, then try again.",
      );
    }
    const options = await forward(c, "passkey/generate-authenticate-options", {
      method: "GET",
      cookie: null,
    });
    if (!options.ok) {
      return failure(
        c,
        500,
        "internal_error",
        "The passkey ceremony could not start.",
        "Try again.",
      );
    }
    const answer = new Response(options.body, options);
    answer.headers.set("Cache-Control", "no-store");
    return answer;
  });

  api.post("/auth/passkey/verify", async (c) => {
    const body = await readJson(
      c,
      z.object({ response: z.looseObject({ id: z.string().min(1) }) }),
    );
    const challenge = await passkeyChallenge(c);
    const known =
      body !== undefined && (await c.env.STORES.accounts.passkeys.hasCredential(body.response.id));
    if (body === undefined || !known) {
      await forgetChallenge(c.env, challenge);
      return failure(
        c,
        401,
        "passkey_not_found",
        "This passkey belongs to no account.",
        "Sign in with an emailed code, then add a passkey on this device.",
      );
    }
    const verified = await forward(c, "passkey/verify-authentication", {
      method: "POST",
      body: JSON.stringify({ response: body.response }),
    });
    // The challenge is no longer needed.
    await forgetChallenge(c.env, challenge);
    if (!verified.ok) {
      return failure(
        c,
        401,
        "passkey_refused",
        "The passkey could not be verified.",
        "Try again, or sign in with an emailed code.",
      );
    }
    await endPreviousSession(c);
    return signedInAnswer(verified);
  });

  api.post("/auth/sign-out", async (c) => {
    const expired = await signOut(c);
    const answer = Response.json(
      { signed_out: true },
      { headers: { "Cache-Control": "no-store" } },
    );
    for (const header of expired) {
      answer.headers.append("Set-Cookie", header);
    }
    return answer;
  });

  api.get("/auth/session", async (c) => {
    const found = await signedInOwner(c);
    if (found === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    const { session, setCookies } = found;
    // Better Auth extends a session once a day as it is read; the browser's cookie follows.
    for (const header of setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const owner = session.user;
    const workspace = await personalWorkspace(c.env.STORES.accounts, owner.id);
    // Read here rather than through list-user-passkeys, which leaves out the last use.
    const passkeys = await c.env.STORES.accounts.passkeys.ofOwner(owner.id);
    c.header("Cache-Control", "no-store");
    return c.json({
      owner: { id: owner.id, name: owner.name, email: owner.email },
      personal_workspace: workspace,
      // Whether the website shows them the Operators' pages (ADR-0033); the API checks it again there.
      operator: isOperator(c.env, owner.id),
      signed_in_at: session.session.createdAt.toISOString(),
      // Whether adding or removing a passkey is allowed now (ADR-0012).
      recent_sign_in:
        Date.now() - session.session.createdAt.getTime() <= recentSignInSeconds * 1000,
      passkeys: passkeys.map((passkey) => ({
        id: passkey.id,
        name: passkey.name,
        created_at: passkey.createdAt,
        last_used_at:
          passkey.lastUsedAt === null ? null : new Date(passkey.lastUsedAt).toISOString(),
      })),
    });
  });

  // GET and POST, named rather than `all`, so that the request log names the route.
  for (const path of betterAuthPaths) {
    api.on(["GET", "POST"], `${basePath}/${path}`, (c) => ownerAuth(c.env).handler(c.req.raw));
  }
}

/**
 * The Owner signed in on this browser, with the cookies that extend the
 * session, or `undefined` when nobody is.
 */
export async function currentOwner(c: OwnerRequest): Promise<
  | {
      ownerId: string;
      email: string;
      /** When the Owner signed in, in milliseconds since the epoch. */
      signedInAt: number;
      setCookies: Array<string>;
    }
  | undefined
> {
  const found = await signedInOwner(c);
  return (
    found && {
      ownerId: found.session.user.id,
      email: found.session.user.email.toLowerCase(),
      signedInAt: found.session.session.createdAt.getTime(),
      setCookies: found.setCookies,
    }
  );
}

const SessionAnswer = z
  .object({
    user: z.object({ id: z.string(), name: z.string(), email: z.string() }),
    session: z.object({ createdAt: z.coerce.date() }),
  })
  .nullable();

/** The session this browser's cookie names, if it is live, with the cookies that extend it. */
async function signedInOwner(c: OwnerRequest) {
  if (!cookies(c.req.header("cookie")).has(cookieName(c, "session_token"))) {
    return undefined;
  }
  const answer = await forward(c, "get-session", { method: "GET" });
  const session = SessionAnswer.safeParse(await answer.json());
  return session.success && session.data !== null
    ? { session: session.data, setCookies: answer.headers.getSetCookie() }
    : undefined;
}

/** The `code` of an error that Better Auth answered, if any. */
async function errorCodeOf(response: Response): Promise<string | undefined> {
  const body = z.object({ code: z.string() }).safeParse(
    await response
      .clone()
      .json()
      .catch(() => undefined),
  );
  return body.success ? body.data.code : undefined;
}

/** A sign-in's answer. */
async function signedInAnswer(response: Response): Promise<Response> {
  const body: unknown = await response.json();
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.delete("content-length");
  const owner = z.object({ user: z.object({ id: z.string() }) }).safeParse(body);
  return Response.json(
    { signed_in: true, owner_id: owner.success ? owner.data.user.id : null },
    { status: 200, headers },
  );
}
