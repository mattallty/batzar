# @batzar/openapi

The OpenAPI 3.0 document of the Batzar HTTP API, in [`openapi.json`](openapi.json). `@batzar/api` generates it from its routes and it is committed here; `@batzar/cli` is generated from it (ADR-0003).

Do not edit `openapi.json` by hand. Regenerate it after changing a route:

```bash
pnpm --filter @batzar/api openapi
```

The API's tests fail while the committed document differs from what the routes emit, or when it leaves the shape the CLI generator accepts.

It lives in its own package because its licence differs from the API's: the document is under Apache-2.0, the API under AGPL-3.0-only (see [`LICENSE.md`](../../LICENSE.md)).
