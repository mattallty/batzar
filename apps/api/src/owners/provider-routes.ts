import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Api, ApiEnv } from "../app.ts";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ownerAuth, providerErrorURL, siteOrigin } from "./auth.ts";
import { recentSignInSeconds } from "./policy.ts";
import { isProviderId, offeredProviders, providerIds, providerNames } from "./providers.ts";
import { currentOwner, endPreviousSession, forward } from "./routes.ts";

/**
 * Sign-in with GitHub and Google (ADR-0032), as the website calls it, outside `/v1` and the OpenAPI
 * document, on the website's origin, which forwards `/auth/*` here:
 *
 * - `GET /auth/providers` lists the providers this deployment offers;
 * - `POST /auth/providers/:provider/sign-in` starts a sign-in and answers the provider's address,
 *   to which the browser goes;
 * - `GET /auth/callback/:provider` is where the provider sends the browser back: it signs in and
 *   goes to the page the sign-in started from, or to `/sign-in?error=…`, with one of the codes of
 *   `callbackErrors`;
 * - `GET /auth/account/providers` lists the providers linked to the signed-in Owner's account;
 * - `POST /auth/account/providers/:provider/unlink` unlinks one, after a recent sign-in.
 *
 * A new address follows the Waitlist (ADR-0033) as a code's sign-up does, in `auth.ts`.
 */
type ProviderContext = Context<ApiEnv>;

const SignInRequest = z.object({
  // A path of the website, where the browser goes once signed in: `/` by default. Long enough for
  // the consent screen of an MCP client, whose address holds the client's whole request: a query of
  // 8,192 characters at most (`../identity/oauth/routes.ts`).
  return_to: z
    .string()
    .max(8200)
    .regex(/^\/(?![/\\])[^\s\\]*$/)
    .optional(),
});

/**
 * The codes of a failed sign-in, by Better Auth's: the API's own code is what `/sign-in?error=`
 * carries. Any other is `sign_in_failed`.
 */
const callbackErrors = new Map([
  // An address neither admitted nor invited joined the Waitlist instead (ADR-0033).
  ["waitlisted", "waitlisted"],
  // The provider gave no address it marks verified (`providers.ts`).
  ["email_not_found", "email_not_verified"],
  ["account_not_linked", "email_not_verified"],
  // The sign-in started too long ago, in another browser, or was already used.
  ["state_not_found", "sign_in_expired"],
  ["state_mismatch", "sign_in_expired"],
  ["state_invalid", "sign_in_expired"],
  ["state_security_mismatch", "sign_in_expired"],
  // The person declined at the provider.
  ["access_denied", "sign_in_cancelled"],
]);

/** The request to start a sign-in, or `undefined` when it is not a valid one. */
function parseSignInRequest(text: string): z.infer<typeof SignInRequest> | undefined {
  try {
    const parsed = SignInRequest.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function failure(
  c: ProviderContext,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  hint: string,
) {
  c.header("Cache-Control", "no-store");
  return c.json({ code, message, hint }, status);
}

function notOffered(c: ProviderContext) {
  return failure(
    c,
    404,
    "provider_not_offered",
    "This server does not offer sign-in with that provider.",
    "Read GET /auth/providers for those it offers, or sign in with an emailed code.",
  );
}

/**
 * Where the browser goes back to on the website after a failed sign-in: the sign-in page, with
 * the API's code in place of Better Auth's.
 */
function failedSignIn(c: ProviderContext, betterAuthCode: string | undefined): string {
  const code = callbackErrors.get((betterAuthCode ?? "").toLowerCase()) ?? "sign_in_failed";
  const url = new URL(providerErrorURL(c.env));
  url.searchParams.set("error", code);
  return url.href;
}

/** A redirect, with the cookies Better Auth set or expired on the way. */
function redirect(location: string, setCookies: ReadonlyArray<string>): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const header of setCookies) {
    headers.append("Set-Cookie", header);
  }
  return new Response(null, { status: 302, headers });
}

