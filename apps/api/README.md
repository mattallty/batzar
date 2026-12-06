# @batzar/api

The API Worker of Batzar: the HTTP API, the MCP server and the identity service, on Cloudflare Workers. See the modules in [`docs/spec.md`](../../docs/spec.md#modules).

Licensed under AGPL-3.0-only (see [`LICENSE.md`](../../LICENSE.md)).

## Run it locally

```bash
pnpm --filter @batzar/api dev
```

`wrangler dev` serves the Worker on <http://localhost:8787>; try `curl localhost:8787/v1/health`. It needs no Cloudflare account. Apply the D1 migrations to the local databases first with `pnpm --filter @batzar/api migrate`.

## Commands

| Command                                | What it does                                                                                  |
| -------------------------------------- | --------------------------------------------------------------------------------------------- |
| `pnpm --filter @batzar/api dev`        | Starts the Worker locally.                                                                    |
| `pnpm --filter @batzar/api migrate`    | Applies the D1 migrations to the local databases; `migrate:remote` to the deployed ones.      |
| `pnpm --filter @batzar/api run deploy` | Deploys the Worker to the environment named by `CLOUDFLARE_ENV`. The Deploy workflow runs it. |
| `pnpm --filter @batzar/api types`      | Regenerates `worker-configuration.d.ts` from the bindings in `wrangler.jsonc`.                |
| `pnpm --filter @batzar/api openapi`    | Regenerates the OpenAPI document committed in [`packages/openapi`](../../packages/openapi).   |
| `pnpm --filter @batzar/api test`       | Runs the tests inside the Workers runtime, with `@cloudflare/vitest-plugin`.                  |

## Adding an operation

Every operation follows the pattern of `GET /v1/health` in [`src/routes/health.ts`](src/routes/health.ts):

1. **Route.** Describe it with `createRoute` from `@hono/zod-openapi`: a path under `/v1`, an `operationId` in `resource_verb` form, which becomes the CLI subcommand, request and response schemas in Zod, and `...errorResponses` (the `4XX` and `5XX` ranges; never `default`, which the CLI generator reads as a possible success). Register it with `api.openapi(...)` from `createApi` in [`src/app.ts`](src/app.ts). A request that fails the schema is answered with the single error shape before the handler runs.
2. **Document.** Run `pnpm --filter @batzar/api openapi` and commit `packages/openapi/openapi.json`. A test fails while the committed document differs from what the routes emit, and another fails when the document leaves the shape the CLI generator accepts (ADR-0003): unique `resource_verb` operation identifiers, JSON bodies only, no `anyOf`, no `default` response, and lists named `resource_list` that take `page_token` and `limit` and return `{items, next_page}`.
3. **Test.** Test it through HTTP inside the Workers runtime, as in [`test/health.test.ts`](test/health.test.ts).

## Storage

Data lives in two Regions, `eu` and `us`, each a Cloudflare jurisdiction (ADR-0001):

| Binding                      | What it is                                                                                                 | Migrations                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `ACCOUNTS_EU`, `ACCOUNTS_US` | The account store of each Region, a D1 database in its jurisdiction.                                       | [`migrations/accounts`](migrations/accounts), shared by both      |
| `DIRECTORY`                  | The global Directory: opaque identifiers, their Region, and published identifiers. Never an email address. | [`migrations/directory`](migrations/directory)                    |
| `PROJECTS`                   | The Project objects, SQLite-backed Durable Objects, each in the jurisdiction of its Region (ADR-0002).     | In code, [`src/project/migrations.ts`](src/project/migrations.ts) |

- **Reach a Region through [`src/regions.ts`](src/regions.ts) only.** `regional(env, region)` takes a Region, or an identifier whose Region is known, and returns that Region's account store and Project objects. There is no default Region, and a test fails when another module reads a regional binding. The Directory is reached through [`src/directory.ts`](src/directory.ts), which tells the Region of an identifier.
- **D1 migrations** are applied by `pnpm --filter @batzar/api migrate` to the local databases, and by `pnpm --filter @batzar/api migrate:remote` to the databases of the environment named by `CLOUDFLARE_ENV`, after the deployment that provisions them. The Deploy workflow does that at every deployment, while the new Worker is already live, so a migration must keep the schema usable by the code before it and after it. The tests apply them on their own.
- **Project object migrations** run inside each object on first access, in order and once each.
- **No identifier is committed.** The databases carry no `database_id`: Wrangler provisions each one at the first deployment, in the jurisdiction set in [`wrangler.jsonc`](wrangler.jsonc), and finds it by name afterwards (ADR-0004).
- **Environments.** The top level of [`wrangler.jsonc`](wrangler.jsonc) is the local Worker. `staging` and `production` repeat every binding with database names of their own, and a test checks that they bind the same stores in the same jurisdictions. See [`docs/deployment.md`](../../docs/deployment.md).
- **Jurisdictions locally.** workerd, which runs `pnpm dev` and the tests, does not implement them and throws on `jurisdiction()`. `regional()` falls back to emulation on that exact error only: each Region gets its own object names in one namespace, and nothing is placed anywhere. There is no setting to switch, so a deployed Worker always places objects in their jurisdiction, and the health operation checks that each Region's Project object reports it.
- After changing a binding, run `pnpm --filter @batzar/api types` to regenerate [`worker-configuration.d.ts`](worker-configuration.d.ts).

## Errors

Every error has one shape: a stable machine `code`, a `message`, and a `hint` that says what to do next. The codes so far are `route_not_found`, `invalid_request`, `malformed_request`, `region_unavailable` and `internal_error` ([`src/errors.ts`](src/errors.ts)).

## Logs

The Worker writes one line per request, with the request identifier, the method, the route pattern and the status, and nothing else: never a body, a header, a path parameter's value or a query string (ADR-0001). [`src/request-log.ts`](src/request-log.ts) is the only module allowed to use `console`; the lint configuration refuses it everywhere else in the API. The request identifier is also returned in the `request-id` header. Once deployed, invocation logs and traces are off, so Workers Logs receive these lines and the uncaught exceptions of the runtime only ([`docs/deployment.md`](../../docs/deployment.md#logs)).
