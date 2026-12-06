# @batzar/web

The website of Batzar, an Astro site on Cloudflare Workers. See the website sections in [`docs/spec.md`](../../docs/spec.md#website).

For now it serves a placeholder home page with one React island, and refuses indexing. Licensed under AGPL-3.0-only (see [`LICENSE.md`](../../LICENSE.md)).

## Tasks

Run them from this directory with `vp run <task>`, or `pnpm <task>`. Astro keeps its own CLI (ADR-0010).

| Task        | What it does                                                                               |
| ----------- | ------------------------------------------------------------------------------------------ |
| `dev`       | Serves the site locally in workerd, with hot reload                                        |
| `build`     | Builds the Worker and the static files into `dist/`                                        |
| `preview`   | Builds the site, then serves the build in workerd                                          |
| `test`      | Builds the site and requests it in workerd, as deployed                                    |
| `typecheck` | Type-checks the `.astro` files with TypeScript 7.1 and the rest with `tsc`                 |
| `types`     | Regenerates `worker-configuration.d.ts` after a change to `wrangler.jsonc`                 |
| `deploy`    | Deploys the build; the Deploy workflow runs it after a build for the same `CLOUDFLARE_ENV` |

## Layout

- `src/pages/`: the routes. Pages are static unless they say `prerender = false`.
- `src/components/`: React components, rendered as islands where a page asks for one.
- `src/worker.ts`: the Worker entrypoint, Astro's handler wrapped with the indexing policy.
- `integrations/`: Astro integrations that run at build time, in Node.js.
- Logic lives in `.ts` and `.tsx` modules, so that little depends on the experimental type-checking of `.astro` files (ADR-0010).

## Indexing

The site refuses indexing until the public launch: every response carries `X-Robots-Tag: noindex, nofollow`, and `/robots.txt` disallows every path. The `INDEXING` variable in `wrangler.jsonc` lifts both when set to `allowed`; any other value keeps the refusal.

Static files are served without running the Worker, so they get the header from a `_headers` rule that the build writes from the same variable. Changing `INDEXING` therefore takes a new build and deployment, not only a change of the variable in the dashboard.

Each deployed environment sets `INDEXING` in its own section of `wrangler.jsonc`, since variables are not inherited. Staging keeps `refused` for good; production gets `allowed` at the public launch. See [`docs/deployment.md`](../../docs/deployment.md).
