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

Install Rust as well, with [rustup](https://rustup.rs), even if you do not work on the CLI: the CLI is generated from the OpenAPI document, so a change to the API can break its tests, and `vp run ready` runs them only where Rust is installed. `apps/cli/rust-toolchain.toml` makes rustup install the toolchain they need.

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
2. `vp run lint:changesets`: the rules of [`.changeset/README.md`](.changeset/README.md) that a script can check.
3. `vp run -r typecheck`: `tsc --noEmit` in every package that holds TypeScript, the cross-check ADR-0010 requires while the Vite+ type-checker is in beta.
4. `vp run --filter !@batzar/cli test`: the tests of every TypeScript package.
5. `vp run @batzar/cli#test`: the CLI's tests, `cargo test`. Without Rust they are skipped with a warning.

`vp check --fix` formats the files and applies the safe lint fixes.

The Rust CLI has more checks, run in `apps/cli` with Rust installed: see [`apps/cli`](apps/cli/README.md).

On a pull request, CI runs only what the change can affect. Its `Ready` check runs `vp run ready:ci`, which is `vp run ready` without the CLI's tests. A pull request that changes only Markdown files gets a formatting check, without the type-checks and the tests. The CLI is checked, tested and built on Linux, macOS and Windows only when a pull request touches `apps/cli`, `packages/openapi` or the CLI workflow; the required `CLI` check passes when those jobs are skipped. A push to `main` is always checked in full.

## Working on an issue

Follow [`AGENTS.md`](AGENTS.md#working-on-an-issue), and [`docs/agents/`](docs/agents/) for the issue tracker, its labels and the reviews.

## Deployments

A merge to `main` deploys the API and the website to staging, at `api.staging.batzar.io` and `staging.batzar.io`. A release deploys them to production, at `api.batzar.io` and `batzar.io`. See [`docs/deployment.md`](docs/deployment.md).

## Releases

A change to a released package ships with a changeset, written with `pnpm changeset` as [`.changeset/README.md`](.changeset/README.md) says; a change no reader of a changelog would see carries an empty one. Changesets versions every package, private ones included: merging its version pull request tags the new versions and opens their GitHub Releases, and a release of the CLI gets its binaries. [`docs/releases.md`](docs/releases.md) describes the whole flow.
