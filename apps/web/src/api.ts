/**
 * The API, as the website asks it on the server side: at the address `API_ORIGIN` names, so that
 * the website follows the API wherever it runs (ADR-0022). A request built on the website's own
 * address goes to the same path and query at the API, with its method, headers, body and
 * redirect mode: `/auth/*` reaches the API as it came, and a redirect the API answers comes back
 * to the browser.
 *
 * Every call goes out from the website's own address, so the website passes on its visitor's, with
 * its secret, for the API to count the visitor's calls rather than the website's (ADR-0022).
 */
export interface Api {
  fetch(request: Request): Promise<Response>;
}

/** What the website is configured with to reach the API. */
export interface ApiSettings {
  /** The API's address, `API_ORIGIN` of `wrangler.jsonc`. */
  readonly API_ORIGIN: string;
  /**
   * A service token of Cloudflare Access, which stands in front of staging (docs/deployment.md):
   * Worker secrets that the Deploy workflow gives the staging website only.
   */
  readonly API_ACCESS_CLIENT_ID?: string;
  readonly API_ACCESS_CLIENT_SECRET?: string;
  /**
   * The secret with which the API trusts the visitor's address the website passes on: a Worker
   * secret, the same as the API's `SITE_SECRET`. Unset, the website passes on no address.
   */
  readonly SITE_SECRET?: string;
}

/** The headers of the visitor's address and of the secret that vouches for it (the API's src/caller-address.ts). */
export const visitorAddressHeader = "x-batzar-visitor-address";
export const siteSecretHeader = "x-batzar-site-secret";

/**
 * The API, as the website is configured to reach it, for the visitor whose request the website
 * answers: Cloudflare gives the visitor's address in its `cf-connecting-ip` header.
 */
export function apiOf(settings: ApiSettings, visitor: Request): Api {
  const {
    API_ACCESS_CLIENT_ID: id,
    API_ACCESS_CLIENT_SECRET: secret,
    SITE_SECRET: site,
  } = settings;
  const access = id !== undefined && id !== "" && secret !== undefined && secret !== "";
  const address = visitor.headers.get("cf-connecting-ip");
  return apiAt(settings.API_ORIGIN, {
    token: access ? { id, secret } : undefined,
    visitor:
      site !== undefined && site !== "" && address !== null ? { address, secret: site } : undefined,
  });
}

/** How the website calls the API: through Access with `token`, for `visitor`, if given. */
export interface Caller {
  readonly token?: { id: string; secret: string } | undefined;
  readonly visitor?: { address: string; secret: string } | undefined;
}

/** The API at `origin`, such as `https://api.batzar.io`, called as `caller` says. */
export function apiAt(origin: string, { token, visitor }: Caller = {}): Api {
  const base = new URL(origin);
  return {
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const headers = new Headers(request.headers);
      // The address the request is sent to names the API: the website's own goes.
      headers.delete("host");
      // Only the website says who its visitor is: a browser that sends these headers is not heard.
      headers.delete(visitorAddressHeader);
      headers.delete(siteSecretHeader);
      if (visitor !== undefined) {
        headers.set(visitorAddressHeader, visitor.address);
        headers.set(siteSecretHeader, visitor.secret);
      }
      if (token !== undefined) {
        headers.set("cf-access-client-id", token.id);
        headers.set("cf-access-client-secret", token.secret);
      }
      const init: RequestInit = { method: request.method, headers, redirect: request.redirect };
      // A form or a JSON body, read whole: a stream would need options that only some runtimes know.
      if (request.method !== "GET" && request.method !== "HEAD") {
        init.body = await request.arrayBuffer();
      }
      return fetch(new Request(new URL(`${pathname}${search}`, base), init));
    },
  };
}
