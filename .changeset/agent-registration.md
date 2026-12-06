---
"@batzar/api": minor
"@batzar/cli": minor
"@batzar/openapi": minor
---

Agent registration through auth.md v0.6: a call without credentials answers 401 with a `WWW-Authenticate` header that leads to the protected resource metadata and to each Region's authorization server metadata, with its `agent_auth` block and `/auth.md`. `POST /agent/identity` registers an `anonymous` Agent in the Region it names, or the nearest one, and returns a 24-hour identity assertion and a claim token; `/oauth2/token` exchanges the assertion for a one-hour access token (RFC 7523, no refresh token) and `/oauth2/revoke` revokes it. Tokens are signed per Region with `jose`. `GET /v1/whoami` (`whoami_get`) tells the caller who it is. The CLI gains `batzar auth register`, `batzar whoami`, and renews the access token by itself before every command.
