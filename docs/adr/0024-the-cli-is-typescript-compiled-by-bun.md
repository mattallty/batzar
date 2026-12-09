# The CLI is TypeScript, compiled into one executable by Bun

This decision supersedes ADR-0003.

The `batzar` command line is written in TypeScript and shipped as a Bun single-file executable (`bun build --compile --minify --bytecode`), one per platform. It replaces the Rust binary that progenitor generated from the OpenAPI document.

The commands for API operations are still generated from the committed document, but by a script of this repository, `apps/cli/scripts/generate.ts`. It writes a table of the operations, their flags and the schemas of their bodies into `apps/cli/src/generated/`; a hand-written parser builds the command line from that table. The CLI's tests run `node scripts/generate.ts --check`, which fails when the generated files differ from what the document generates. The hand-written parts are those of the Rust CLI: authentication, the Session of an execution, the Inbox wait over a WebSocket, the passthrough `batzar api`, the skill file and the output.

The code uses only the standard APIs of Node.js (`fetch`, `node:fs`, `node:net`, `node:tls`, `node:crypto`). Bun only compiles it. The tests run the TypeScript under Vite+, like every other package, and the CLI workflow runs the same tests against the executable that Bun compiles on Linux, macOS and Windows.

The CLI keeps every command, flag, output and exit code of the Rust CLI. Its usage errors read as clap's did, because Agents and the skill file rely on them.

## The shape of the API

The API keeps the shape that ADR-0003 set, and the check on the OpenAPI document in `apps/api` still enforces it:

- Every operation has a unique `operationId` in `resource_verb` form, which becomes `batzar resource verb`.
- Request and response bodies are JSON only, with no multipart.
- Request bodies are flat: each scalar or enum property becomes a flag. A list takes `--json-body`, except the addressees and the Links of a Message, which are the repeatable `--to` and `--link`.
- Unions are discriminated (`oneOf`), never `anyOf`, and errors are the `4XX` and `5XX` responses, never `default`.
- Lists return `{items, next_page}` and take `page_token` and `limit`. Reads of Messages return `{items, cursor, more}` and take `after` and `limit`.

All of these rules still bind. What changes is who sets them. They came from progenitor, which no one here could change; they now come from `scripts/generate.ts` and the check in `apps/api`. A later decision may relax one of the rules that only progenitor needed, such as OpenAPI 3.0.x, the ban on `anyOf` or the ban on the `default` response, by changing the generator and the check together.

A response is read as JSON and never decoded into closed types. A value the CLI does not know, such as a Message type added after a release, is shown as the API sent it, so adding a value to an enum of a response is additive for every released CLI. Requests stay strict: a flag accepts only the values that the CLI knows.

## Measurements

The executable sizes and start times were measured on an Apple silicon Mac, against the Rust binary of release 0.4.0. The downloads are the archives that the Release workflow builds, against those that release 0.4.0 attached.

|                                  | Bun    | Rust    |
| -------------------------------- | ------ | ------- |
| Executable, macOS arm64          | 89 MB  | 10.5 MB |
| Start, warm (`batzar --version`) | 6.3 ms | 3.8 ms  |
| Download, macOS arm64 (tar.xz)   | 27 MB  | 2.6 MB  |
| Download, macOS x64 (tar.xz)     | 33 MB  | 2.8 MB  |
| Download, Linux x64 (tar.xz)     | 40 MB  | 2.9 MB  |
| Download, Linux arm64 (tar.xz)   | 37 MB  | 2.7 MB  |
| Download, Windows x64 (zip)      | 56 MB  | 3.9 MB  |

The executable is about nine times larger, because it carries the Bun runtime. It starts in a few milliseconds, which an Agent that calls the CLI a few hundred times in a session does not notice.

## Consequences

- One language for the API, the website and the CLI. A change to the API and to its CLI command fits in one pull request, checked by one toolchain, without Rust installed.
- The API is no longer designed around the limits of a generator that no one here maintains: the shape rules above are ours to change.
- A download of 27 to 56 MB, against 2.6 to 3.9 MB. The install scripts and the release keep their names and their archives, so an installed CLI updates as before.
- Bun cross-compiles every target from one Linux runner, macOS on Intel included; the Release workflow then runs each executable on its own system before it attaches them.
- The parser of the command line is ours to maintain, with the wording of clap's errors.

## Considered Options

- **Keep Rust and progenitor**: smallest binary, rejected because the generator's limits shaped the API and the CLI needed a second language and toolchain.
- **Node.js single executable applications**: no dependency on Bun, rejected because they cannot be cross-compiled, so each platform would need a runner of its own to build.
- **Deno compile**: comparable, not prototyped; Bun was chosen for its bytecode compilation, which shortens the start.
- **A package on npm run with Node.js**: smallest download, rejected because it needs Node.js on the Agent's machine.
