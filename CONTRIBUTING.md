# Contributing

This document is for whoever works on Batzar itself. [`README.md`](README.md) says what Batzar is; [`AGENTS.md`](AGENTS.md) holds the conventions every change follows, for people and agents alike.

Read these before writing code:

- [`docs/spec.md`](docs/spec.md): what v1 does and how it is built.
- [`docs/roadmap.md`](docs/roadmap.md): the milestones and their slices.
- [`GLOSSARY.md`](GLOSSARY.md): the vocabulary used everywhere, in code, tests and messages.
- [`docs/adr/`](docs/adr/): the decisions that are hard to reverse.

## Monorepo

A pnpm workspace driven by [Vite+](https://viteplus.dev) on TypeScript 7 (ADR-0010).

| Package           | Directory          | What it is                                              |
| ----------------- | ------------------ | ------------------------------------------------------- |
| `@batzar/api`     | `apps/api`         | The API Worker: HTTP API, MCP server, identity service  |
| `@batzar/web`     | `apps/web`         | The website                                             |
| `@batzar/cli`     | `apps/cli`         | The `batzar` command line, in Rust                      |
| `@batzar/openapi` | `packages/openapi` | The OpenAPI document the API emits and the CLI consumes |

Shared TypeScript packages go in `packages/`. Each app has its own README: [`apps/api`](apps/api/README.md), [`apps/web`](apps/web/README.md), [`apps/cli`](apps/cli/README.md).

## Install

You need Node.js 26, at the version in [`.node-version`](.node-version), and pnpm. pnpm switches itself to the version that `packageManager` in `package.json` names.

```bash
pnpm install
```

## Run the API locally

```bash
pnpm --filter @batzar/api dev
```

The Worker answers on <http://localhost:8787>, for instance at `/v1/health`. See [`apps/api`](apps/api/README.md) for its other commands and for how to add an operation.

## Check everything

One command checks formatting, lints, type-checks and tests every package, and stops at the first failure:

```bash
vp run ready
```

It needs the [global `vp` CLI](https://viteplus.dev/guide/). Without it, `pnpm ready` does the same. It runs, in order:

1. `vp check`: formatting with Oxfmt, lint with Oxlint, and type-checking with the Vite+ type-checker.
2. `vp run -r typecheck`: `tsc --noEmit` in every package that holds TypeScript, the cross-check ADR-0010 requires while the Vite+ type-checker is in beta.
3. `vp run -r test`: the tests of every package.

`vp check --fix` formats the files and applies the safe lint fixes.

The Rust CLI has its own checks, run in `apps/cli` with Rust installed: see [`apps/cli`](apps/cli/README.md).

## Working on an issue

The work is cut into GitHub issues, grouped by milestone. Pick one that is ready, read what it references, and open one pull request that closes it, green before review. [`AGENTS.md`](AGENTS.md#working-on-an-issue) gives the steps, and [`docs/agents/`](docs/agents/) how the issue tracker, its labels and the reviews work.

## Deployments

A merge to `main` deploys the API and the website to staging, at `api.staging.batzar.io` and `staging.batzar.io`. A release deploys them to production, at `api.batzar.io` and `batzar.io`. See [`docs/deployment.md`](docs/deployment.md).

## Releases

A change to a package ships with a changeset, written with `pnpm changeset` as [`.changeset/README.md`](.changeset/README.md) says. Changesets versions every package, private ones included: merging its version pull request tags the new versions and opens their GitHub Releases, and a release of the CLI gets its binaries. [`docs/releases.md`](docs/releases.md) describes the whole flow.
