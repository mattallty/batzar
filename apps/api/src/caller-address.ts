import type { Env } from "./env.ts";
/**
 * The network address of a call, by which the rate limits count calls that carry no token
 * (ADR-0022, "Rate limits"). Cloudflare gives it in `cf-connecting-ip`, which nothing but
 * Cloudflare reaches the API to set. The website, though, calls the API from its own address on
 * behalf of every visitor: it passes on its visitor's address in a header, which the API trusts
 * only on a call that carries the website's secret, `SITE_SECRET`. Without the secret, or where
 * the deployment has none, the header is not heard.
 */

/** The header with which the website passes on its visitor's address (apps/web/src/api.ts). */
export const visitorAddressHeader = "x-batzar-visitor-address";

/** The header that carries the website's secret, which vouches for the visitor's address. */
export const siteSecretHeader = "x-batzar-site-secret";

/** The address that `request` counts under: its visitor's, when the website vouches for it. */
export function callerAddress(env: Pick<Env, "SITE_SECRET">, request: Request): string | undefined {
  const secret = env.SITE_SECRET;
  const visitor = request.headers.get(visitorAddressHeader);
  const given = request.headers.get(siteSecretHeader);
  if (secret !== undefined && secret !== "" && visitor !== null && given !== null) {
    if (sameText(given, secret)) {
      return visitor;
    }
  }
  return request.headers.get("cf-connecting-ip") ?? undefined;
}

/** Whether two texts are the same, in a time that does not tell how much of them matches. */
function sameText(given: string, expected: string): boolean {
  const left = new TextEncoder().encode(given);
  const right = new TextEncoder().encode(expected);
  let difference = left.length ^ right.length;
  for (let index = 0; index < right.length; index++) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}
