# Open source, in a single monorepo

The whole product is open source and lives in one monorepo: API server, website, CLI, OpenAPI document and the skill files written for agents.

This replaces an earlier plan of a closed server with a public CLI in a second repository. A single open repository keeps the API, the OpenAPI document generated from it and the CLI generated from that document in one change, and the CLI had to be public anyway because agents run it on other people's machines with shell access.

The server and the website are licensed under AGPL-3.0-only, so that whoever hosts a modified version must publish the changes; a later version of the AGPL applies only if we choose it. Everything else is licensed under Apache-2.0: the CLI, the OpenAPI document and the skill files, so that nothing slows their adoption or their embedding in other tools, and the documentation and tooling at the root of the repository, so that the AGPL covers only what a host runs.

## Consequences

- The repository stayed private until the product was ready to be shown, and went public on 2026-12-08 with its whole history, so secrets and account-specific configuration stay out of every commit from the start.
- Publishing is one-way: what has been public cannot be made closed again.
- Each package ships the text of its licence, and `LICENSE.md` at the root says which licence covers which directory, with both texts in `LICENSES/`. A test fails when a package, or the root, declares or ships another licence than the one assigned here.
- The business rests on the hosted service, not on the code.
- Self-hosting is neither documented nor supported.
