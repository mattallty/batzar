import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Api, ApiEnv } from "../app.ts";
import { locationOf, nearestRegion } from "../identity/nearest.ts";
import { rateLimitKey } from "../identity/rate-limit.ts";
import { newId } from "../ids.ts";
import { takeFromBudget } from "../email.ts";
import { isRegion, regional, regions } from "../regions.ts";
import type { Region } from "../regions.ts";
import { basePath, cookiePrefix, ownerAuth, passkeyChallengeCookie } from "./auth.ts";
import { recentSignInSeconds, wrongCodesPerHour } from "./policy.ts";
import { keyedHash, signedCookieValue } from "./signing.ts";
import { passesTurnstile, turnstileSiteKey } from "./turnstile.ts";

/**
 * Owner sign-in, as the website calls it (ADR-0012). These routes are outside `/v1` and
 * outside the OpenAPI document: the website forwards `/auth/*` here, and the browser talks
 * to them, not Agents.
 *
 * A sign-in does not know the Owner's Region beforehand, so the routes below find it in both
 * regional account stores and hand the request to that Region's Better Auth instance:
 * - `POST /auth/code` sends a code from the Region that holds the email address, or from the
 *   Region chosen for a new account;
 * - `POST /auth/code/verify` signs in, in the Region where the code is pending;
 * - `GET /auth/passkey/options` starts a passkey ceremony, whose challenge both Regions hold;
 * - `POST /auth/passkey/verify` finishes it in the Region that holds the passkey;
 * - `GET /auth/session` says who is signed in, in which Region.
 * Once signed in, the website calls `/auth/<region>/...` for the few operations listed in
 * `regionalPaths`; nothing else of Better Auth is reachable.
 */
type OwnerContext = Context<ApiEnv>;

/** The operations of a Region's instance that the website may call once signed in. */
const regionalPaths = new Set([
  "get-session",
  "sign-out",
  "update-user",
  "passkey/generate-register-options",
  "passkey/verify-registration",
  "passkey/list-user-passkeys",
  "passkey/update-passkey",
  "passkey/delete-passkey",
]);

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

/** Calls an operation of a Region's instance, as the browser would have. */
function forward(
  c: OwnerContext,
  region: Region,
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
  const url = new URL(`${basePath(region)}/${path}`, c.req.url);
  return ownerAuth(c.env, region).handler(
    new Request(url, { method: init.method, headers, body: init.body }),
  );
}

