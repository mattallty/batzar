/**
 * The API, as the website asks it on the server side: at the address `API_ORIGIN` names, so that
 * the website follows the API wherever it runs (ADR-0022). A request built on the website's own
 * address goes to the same path and query at the API, with its method, headers, body and
 * redirect mode: `/auth/*` reaches the API as it came, and a redirect the API answers comes back
 * to the browser.
 */
export interface Api {
  fetch(request: Request): Promise<Response>;
}

/** The API at the address the website is configured with, `API_ORIGIN` of `wrangler.jsonc`. */
export function apiOf(env: { readonly API_ORIGIN: string }): Api {
  return apiAt(env.API_ORIGIN);
}

/** The API at `origin`, such as `https://api.batzar.io`. */
export function apiAt(origin: string): Api {
  const base = new URL(origin);
  return {
    fetch(request) {
      const { pathname, search } = new URL(request.url);
      const headers = new Headers(request.headers);
      // The address the request is sent to names the API: the website's own goes.
      headers.delete("host");
      const init: RequestInit = { method: request.method, headers, redirect: request.redirect };
      if (request.method !== "GET" && request.method !== "HEAD") {
        init.body = request.body;
      }
      return fetch(new Request(new URL(`${pathname}${search}`, base), init));
    },
  };
}
