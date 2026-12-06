# @batzar/cli

The `batzar` command line, a Rust binary generated from the OpenAPI document with [progenitor](https://github.com/oxidecomputer/progenitor) (ADR-0003). It will ship the skill files that teach agents the working loop.

Licensed under Apache-2.0 (see [`LICENSE.md`](../../LICENSE.md)).

## Install it

```bash
gh api repos/mattallty/batzar/contents/apps/cli/install.sh -H "Accept: application/vnd.github.raw" | sh
```

`install.sh` (macOS, Linux) and `install.ps1` (Windows) download the binary of the latest release through the GitHub CLI, while the repository is private, and check its checksum. See [`docs/releases.md`](../../docs/releases.md#install-the-cli).

## Use it

```bash
cargo run -- health get                 # status: ok
cargo run -- health get --json          # {"status":"ok"}
cargo run -- health get --api-url http://localhost:8787
```

| Option            | What it does                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `--api-url <URL>` | Address of the API. Defaults to `https://api.batzar.io`; `BATZAR_API_URL` sets it too.     |
| `--json`          | Prints the JSON body of the response instead of a readable summary, and a failure as JSON. |
| `--version`       | Prints the version.                                                                        |

Each operation of the API is a command named after its `resource_verb` identifier: `health_get` is `batzar health get`, and a future `task_lease_take` would be `batzar task-lease take`.

Output shows the response body as the API sent it, so a field added to the API after this CLI was built still appears. The result goes to standard output. A failed call goes to standard error, with the error's machine code, message and hint (as the JSON the API sent, with `--json`), and exits with 1. A usage error exits with 2. Besides the codes of the API, the CLI uses `invalid_api_url` when the address is not an absolute http or https URL, `api_unreachable` when the API cannot be reached, and `unexpected_response` when it answers something that is not the error shape.

## Layout

| Path             | Written by             | What it holds                                                    |
| ---------------- | ---------------------- | ---------------------------------------------------------------- |
| `src/generated/` | `cargo xtask generate` | The client and the clap commands, one per operation. Never edit. |
| `src/main.rs`    | hand                   | Global options and the naming of commands                        |
| `src/output.rs`  | hand                   | Readable and JSON output, and how failures are printed           |
| `xtask/`         | hand                   | The generator task and the version copy                          |
| `tests/`         | hand                   | The binary run against a stand-in for the API                    |

Regeneration rewrites `src/generated/` as a whole and touches nothing else, so hand-written code stays outside it.

## Commands

Run them in `apps/cli`. You need Rust; `rust-toolchain.toml` makes rustup install the latest stable toolchain.

| Command                        | What it does                                                                                 |
| ------------------------------ | -------------------------------------------------------------------------------------------- |
| `cargo xtask generate`         | Regenerates `src/generated/` from [`packages/openapi/openapi.json`](../../packages/openapi). |
| `cargo xtask generate --check` | Fails when `src/generated/` is out of date with the committed document. CI runs it.          |
| `cargo xtask sync-version`     | Copies the version in `package.json` to `Cargo.toml` and `Cargo.lock`.                       |
| `cargo test`                   | Runs the tests.                                                                              |

After a new operation in the API: run `pnpm --filter @batzar/api openapi`, then `cargo xtask generate`, and commit both. If the generated code needs a crate that `Cargo.toml` lacks, the task says which.

CI runs `cargo fmt --check`, `cargo clippy` and the generation check, then tests and builds the binary on Linux, macOS and Windows (`.github/workflows/cli.yml`). These checks are not part of `vp run ready`, which needs no Rust.

## Version

The version belongs to Changesets, through this directory's private `package.json` (ADR-0010). `pnpm version-packages` at the root runs `changeset version` and then `cargo xtask sync-version`, so that `Cargo.toml`, and therefore `batzar --version`, carry the same number. A test fails when the two differ. Merging the version pull request tags the CLI `batzar-v<version>`, and dist builds the binaries for that release ([`docs/releases.md`](../../docs/releases.md)). The copy needs Rust and the crates already fetched (any earlier `cargo build` in `apps/cli` does that), because it updates `Cargo.lock` offline.
