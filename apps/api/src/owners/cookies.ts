import type { Env } from "../env.ts";
import { cookiePrefix } from "./auth.ts";
import { authSecret, signedCookieValue } from "./signing.ts";

/** The cookies of Owner sign-in, as a browser sends them. */

/** Cookie values by name, as the browser sent them. */
export function cookies(header: string | undefined): Map<string, string> {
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
export function cookieName(env: Pick<Env, "SITE_ORIGIN">, name: string): string {
  const secure = new URL(env.SITE_ORIGIN).protocol === "https:";
  return `${secure ? "__Secure-" : ""}${cookiePrefix}.${name}`;
}

/**
 * The token of the session cookie a request carries, if its signature is ours: a token that a
 * sign-in gave. Whether the session still lives is for the operation to ask of the store.
 */
export async function signedSessionToken(
  env: Pick<Env, "SITE_ORIGIN" | "AUTH_SECRET">,
  header: string | undefined,
): Promise<string | undefined> {
  const cookie = cookies(header).get(cookieName(env, "session_token"));
  return cookie === undefined ? undefined : signedCookieValue(authSecret(env), cookie);
}
