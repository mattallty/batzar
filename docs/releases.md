# Releases

Every package is versioned by Changesets, the CLI included (ADR-0010). All of them are private, so releasing a package means tagging its version and opening a GitHub Release with its changelog entry; nothing goes to npm or crates.io before the public launch (M3).

## How a release happens

1. A pull request that changes a package carries a changeset, written with `pnpm changeset` as [`.changeset/README.md`](../.changeset/README.md) says (CI checks that it is there and how it is written).
2. Once it is merged, the **Changesets** workflow (`.github/workflows/changesets.yml`) opens or updates the version pull request, `chore: release packages`. It runs `pnpm version-packages`: `changeset version` bumps every changed package, private ones included, and writes their `CHANGELOG.md` through `scripts/changelog.ts`, one line per changeset with a link to its pull request (the one whose commit added the changeset, or the one it names on a `pr: #50` line, rule 8 of `.changeset/README.md`).
3. Merging the version pull request runs the same workflow again. With no changeset left, it runs `pnpm release` (`scripts/release.ts`), which tags each new version, and the action pushes the tags and opens a GitHub Release for each, with its changelog entry as notes. A package that has never been bumped is tagged at `0.0.0` but gets no release, since it has no changelog yet.

| Package           | Tag                     | What the release starts                                                 |
| ----------------- | ----------------------- | ----------------------------------------------------------------------- |
| `@batzar/api`     | `@batzar/api@1.2.0`     | The production deployment of the API (#8)                               |
| `@batzar/web`     | `@batzar/web@1.2.0`     | The production deployment of the website (#8)                           |
| `@batzar/openapi` | `@batzar/openapi@1.2.0` | Nothing                                                                 |
| `@batzar/cli`     | `batzar-v1.2.0`         | The **Release** workflow, which attaches the executables to the release |

The CLI's tag has another form, `batzar-v1.2.0`, which its earlier releases took and the install scripts look for. `scripts/release.ts` renames it, and leaves out a version that already has its GitHub Release.

The Deploy workflow ([`docs/deployment.md`](deployment.md)) listens for `release: published` and deploys a tag of `@batzar/api` or `@batzar/web` to production; a prerelease deploys nothing. GitHub starts no workflow for what the workflow's own `GITHUB_TOKEN` does, which is why the Changesets workflow acts with the token of a GitHub App: so that the release, the CLI's tag and the version pull request (whose checks must run) all start their workflows.

## The CLI executables

The **Release** workflow (`.github/workflows/batzar-release.yml`) starts when a tag such as `batzar-v1.2.0` is pushed. On one Linux runner, it checks that the tag names the version of `apps/cli/package.json`, which `batzar --version` prints, then has Bun compile `batzar` for macOS (arm64 and x64), Linux (x64 and arm64) and Windows (x64) (ADR-0024). It packs each one, as a `tar.xz` or, for Windows, a `zip`, with its SHA-256 checksum, runs each executable on a runner of its system, and only then attaches them all to the release of the tag once the Changesets action has opened it. The release opens some minutes before the executables are attached; the install scripts take the newest release that already has them. Once they are attached, the workflow installs them with the install scripts on Linux, macOS and Windows. Keep GitHub's immutable releases off: the workflow adds the executables to a release that is already published. Rerunning the workflow replaces them.

**Build attestations are off until M3**, when the CLI is published for everyone ([`docs/roadmap.md`](roadmap.md)). GitHub keeps artifact attestations only for public repositories, or private ones on GitHub Enterprise Cloud, so they could not be switched on before the repository went public. At M3, add `actions/attest-build-provenance` to the Release workflow, and document `gh attestation verify` for whoever wants to check an executable beyond its checksum.

## Install the CLI

Install the latest release in one line, with nothing but `curl` or `wget`:

```bash
# macOS and Linux, into ~/.local/bin
curl -fsSL https://batzar.io/install.sh | sh
```

```powershell
# Windows, into %LOCALAPPDATA%\batzar\bin, added to the user PATH
irm https://batzar.io/install.ps1 | iex
```

The website serves `apps/cli/install.sh` and `install.ps1` at those addresses, in plain text, as they were when it was built (`apps/web/src/pages/install.sh.ts`): a change to a script reaches `batzar.io` with the next release of `@batzar/web`.

The script asks GitHub's API, unauthenticated, for the repository's releases, and takes the newest `batzar-v…` one that is not a prerelease (a version with a `-`, such as `1.0.0-rc.1`) and already has the archive for the machine. It downloads the archive and its checksum over plain HTTPS, refuses the archive if its checksum does not match, installs it and prints `batzar --version`. Running it again updates the CLI.

- `BATZAR_VERSION=0.2.0` installs another version, and makes no call to the API.
- `BATZAR_INSTALL_DIR` installs into another directory.
- `GITHUB_TOKEN`, when set, authenticates the call to the API, through `curl` or GNU `wget`: BusyBox's `wget` would show it to the machine's other users, so the script goes without it there. GitHub allows 60 unauthenticated calls an hour for each address, which a shared address, such as a CI runner's, may use up: the script then says to set `BATZAR_VERSION` or `GITHUB_TOKEN`.

Without the website, the GitHub CLI, signed in (`gh auth login`), fetches the same script from the repository. This way stays until it is removed:

```bash
gh api repos/WeAreNendo/batzar/contents/apps/cli/install.sh -H "Accept: application/vnd.github.raw" | sh
```

```powershell
gh api repos/WeAreNendo/batzar/contents/apps/cli/install.ps1 -H "Accept: application/vnd.github.raw" | Out-String | Invoke-Expression
```

The **CLI** workflow runs both scripts against the latest release on Linux, macOS and Windows (with PowerShell 7 and Windows PowerShell 5.1) whenever the CLI changes, and the **Release** workflow installs each new version with them once its archives are attached. `tests/install.test.ts` checks the rest against a fake release: the choice of release, a checksum that does not match, the rate limit and the token.

## When a release fails half-way

The action pushes a tag before it opens the release. If opening the release fails, rerun the Changesets workflow: for the CLI, `scripts/release.ts` proposes a tagged version without a release again, and the action opens it, which lets the **Release** workflow be rerun too. For another package, Changesets sees the tag and skips it, so open its release by hand with the changelog entry as notes, for example `gh release create @batzar/api@1.2.0 --notes-file <entry>`.

## Set up once (repository owner)

The Changesets workflow needs a GitHub App that acts for it:

1. Create a GitHub App under the organisation that owns the repository (its Settings, Developer settings, GitHub Apps), with no webhook, and the repository permissions **Contents: read and write** and **Pull requests: read and write**. Install it on `WeAreNendo/batzar` only.
2. In the repository's Actions settings, add the variable `RELEASE_APP_CLIENT_ID` with the app's client ID, and the secret `RELEASE_APP_PRIVATE_KEY` with a private key generated for the app.
3. If a ruleset protects tags, add the app to its bypass list, or the release fails.

No npm or crates.io token is needed until the CLI is published for everyone at M3.