export function registerProviders(api: Api): void {
  api.get("/auth/providers", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({
      providers: offeredProviders(c.env).map((id) => ({ id, name: providerNames[id] })),
    });
  });

  api.post("/auth/providers/:provider/sign-in", async (c) => {
    const provider = c.req.param("provider");
    if (!isProviderId(provider) || !offeredProviders(c.env).includes(provider)) {
      return notOffered(c);
    }
    if (c.req.header("origin") !== siteOrigin(c.env)) {
      return failure(
        c,
        403,
        "forbidden_origin",
        "This operation answers the website only.",
        "Sign in from the website's sign-in page.",
      );
    }
    // The body is optional; when there is one, it must be valid.
    const text = await c.req.text();
    const body = text.trim() === "" ? {} : parseSignInRequest(text);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        "Send no body, or a JSON object whose field return_to is a path of the website.",
        'For example {"return_to":"/account"}.',
      );
    }
    const started = await forward(c, "sign-in/social", {
      method: "POST",
      body: JSON.stringify({
        provider,
        callbackURL: `${siteOrigin(c.env)}${body.return_to ?? "/"}`,
        errorCallbackURL: providerErrorURL(c.env),
        disableRedirect: true,
      }),
    });
    const url = z.object({ url: z.url() }).safeParse(await started.json().catch(() => undefined));
    if (!started.ok || !url.success) {
      return failure(
        c,
        500,
        "internal_error",
        "The sign-in with this provider could not start.",
        "Try again, or sign in with an emailed code.",
      );
    }
    // The cookie of the sign-in's state, which the callback checks, goes to the browser.
    const answer = Response.json(
      { url: url.data.url },
      { headers: { "Cache-Control": "no-store" } },
    );
    for (const header of started.headers.getSetCookie()) {
      answer.headers.append("Set-Cookie", header);
    }
    return answer;
  });

  api.get("/auth/callback/:provider", async (c) => {
    const provider = c.req.param("provider");
    if (!isProviderId(provider) || !offeredProviders(c.env).includes(provider)) {
      return redirect(failedSignIn(c, undefined), []);
    }
    const answer = await ownerAuth(c.env).handler(c.req.raw);
    const setCookies = answer.headers.getSetCookie();
    const location = answer.headers.get("location");
    if (answer.status < 300 || answer.status >= 400 || location === null) {
      return redirect(failedSignIn(c, undefined), setCookies);
    }
    const target = new URL(location, siteOrigin(c.env));
    const error = target.searchParams.get("error");
    if (error !== null || target.origin !== siteOrigin(c.env)) {
      return redirect(failedSignIn(c, error ?? undefined), setCookies);
    }
    // Signed in: the session this browser held before ends, as after a code.
    await endPreviousSession(c);
    return redirect(target.href, setCookies);
  });

  api.get("/auth/account/providers", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const links = await c.env.STORES.accounts.providerLinks.ofOwner(owner.ownerId, providerIds);
    // A provider linked by two of its accounts is listed once, from its first link.
    const seen = new Set<string>();
    const providers = [];
    for (const link of links) {
      if (isProviderId(link.providerId) && !seen.has(link.providerId)) {
        seen.add(link.providerId);
        providers.push({
          id: link.providerId,
          name: providerNames[link.providerId],
          linked_at: link.linkedAt,
        });
      }
    }
    c.header("Cache-Control", "no-store");
    return c.json({ providers });
  });

  api.post("/auth/account/providers/:provider/unlink", async (c) => {
    if (c.req.header("origin") !== siteOrigin(c.env)) {
      return failure(
        c,
        403,
        "forbidden_origin",
        "This operation answers the website only.",
        "Unlink the provider from the account page of the website.",
      );
    }
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    if (Date.now() - owner.signedInAt > recentSignInSeconds * 1000) {
      return failure(
        c,
        403,
        "recent_sign_in_required",
        `Unlinking a provider needs a sign-in of the last ${String(recentSignInSeconds / 60)} minutes.`,
        "Sign out, sign in again, then unlink the provider.",
      );
    }
    const provider = c.req.param("provider");
    const unlinked =
      isProviderId(provider) &&
      (await c.env.STORES.accounts.providerLinks.unlink(owner.ownerId, provider));
    if (!unlinked) {
      return failure(
        c,
        404,
        "provider_not_linked",
        "Your account has no link to that provider.",
        "Read GET /auth/account/providers for the providers linked to it.",
      );
    }
    c.header("Cache-Control", "no-store");
    return c.json({ unlinked: true });
  });
}
