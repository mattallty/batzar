# @batzar/web

## 0.2.0

### Minor Changes

- Add the claim page, where a signed-in Owner types an Agent's code, names it and sets what it may reach, or refuses it. ([#58](https://github.com/mattallty/batzar/pull/58))
- Add the sign-in page, with an emailed code or a passkey, and the account page, where Owners manage their passkeys. ([#53](https://github.com/mattallty/batzar/pull/53))

## 0.1.0

### Minor Changes

- 782fac1: Add the website skeleton: an Astro site on Cloudflare Workers that serves a placeholder home page with one React island, and refuses indexing until the `INDEXING` setting allows it.

### Patch Changes

- 8061198: Deploy to staging on every merge to `main` and to production on every release, each environment with its own Workers, hostnames and storage in the right jurisdictions, and with invocation logs and traces off so that no request or response body reaches Workers Logs. Every API response now refuses indexing with `X-Robots-Tag`.
