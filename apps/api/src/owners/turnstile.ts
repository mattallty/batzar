import { z } from "@hono/zod-openapi";
import { emailCap } from "../email.ts";
import type { Env } from "../env.ts";

/**
 * Turnstile, Cloudflare's challenge, in front of every sign-in code: a code costs an email from
 * the day's quota, so a script must not be able to ask for them by the thousand (ADR-0012).
 * The website shows the widget with the site key; the API checks its token with the secret key.
 */

const siteverify = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * The action each page gives the widget, checked with the token, so that a token solved for one
 * cannot be spent on the other: the sign-in page asking for a code, and the Waitlist's form
 * (ADR-0033).
 */
export const turnstileActions = { code: "sign-in-code", waitlist: "waitlist" } as const;

/** What a token of the widget is spent on. */
export type TurnstilePurpose = keyof typeof turnstileActions;

/** Cloudflare's Turnstile test keys, site and secret, which pass (or fail) every check. */
const testKey = /^[1-3]x0+[A-F]{2}$/;

/** Whether a deployment's keys are Cloudflare's test keys, allowed where no email goes out. */
function usesTestKeys(env: Env): boolean {
  return testKey.test(env.TURNSTILE_SECRET_KEY ?? "") || testKey.test(env.TURNSTILE_SITE_KEY ?? "");
}

/**
 * The site key the website shows the widget with, or `undefined` when codes cannot be sent:
 * a key is missing, the test keys are set where email really goes out, or the email cap is not
 * set.
 */
export function turnstileSiteKey(env: Env): string | undefined {
  const key = env.TURNSTILE_SITE_KEY;
  const secret = env.TURNSTILE_SECRET_KEY;
  if (key === undefined || key === "" || secret === undefined || secret === "") {
    return undefined;
  }
  if (env.EMAIL_DELIVERY === "send" && usesTestKeys(env)) {
    return undefined;
  }
  return emailCap(env) === undefined ? undefined : key;
}

const Verdict = z.object({
  success: z.boolean(),
  hostname: z.string().optional(),
  action: z.string().optional(),
});

/**
 * Cloudflare's verdict on a token of the widget: `passed`, `failed`, or `unavailable` when
 * Cloudflare does not answer in time. The network address of the request is not sent: the token
 * is enough, and the address stays with the rate limiter only (ADR-0001). The token must come
 * from the website's hostname and the action of its page; the test keys answer for any hostname.
 */
export async function checkTurnstile(
  env: Env,
  token: string,
  purpose: TurnstilePurpose,
): Promise<"passed" | "failed" | "unavailable"> {
  const secret = env.TURNSTILE_SECRET_KEY;
  if (secret === undefined || secret === "") {
    return "unavailable";
  }
  let answer: unknown;
  try {
    const response = await fetch(siteverify, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret, response: token }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      return "unavailable";
    }
    answer = await response.json();
  } catch {
    return "unavailable";
  }
  const verdict = Verdict.safeParse(answer);
  if (!verdict.success || !verdict.data.success) {
    return "failed";
  }
  if (usesTestKeys(env)) {
    return "passed";
  }
  const { hostname, action } = verdict.data;
  return hostname === new URL(env.SITE_ORIGIN).hostname && action === turnstileActions[purpose]
    ? "passed"
    : "failed";
}
