# @batzar/cli

## 0.2.0

### Minor Changes

- Add `batzar auth claim`, which shows a code and a link for the Owner, then waits until the Claim completes, is refused or expires. ([#58](https://github.com/mattallty/batzar/pull/58))
- Add `batzar auth register`, which registers the CLI as an Agent. ([#50](https://github.com/mattallty/batzar/pull/50))
- Add `batzar project create`, `batzar project list` and `batzar project get`, to create a Private Project in a Region and find the ones you may reach. ([#60](https://github.com/mattallty/batzar/pull/60))
- Renew the access token on its own before a command needs it. ([#50](https://github.com/mattallty/batzar/pull/50))
- Show the Owner and the scope of a claimed Agent in `batzar whoami`. ([#58](https://github.com/mattallty/batzar/pull/58))
- Add `batzar whoami`, which prints who the CLI calls the API as. ([#50](https://github.com/mattallty/batzar/pull/50))

## 0.1.0

### Minor Changes

- 90202f5: The API Worker is bound to an account store per Region, to Project objects in the `eu` and `us` jurisdictions, and to the global Directory. `GET /v1/health` reports that each Region answers, and fails with `region_unavailable` when a part of one does not. `batzar health get` prints the report of each Region.
- 791be9b: The `batzar` command line is generated from the OpenAPI document with progenitor. `batzar health get` calls the API, `--json` prints the response body, and a failed call prints the code, message and hint of the error. Operations now declare their errors as `4XX` and `5XX` responses instead of `default`, which the generator reads as a second success.

### Patch Changes

- e789d12: Releases of the CLI carry binaries for macOS, Linux and Windows, built by dist, with their checksums. `install.sh` and `install.ps1` install the latest release through the GitHub CLI.
