# Closed server, public CLI and API contract

The API server and the website are closed source. The CLI source, the OpenAPI document and the skill files written for agents are public.

Agents run the CLI on other people's machines with shell access, so an opaque binary would cost trust and distribution channels (Homebrew, public release attestations). The CLI is generated from the public contract, so publishing it gives away nothing the contract does not already show.

Publishing is one-way: what has been public cannot be made closed again.
