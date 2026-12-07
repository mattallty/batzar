import { exports } from "cloudflare:workers";
import { z } from "zod";

// The Session that an Agent's calls name, opened and kept as the CLI does (ADR-0007, ADR-0013).

const api = "https://api.batzar.test";

const sessions = new Map<string, Promise<string>>();

/**
 * A Session of the Agent whose access token is `token`, opened at its first call and kept, as the
 * CLI keeps one. `fetcher` sends the request that opens it, when the API is not the default one.
 */
export function sessionFor(
  token: string,
  fetcher: (path: string, init: RequestInit) => Promise<Response> = (path, init) =>
    exports.default.fetch(`${api}${path}`, init),
): Promise<string> {
  let session = sessions.get(token);
  if (session === undefined) {
    session = fetcher("/v1/sessions", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }).then(async (response) => {
      // A token the API refuses opens no Session; the call that needed one is refused for the
      // token first, which is what such a test checks.
      if (response.status !== 201) {
        sessions.delete(token);
        return "";
      }
      return z.object({ id: z.string() }).parse(await response.json()).id;
    });
    sessions.set(token, session);
  }
  return session;
}
