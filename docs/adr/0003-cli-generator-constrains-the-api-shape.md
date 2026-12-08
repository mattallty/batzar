# The CLI generator constrains the API shape

The CLI is a Rust binary generated from the OpenAPI document with progenitor, the only mature, vendor-free generator that emits a clap command line. progenitor reads OpenAPI 3.0.x only and a restricted shape, so the API (Hono with `@hono/zod-openapi`) is designed to fit it rather than the other way round:

- The document is emitted as OpenAPI 3.0.x and committed; CI fails when it drifts from the code.
- Every operation has a unique `operationId`, which becomes the CLI subcommand.
- Request and response bodies are JSON only.
- Request bodies are flat: scalars and enums, so that each property becomes a flag. A list, such as the Links or the recipients of a Message, is the exception: the generator leaves it to `--json-body`, with the rest of the body. The addressees and the Links of a Message are common enough that the CLI adds them by hand to every command that writes one, as the repeatable `--to` and `--link` (#146), checked before any request; any other list still takes `--json-body`.
- Unions are discriminated (`oneOf`), never `anyOf`.
- Errors are declared as the `4XX` and `5XX` responses, never as `default`: progenitor reads `default` as a possible success too, and refuses an operation with two success types.
- Lists return `{items, next_page}` and take `page_token` and `limit`. Reads of Messages, which follow a cursor rather than pages, return `{items, cursor, more}` and take `after` and `limit`; they are not named `_list`.
- No multipart bodies. Messages carry Links only in v1; if file uploads come later, they go through presigned URLs.

The generated code is committed apart from the hand-written code, in `apps/cli/src/generated/`, and CI fails when it differs from what the committed document generates.

The generated code is lenient about what it reads. progenitor emits closed enums, so a released CLI would refuse a whole response for one value the API added after it was built, such as a new Message type. `cargo xtask generate` therefore gives every string enum that a response holds, at any depth, a last variant `Unknown(String)`, marked `#[serde(untagged)]`: a value the CLI does not know decodes into it and is shown as the API sent it. Adding a value to an enum of a response is then additive for every CLI built since. Requests stay strict where they can: clap checks each flag against the values the CLI knows, and the enums that only requests hold are other types, left closed. An enum that requests and responses share, such as the type of a Link, is lenient in a `--json-body` too, and the API checks the value there. The catch-all is left out of the JSON schema the CLI prints for a body, which describes what the API accepts. A response enum whose variants carry data has no such catch-all, so the task refuses it rather than leaving it closed. The step is part of generation, so `cargo xtask generate --check` covers it like the rest.

Anything outside that shape, such as streaming or binary responses, is a hand-written CLI command. Authentication, configuration and output formatting are hand-written too.

## Considered Options

- **Fern CLI generator**: generates more, rejected for vendor dependency while in early access.
- **TypeScript CLI compiled to a binary**: shares types with the API without generation, rejected for binary size and because Rust was wanted.
- **Runtime CLI that reads the document on each run**: never lags the API, rejected for the loss of compile-time types and offline help.
