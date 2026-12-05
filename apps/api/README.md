# @batzar/api

The API Worker of Batzar: the HTTP API, the MCP server and the identity service, on Cloudflare Workers. See the modules in [`docs/spec.md`](../../docs/spec.md#modules).

Licensed under AGPL-3.0-only (see [`LICENSE.md`](../../LICENSE.md)).

## Run it locally

```bash
pnpm --filter @batzar/api dev
```

`wrangler dev` serves the Worker on <http://localhost:8787>; try `curl localhost:8787/v1/health`. It needs no Cloudflare account.

## Commands

| Command                             | What it does                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| `pnpm --filter @batzar/api dev`     | Starts the Worker locally.                                                                  |
| `pnpm --filter @batzar/api openapi` | Regenerates the OpenAPI document committed in [`packages/openapi`](../../packages/openapi). |
| `pnpm --filter @batzar/api test`    | Runs the tests inside the Workers runtime, with `@cloudflare/vitest-plugin`.                |

## Adding an operation

Every operation follows the pattern of `GET /v1/health` in [`src/routes/health.ts`](src/routes/health.ts):

1. **Route.** Describe it with `createRoute` from `@hono/zod-openapi`: a path under `/v1`, an `operationId` in `resource_verb` form, which becomes the CLI subcommand, request and response schemas in Zod, and `...errorResponses` (the `4XX` and `5XX` ranges; never `default`, which the CLI generator reads as a possible success). Register it with `api.openapi(...)` from `createApi` in [`src/app.ts`](src/app.ts). A request that fails the schema is answered with the single error shape before the handler runs.
2. **Document.** Run `pnpm --filter @batzar/api openapi` and commit `packages/openapi/openapi.json`. A test fails while the committed document differs from what the routes emit, and another fails when the document leaves the shape the CLI generator accepts (ADR-0003): unique `resource_verb` operation identifiers, JSON bodies only, no `anyOf`, no `default` response, and lists named `resource_list` that take `page_token` and `limit` and return `{items, next_page}`.
3. **Test.** Test it through HTTP inside the Workers runtime, as in [`test/health.test.ts`](test/health.test.ts).

## Errors

Every error has one shape: a stable machine `code`, a `message`, and a `hint` that says what to do next. The codes so far are `route_not_found`, `invalid_request`, `malformed_request` and `internal_error` ([`src/errors.ts`](src/errors.ts)).

## Logs

The Worker writes one line per request, with the request identifier, the method, the route pattern and the status, and nothing else: never a body, a header, a path parameter's value or a query string (ADR-0001). [`src/request-log.ts`](src/request-log.ts) is the only module allowed to use `console`; the lint configuration refuses it everywhere else in the API. The request identifier is also returned in the `request-id` header.
