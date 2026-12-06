import { z } from "@hono/zod-openapi";

/**
 * Turnstile, Cloudflare's challenge, in front of every sign-in code: a code costs an email from
 * the day's quota, so a script must not be able to ask for them by the thousand (ADR-0012).
 * The website shows the widget with the site key; the API checks its token with the secret key.
 */

const siteverify = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** What the website needs to show the widget, or `undefined` when Turnstile is not set up. */
export function turnstileSiteKey(env: Cloudflare.Env): string | undefined {
  const key = env.TURNSTILE_SITE_KEY;
  const secret = env.TURNSTILE_SECRET_KEY;
  return key === undefined || key === "" || secret === undefined || secret === "" ? undefined : key;
}

const Verdict = z.object({ success: z.boolean() });

/**
 * Whether Cloudflare accepts a token of the widget. The network address of the request is not
 * sent: the token is enough, and the address stays with the rate limiter only (ADR-0001).
 */
export async function passesTurnstile(env: Cloudflare.Env, token: string): Promise<boolean> {
  const secret = env.TURNSTILE_SECRET_KEY;
  if (secret === undefined || secret === "") {
    return false;
  }
  const response = await fetch(siteverify, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret, response: token }),
  });
  if (!response.ok) {
    throw new Error(`Turnstile answered ${response.status}.`);
  }
  const verdict = Verdict.safeParse(await response.json());
  return verdict.success && verdict.data.success;
}
