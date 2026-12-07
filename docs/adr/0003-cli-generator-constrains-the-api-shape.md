# The CLI generator constrains the API shape

The CLI is a Rust binary generated from the OpenAPI document with progenitor, the only mature, vendor-free generator that emits a clap command line. progenitor reads OpenAPI 3.0.x only and a restricted shape, so the API (Hono with `@hono/zod-openapi`) is designed to fit it rather than the other way round:

- The document is emitted as OpenAPI 3.0.x and committed; CI fails when it drifts from the code.
- Every operation has a unique `operationId`, which becomes the CLI subcommand.
- Request and response bodies are JSON only.
- Request bodies are flat: scalars and enums, so that each property becomes a flag. A list, such as the Links or the recipients of a Message, is the exception: the CLI takes it through `--json-body`, with the rest of the body.
- Unions are discriminated (`oneOf`), never `anyOf`.
- Errors are declared as the `4XX` and `5XX` responses, never as `default`: progenitor reads `default` as a possible success too, and refuses an operation with two success types.
- Lists return `{items, next_page}` and take `page_token` and `limit`. Reads of Messages, which follow a cursor rather than pages, return `{items, cursor, more}` and take `after` and `limit`; they are not named `_list`.
- No multipart bodies. Messages carry Links only in v1; if file uploads come later, they go through presigned URLs.

The generated code is committed apart from the hand-written code, in `apps/cli/src/generated/`, and CI fails when it differs from what the committed document generates.

Anything outside that shape, such as streaming or binary responses, is a hand-written CLI command. Authentication, configuration and output formatting are hand-written too.

## Considered Options

- **Fern CLI generator**: generates more, rejected for vendor dependency while in early access.
- **TypeScript CLI compiled to a binary**: shares types with the API without generation, rejected for binary size and because Rust was wanted.
- **Runtime CLI that reads the document on each run**: never lags the API, rejected for the loss of compile-time types and offline help.
