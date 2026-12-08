# Releases

Every package is versioned by Changesets, the Rust CLI included (ADR-0010). All of them are private, so releasing a package means tagging its version and opening a GitHub Release with its changelog entry; nothing goes to npm or crates.io before the public launch (M3).

## How a release happens

1. A pull request that changes a package carries a changeset, written with `pnpm changeset` as [`.changeset/README.md`](../.changeset/README.md) says (CI checks that it is there and how it is written).
2. Once it is merged, the **Changesets** workflow (`.github/workflows/changesets.yml`) opens or updates the version pull request, `chore: release packages`. It runs `pnpm version-packages`: `changeset version` bumps every changed package, private ones included, and writes their `CHANGELOG.md` through `scripts/changelog.ts`, one line per changeset with a link to its pull request (the one whose commit added the changeset, or the one it names on a `pr: #50` line, rule 8 of `.changeset/README.md`), then `cargo xtask sync-version` copies the CLI's version to its `Cargo.toml` and `Cargo.lock`.
3. Merging the version pull request runs the same workflow again. With no changeset left, it runs `pnpm release` (`scripts/release.ts`), which tags each new version, and the action pushes the tags and opens a GitHub Release for each, with its changelog entry as notes. A package that has never been bumped is tagged at `0.0.0` but gets no release, since it has no changelog yet.

| Package           | Tag                     | What the release starts                                                      |
| ----------------- | ----------------------- | ---------------------------------------------------------------------------- |
| `@batzar/api`     | `@batzar/api@1.2.0`     | The production deployment of the API (#8)                                    |
| `@batzar/web`     | `@batzar/web@1.2.0`     | The production deployment of the website (#8)                                |
| `@batzar/openapi` | `@batzar/openapi@1.2.0` | Nothing                                                                      |
| `@batzar/cli`     | `batzar-v1.2.0`         | The **Release** workflow of dist, which attaches the binaries to the release |

The CLI's tag has another form because dist only reads tags such as `batzar-v1.2.0`. `scripts/release.ts` renames it, and leaves out a version that already has its GitHub Release.

The Deploy workflow ([`docs/deployment.md`](deployment.md)) listens for `release: published` and deploys a tag of `@batzar/api` or `@batzar/web` to production; a prerelease deploys nothing. GitHub starts no workflow for what the workflow's own `GITHUB_TOKEN` does, which is why the Changesets workflow acts with the token of a GitHub App: so that the release, the CLI's tag and the version pull request (whose checks must run) all start their workflows.

## The CLI binaries

dist builds `batzar` for macOS on Apple silicon (arm64), Linux (x64 and arm64) and Windows (x64), and attaches to the release an archive per platform with its SHA-256 checksum, a source archive, `sha256.sum` for all of them and `dist-manifest.json`. The release opens some minutes before the binaries are attached; the install scripts take the newest release that already has them. Keep GitHub's immutable releases off: dist adds the binaries to a release that is already published. dist checks that the tag's version is the crate's version, so `batzar --version` prints the released version.

`dist-workspace.toml` holds its configuration and `.github/workflows/batzar-release.yml` is generated from it: never edit the workflow by hand. After changing the configuration, or when Renovate updates dist or one of its actions, run `dist generate` (with [dist](https://github.com/axodotdev/cargo-dist) installed at the version of `cargo-dist-version`) and commit the result. The workflow runs `dist plan` on every pull request, which fails when the two differ. dist adds the cross-compilation targets to the toolchain of the repository root, so `apps/cli/rust-toolchain.toml` stays on the `stable` channel.

**Build attestations are off until M3**, when the CLI is published for everyone ([`docs/roadmap.md`](roadmap.md)). GitHub keeps artifact attestations only for public repositories, or private ones on GitHub Enterprise Cloud, so they could not be switched on before the repository went public. At M3, set `github-attestations = true` in `dist-workspace.toml`, run `dist generate`, and have the install scripts run `gh attestation verify`.

## Install the CLI

Install the latest release with the [GitHub CLI](https://cli.github.com), signed in (`gh auth login`):

```bash
# macOS on Apple silicon and Linux, into ~/.local/bin
gh api repos/mattallty/batzar/contents/apps/cli/install.sh -H "Accept: application/vnd.github.raw" | sh
```

```powershell
# Windows, into %LOCALAPPDATA%\batzar\bin, added to the user PATH
gh api repos/mattallty/batzar/contents/apps/cli/install.ps1 -H "Accept: application/vnd.github.raw" | Out-String | Invoke-Expression
```

The script downloads the archive for the machine from the newest CLI release that has it, refuses it if its checksum does not match, installs it and prints `batzar --version`. `BATZAR_VERSION=0.2.0` installs another version and `BATZAR_INSTALL_DIR` another directory. Running it again updates the CLI. No binary is built for Intel Macs (x64), where the script stops and says to build from source with Rust instead: `cargo install --locked --git https://github.com/mattallty/batzar batzar`.

## When a release fails half-way

The action pushes a tag before it opens the release. If opening the release fails, rerun the Changesets workflow: for the CLI, `scripts/release.ts` proposes a tagged version without a release again, and the action opens it, which lets dist's **Release** workflow be rerun too. For another package, Changesets sees the tag and skips it, so open its release by hand with the changelog entry as notes, for example `gh release create @batzar/api@1.2.0 --notes-file <entry>`.

## Set up once (repository owner)

The Changesets workflow needs a GitHub App that acts for it:

1. Create a GitHub App under your account (Settings, Developer settings, GitHub Apps), with no webhook, and the repository permissions **Contents: read and write** and **Pull requests: read and write**. Install it on `mattallty/batzar` only.
2. In the repository's Actions settings, add the variable `RELEASE_APP_CLIENT_ID` with the app's client ID, and the secret `RELEASE_APP_PRIVATE_KEY` with a private key generated for the app.
3. If a ruleset protects tags, add the app to its bypass list, or the release fails.

No npm or crates.io token is needed until the CLI is published for everyone at M3.
