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
 * The value of the session cookie a request carries, if its signature is ours. That alone does not
 * make it a session: we sign the value of every cookie of sign-in alike, not its name, and a session
 * that ended keeps its signature. `readLiveSession` tells, once an operation has asked the store.
 */
export async function signedSessionCookie(
  env: Pick<Env, "SITE_ORIGIN" | "AUTH_SECRET">,
  header: string | undefined,
): Promise<string | undefined> {
  const cookie = cookies(header).get(cookieName(env, "session_token"));
  return cookie === undefined ? undefined : signedCookieValue(authSecret(env), cookie);
}

const live = new WeakSet<Request>();

/** Notes that the store holds, live, the session whose cookie `request` carries. */
export function noteLiveSession(request: Request): void {
  live.add(request);
}

/** Whether an operation found live the session whose cookie `request` carries. */
export function readLiveSession(request: Request): boolean {
  return live.has(request);
}
