# @batzar/web

## 0.1.0

### Minor Changes

- 782fac1: Add the website skeleton: an Astro site on Cloudflare Workers that serves a placeholder home page with one React island, and refuses indexing until the `INDEXING` setting allows it.

### Patch Changes

- 8061198: Deploy to staging on every merge to `main` and to production on every release, each environment with its own Workers, hostnames and storage in the right jurisdictions, and with invocation logs and traces off so that no request or response body reaches Workers Logs. Every API response now refuses indexing with `X-Robots-Tag`.
