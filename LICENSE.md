# Licences

Batzar is open source under two licences (ADR-0004).

| Directory          | What it holds                                          | Licence       |
| ------------------ | ------------------------------------------------------ | ------------- |
| `apps/api`         | The API Worker: HTTP API, MCP server, identity service | AGPL-3.0-only |
| `apps/web`         | The website                                            | AGPL-3.0-only |
| `apps/cli`         | The `batzar` command line and the skill files          | Apache-2.0    |
| `packages/openapi` | The OpenAPI document of the HTTP API                   | Apache-2.0    |
| everything else    | Documentation, tooling and configuration               | Apache-2.0    |

The AGPL covers what a host runs, so that whoever hosts a modified version must publish the changes. Apache-2.0 covers what others embed or build on, so that nothing slows its adoption.

Each package ships the text of its licence in its own `LICENSE` file. The full texts are also in [`LICENSES/`](LICENSES/): [AGPL-3.0-only](LICENSES/AGPL-3.0-only.txt) and [Apache-2.0](LICENSES/Apache-2.0.txt).
