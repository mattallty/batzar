import { z } from "zod";
import type { Api } from "../api.ts";
import { ApiFailure } from "./failure.ts";

/**
 * What the API's `GET /auth/session` says about the signed-in Owner, as the account page shows
 * it.
 */
export const AccountSession = z.object({
  owner: z.object({ id: z.string(), name: z.string(), email: z.string() }),
  personal_workspace: z.object({ id: z.string(), slug: z.string(), name: z.string() }).nullable(),
  /**
   * Whether the Owner is an Operator (ADR-0033), who sees the Operators' pages in the sidebar. An
   * API deployed before it said so has none.
   */
  operator: z.boolean().default(false),
  signed_in_at: z.string(),
  recent_sign_in: z.boolean(),
  passkeys: z.array(
    z.object({
      id: z.string(),
      name: z.string().nullable(),
      created_at: z.string(),
      last_used_at: z.string().nullable(),
    }),
  ),
});

export type AccountSession = z.infer<typeof AccountSession>;

// The session cookie, with the `__Secure-` prefix it carries over https.
const sessionCookie = /(?:^|;\s*)(?:__Secure-)?batzar\.session_token=/;

type SignedIn = { session: AccountSession; setCookies: Array<string> };

// What the API answered for each request of the website: the page and its layout both ask, and
// the API is asked once.
const sessions = new WeakMap<Request, Promise<SignedIn | undefined>>();

/**
 * The signed-in Owner of a request to the website, asked of the API, or `undefined` when
 * nobody is signed in. A request without a session cookie does not reach the API. The cookies
 * the API sets, when it extends the session, go back to the browser with the page. The
 * page and its layout share one answer for the same request.
 */
export function readSession(api: Api, request: Request): Promise<SignedIn | undefined> {
  const known = sessions.get(request);
  if (known !== undefined) {
    return known;
  }
  const asked = askSession(api, request);
  sessions.set(request, asked);
  return asked;
}

async function askSession(api: Api, request: Request): Promise<SignedIn | undefined> {
  const cookie = request.headers.get("cookie") ?? "";
  if (!sessionCookie.test(cookie)) {
    return undefined;
  }
  const response = await api.fetch(
    new Request(new URL("/auth/session", request.url), { headers: { cookie } }),
  );
  if (response.status === 401) {
    return undefined;
  }
  if (!response.ok) {
    throw new ApiFailure(response, "GET /auth/session");
  }
  return {
    session: AccountSession.parse(await response.json()),
    setCookies: response.headers.getSetCookie(),
  };
}

/**
 * Sets the headers of a page of the signed-in area: the cookies that extend the session, no
 * caching, and a refusal of indexing that holds even once the site opens to search engines.
 */
export function signedInHeaders(headers: Headers, setCookies: ReadonlyArray<string>): void {
  for (const cookie of setCookies) {
    headers.append("Set-Cookie", cookie);
  }
  headers.set("Cache-Control", "no-store");
  headers.set("X-Robots-Tag", "noindex, nofollow");
}