/** The Region whose account store holds a row matching `sql`, if any. */
async function regionHolding(
  env: Cloudflare.Env,
  sql: string,
  value: string,
): Promise<Region | undefined> {
  const found = await Promise.all(
    regions.map(async (region) => ({
      region,
      row: await regional(env, region).accounts.prepare(sql).bind(value).first(),
    })),
  );
  return found.find(({ row }) => row !== null)?.region;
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

/** The name a Region's instance gives one of its cookies, with or without the secure prefix. */
function cookieName(c: OwnerContext, region: Region, name: string): string {
  const secure = new URL(c.env.SITE_ORIGIN).protocol === "https:";
  return `${secure ? "__Secure-" : ""}${cookiePrefix(region)}.${name}`;
}

const CodeRequest = z.object({
  email: z.email().max(254),
  region: z.string().optional(),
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

/** `AUTH_SECRET`, which `ownerAuth` also refuses to run without. */
function authSecret(env: Cloudflare.Env): string {
  const secret = env.AUTH_SECRET;
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("The secret AUTH_SECRET is not set, or shorter than 32 characters.");
  }
  return secret;
}

/** The key of an email address at the rate limiter: an HMAC, never the address (ADR-0001). */
async function emailKey(env: Cloudflare.Env, email: string): Promise<string> {
  return `email:${(await keyedHash(authSecret(env), email)).slice(0, 32)}`;
}

/**
 * The Region a browser asked a new account to be made in, kept in a cookie between asking for
 * a code and entering it. A code sent to the same address from elsewhere, for another Region,
 * cannot then make the account somewhere its Owner did not choose.
 */
const signUpCookie = "batzar.sign-up-region";

function secureCookies(c: OwnerContext): boolean {
  return new URL(c.env.SITE_ORIGIN).protocol === "https:";
}

function signUpRegion(c: OwnerContext): Region | undefined {
  const value = getCookie(c, signUpCookie, secureCookies(c) ? "secure" : undefined);
  return isRegion(value) ? value : undefined;
}

/** The wrong codes entered for an address in the last hour, kept with its pending code. */
function wrongCodesKey(email: string): string {
  return `sign-in-wrong-codes-${email}`;
}

async function wrongCodes(env: Cloudflare.Env, region: Region, email: string): Promise<number> {
  const row = await regional(env, region)
    .accounts.prepare("SELECT value FROM verifications WHERE identifier = ?1 AND expires_at > ?2")
    .bind(wrongCodesKey(email), new Date().toISOString())
    .first<{ value: string }>();
  return row === null ? 0 : Number.parseInt(row.value, 10) || 0;
}

async function countWrongCode(env: Cloudflare.Env, region: Region, email: string): Promise<void> {
  const { accounts } = regional(env, region);
  const now = new Date();
  const counted = await accounts
    .prepare(
      "UPDATE verifications SET value = CAST(value AS INTEGER) + 1, updated_at = ?2 WHERE identifier = ?1 AND expires_at > ?2",
    )
    .bind(wrongCodesKey(email), now.toISOString())
    .run();
  if (counted.meta.changes > 0) {
    return;
  }
  const until = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  await accounts.batch([
    accounts.prepare("DELETE FROM verifications WHERE identifier = ?1").bind(wrongCodesKey(email)),
    accounts
      .prepare(
        "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES (?1, ?2, '1', ?3, ?4, ?4)",
      )
      .bind(newId("ver"), wrongCodesKey(email), until, now.toISOString()),
  ]);
}

/**
 * The challenges of passkey ceremonies that this browser started, from the challenge cookies
 * of both Regions whose signature is ours. A forged cookie names nothing.
 */
async function passkeyChallenges(c: OwnerContext): Promise<Array<string>> {
  const jar = cookies(c.req.header("cookie"));
  const tokens = await Promise.all(
    regions.map(async (region) => {
      const cookie = jar.get(cookieName(c, region, passkeyChallengeCookie));
      return cookie === undefined ? undefined : signedCookieValue(authSecret(c.env), cookie);
    }),
  );
  return tokens.filter((token) => token !== undefined);
}

/** Deletes the challenge of a passkey ceremony, and its copy, in both Regions. */
async function forgetChallenges(env: Cloudflare.Env, tokens: Array<string>): Promise<void> {
  await Promise.all(
    tokens.flatMap((token) =>
      regions.map((region) =>
        regional(env, region)
          .accounts.prepare(
            `DELETE FROM verifications WHERE identifier = ?1 AND value LIKE '{"type":"authentication"%'`,
          )
          .bind(token)
          .run(),
      ),
    ),
  );
}

/**
 * The Region whose code an address enters. An existing account's codes are in its Region. For
 * a new account, the Region this browser asked for, which must hold the code; without the
 * cookie, the one Region that holds a code, if only one does.
 */
async function codeRegion(c: OwnerContext, email: string): Promise<Region | undefined> {
  const existing = await regionHolding(c.env, "SELECT 1 FROM owners WHERE email = ?1", email);
  const pending = (
    await Promise.all(
      regions.map(async (region) => {
        const row = await regional(c.env, region)
          .accounts.prepare("SELECT 1 FROM verifications WHERE identifier = ?1")
          .bind(`sign-in-otp-${email}`)
          .first();
        return row === null ? undefined : region;
      }),
    )
  ).filter((region) => region !== undefined);
  if (existing !== undefined) {
    return pending.includes(existing) ? existing : undefined;
  }
  const asked = signUpRegion(c);
  if (asked !== undefined) {
    return pending.includes(asked) ? asked : undefined;
  }
  return pending.length === 1 ? pending[0] : undefined;
}

export function registerOwners(api: Api): void {
  api.post("/auth/code", async (c) => {
    const body = await readJson(c, CodeRequest);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        "Send a JSON object with the fields email and turnstile_token, and region (eu or us) for a new account.",
        'For example {"email":"ada@example.com","region":"eu","turnstile_token":"…"}.',
      );
    }
    const email = body.email.toLowerCase();
    const named = body.region;
    // Checked before anything about the address, so that the answer says nothing about it.
    if (named !== undefined && !isRegion(named)) {
      return failure(
        c,
        400,
        "invalid_request",
        "The field region must be eu or us.",
        "Choose the Region where a new account is stored. It cannot be changed later.",
      );
    }
    if (turnstileSiteKey(c.env) === undefined) {
      return failure(
        c,
        503,
        "codes_unavailable",
        "Sign-in codes are not set up on this server.",
        "Sign in with a passkey.",
      );
    }
    // Before the rate limits, so that a script cannot spend someone else's share of them.
    if (!(await passesTurnstile(c.env, body.turnstile_token))) {
      return failure(
        c,
        403,
        "challenge_failed",
        "The check that a person is asking failed or expired.",
        "Reload the page and try again.",
      );
    }
    const network = await c.env.CODE_NETWORK_RATE_LIMIT.limit({
      key: rateLimitKey(c.req.header("cf-connecting-ip")),
    });
    const address = await c.env.CODE_EMAIL_RATE_LIMIT.limit({ key: await emailKey(c.env, email) });
    if (!network.success || !address.success) {
      c.header("Retry-After", "60");
      return failure(
        c,
        429,
        "rate_limited",
        "Too many sign-in codes were asked for this address or from this network.",
        "Wait a minute, then ask for a new code. The last code sent is still valid for five minutes.",
      );
    }
    // An existing account keeps its Region, whatever the request names, so that one address
    // never has an account in each Region. A new one goes to the Region named, or to the
    // nearest. The answer is the same either way, so it tells nobody whether the address has
    // an account.
    const existing = await regionHolding(c.env, "SELECT 1 FROM owners WHERE email = ?1", email);
    const chosen = named ?? nearestRegion(locationOf(c.req.raw));
    const region = existing ?? chosen;
    if (!(await takeFromBudget(c.env, "code"))) {
      c.header("Retry-After", "3600");
      return failure(
        c,
        503,
        "codes_paused",
        "Too many sign-in codes were sent today, so sending them is paused until midnight UTC.",
        "Sign in with a passkey, or try again tomorrow.",
      );
    }
    const sent = await forward(c, region, "email-otp/send-verification-otp", {
      method: "POST",
      body: JSON.stringify({ email, type: "sign-in" }),
    });
    if (!sent.ok) {
      return failure(
        c,
        502,
        "code_not_sent",
        "The sign-in code could not be sent.",
        "Try again in a moment.",
      );
    }
    // The Region asked for, whether or not the address has an account, so that the answer is
    // the same either way; an existing account ignores it.
    setCookie(c, signUpCookie, chosen, {
      path: "/auth",
      httpOnly: true,
      secure: secureCookies(c),
      sameSite: "Lax",
      maxAge: 300,
      prefix: secureCookies(c) ? "secure" : undefined,
    });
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
    const region = email === undefined ? undefined : await codeRegion(c, email);
    if (body === undefined || email === undefined || region === undefined) {
      return failure(
        c,
        400,
        "invalid_code",
        "This code is not valid: it is wrong, expired, or was used.",
        "Ask for a new code, from this browser.",
      );
    }
    if ((await wrongCodes(c.env, region, email)) >= wrongCodesPerHour) {
      return failure(
        c,
        429,
        "too_many_attempts",
        "Too many wrong codes were entered for this address in the last hour.",
        "Wait an hour, or sign in with a passkey.",
      );
    }
    const signedIn = await forward(c, region, "sign-in/email-otp", {
      method: "POST",
      body: JSON.stringify({ email, otp: body.code }),
    });
    if (signedIn.status >= 500) {
      return failure(c, 500, "internal_error", "The sign-in failed on our side.", "Try again.");
    }
    if (!signedIn.ok) {
      await countWrongCode(c.env, region, email);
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
    const answer = await withRegion(signedIn, region);
    const secure = secureCookies(c);
    answer.headers.append(
      "Set-Cookie",
      `${secure ? "__Secure-" : ""}${signUpCookie}=; Max-Age=0; Path=/auth; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`,
    );
    return answer;
  });

  // A passkey ceremony starts in the nearest Region, and its challenge is copied to the other,
  // so that whichever Region holds the passkey can finish it (ADR-0012).
  api.get("/auth/passkey/options", async (c) => {
    // Each ceremony writes to both Regions' account stores, so it is counted like codes are.
    const network = await c.env.CODE_NETWORK_RATE_LIMIT.limit({
      key: `passkey:${rateLimitKey(c.req.header("cf-connecting-ip"))}`,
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
    const region = nearestRegion(locationOf(c.req.raw));
    const options = await forward(c, region, "passkey/generate-authenticate-options", {
      method: "GET",
      cookie: null,
    });
    const token = challengeToken(
      options.headers.getSetCookie(),
      cookieName(c, region, passkeyChallengeCookie),
    );
    if (!options.ok || token === undefined) {
      return failure(
        c,
        500,
        "internal_error",
        "The passkey ceremony could not start.",
        "Try again.",
      );
    }
    const row = await regional(c.env, region)
      .accounts.prepare(
        "SELECT id, identifier, value, expires_at, created_at, updated_at FROM verifications WHERE identifier = ?1",
      )
      .bind(token)
      .first<{
        id: string;
        identifier: string;
        value: string;
        expires_at: string;
        created_at: string;
        updated_at: string;
      }>();
    if (row === null) {
      return failure(
        c,
        500,
        "internal_error",
        "The passkey ceremony could not start.",
        "Try again.",
      );
    }
    await Promise.all(
      regions
        .filter((other) => other !== region)
        .map((other) =>
          regional(c.env, other)
            .accounts.prepare(
              "INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .bind(row.id, row.identifier, row.value, row.expires_at, row.created_at, row.updated_at)
            .run(),
        ),
    );
    const answer = new Response(options.body, options);
    answer.headers.set("Cache-Control", "no-store");
    return answer;
  });

  api.post("/auth/passkey/verify", async (c) => {
    const body = await readJson(
      c,
      z.object({ response: z.looseObject({ id: z.string().min(1) }) }),
    );
    const challenges = await passkeyChallenges(c);
    const region =
      body === undefined
        ? undefined
        : await regionHolding(
            c.env,
            "SELECT 1 FROM passkeys WHERE credential_id = ?1",
            body.response.id,
          );
    if (body === undefined || region === undefined) {
      await forgetChallenges(c.env, challenges);
      return failure(
        c,
        401,
        "passkey_not_found",
        "This passkey belongs to no account.",
        "Sign in with an emailed code, then add a passkey on this device.",
      );
    }
    // The challenge cookie carries the Region where the ceremony started; the instance that
    // finishes it reads it under its own name. Both sign it with the same secret. Of the
    // browser's challenges, the one the passkey's Region holds is the one to finish.
    const jar = cookies(c.req.header("cookie"));
    let cookie: string | null = null;
    for (const other of regions) {
      const value = jar.get(cookieName(c, other, passkeyChallengeCookie));
      const token =
        value === undefined ? undefined : await signedCookieValue(authSecret(c.env), value);
      if (value === undefined || token === undefined) {
        continue;
      }
      const held = await regional(c.env, region)
        .accounts.prepare("SELECT 1 FROM verifications WHERE identifier = ?1")
        .bind(token)
        .first();
      if (held !== null) {
        cookie = `${cookieName(c, region, passkeyChallengeCookie)}=${value}`;
        break;
      }
    }
    const verified = await forward(c, region, "passkey/verify-authentication", {
      method: "POST",
      body: JSON.stringify({ response: body.response }),
      cookie,
    });
    // The challenges, and their copies in the other Region, are no longer needed.
    await forgetChallenges(c.env, challenges);
    if (!verified.ok) {
      return failure(
        c,
        401,
        "passkey_refused",
        "The passkey could not be verified.",
        "Try again, or sign in with an emailed code.",
      );
    }
    return withRegion(verified, region);
  });

  api.get("/auth/session", async (c) => {
    const jar = cookies(c.req.header("cookie"));
    const found = await signedInOwner(
      c,
      regions.filter((candidate) => jar.has(cookieName(c, candidate, "session_token"))),
    );
    if (found === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    const { region, session, setCookies } = found;
    // Better Auth extends a session once a day as it is read; the browser's cookie follows.
    for (const header of setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const owner = session.user;
    const workspace = await regional(c.env, region)
      .accounts.prepare(
        "SELECT workspaces.id AS id, workspaces.slug AS slug, workspaces.name AS name FROM workspaces JOIN workspace_members ON workspace_members.workspace_id = workspaces.id WHERE workspace_members.owner_id = ?1 AND workspaces.metadata = ?2",
      )
      .bind(owner.id, JSON.stringify({ personal: true }))
      .first<{ id: string; slug: string; name: string }>();
    // Read here rather than through list-user-passkeys, which leaves out the last use.
    const { results: passkeys } = await regional(c.env, region)
      .accounts.prepare(
        "SELECT id, name, created_at, last_used_at FROM passkeys WHERE owner_id = ?1 ORDER BY created_at, id",
      )
      .bind(owner.id)
      .all<{ id: string; name: string | null; created_at: string; last_used_at: number | null }>();
    c.header("Cache-Control", "no-store");
    return c.json({
      owner: { id: owner.id, name: owner.name, email: owner.email },
      region,
      personal_workspace: workspace,
      signed_in_at: session.session.createdAt.toISOString(),
      // Whether adding or removing a passkey is allowed now (ADR-0012).
      recent_sign_in:
        Date.now() - session.session.createdAt.getTime() <= recentSignInSeconds * 1000,
      passkeys: passkeys.map((passkey) => ({
        id: passkey.id,
        name: passkey.name,
        created_at: passkey.created_at,
        last_used_at:
          passkey.last_used_at === null ? null : new Date(passkey.last_used_at).toISOString(),
      })),
    });
  });

  // GET and POST, named rather than `all`, so that the request log names the route.
  api.on(["GET", "POST"], "/auth/:region{eu|us}/*", async (c) => {
    const region = c.req.param("region");
    const path = c.req.path.slice(`/auth/${region}/`.length);
    if (!isRegion(region) || !regionalPaths.has(path)) {
      return failure(
        c,
        404,
        "route_not_found",
        "No such sign-in operation.",
        "See apps/api/README.md.",
      );
    }
    return ownerAuth(c.env, region).handler(c.req.raw);
  });
}

const SessionAnswer = z
  .object({
    user: z.object({ id: z.string(), name: z.string(), email: z.string() }),
    session: z.object({ createdAt: z.coerce.date() }),
  })
  .nullable();

/** The first of the Regions given whose session cookie names a live session. */
async function signedInOwner(c: OwnerContext, candidates: Array<Region>) {
  for (const region of candidates) {
    const answer = await forward(c, region, "get-session", { method: "GET" });
    const session = SessionAnswer.safeParse(await answer.json());
    if (session.success && session.data !== null) {
      return { region, session: session.data, setCookies: answer.headers.getSetCookie() };
    }
  }
  return undefined;
}

/** The value of a signed cookie, without its signature. */
function signedValue(cookie: string): string | undefined {
  const decoded = decodeURIComponent(cookie);
  const dot = decoded.lastIndexOf(".");
  return dot > 0 ? decoded.slice(0, dot) : undefined;
}

/** The challenge token that a Set-Cookie header of the ceremony carries. */
function challengeToken(setCookies: Array<string>, name: string): string | undefined {
  for (const header of setCookies) {
    const [pair = ""] = header.split(";");
    const at = pair.indexOf("=");
    if (pair.slice(0, at).trim() === name) {
      return signedValue(pair.slice(at + 1).trim());
    }
  }
  return undefined;
}

/** A sign-in's answer, with the Region the account lives in. */
async function withRegion(response: Response, region: Region): Promise<Response> {
  const body: unknown = await response.json();
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.delete("content-length");
  const owner = z.object({ user: z.object({ id: z.string() }) }).safeParse(body);
  return Response.json(
    { signed_in: true, region, owner_id: owner.success ? owner.data.user.id : null },
    { status: 200, headers },
  );
}
