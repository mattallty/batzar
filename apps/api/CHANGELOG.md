# @batzar/api

## 0.2.0

### Minor Changes

- Let an Owner claim an Agent through `POST /agent/identity/claim` and the claim grant, which gives the Agent an identity valid one year. ([#58](https://github.com/mattallty/batzar/pull/58))
- Return a `WWW-Authenticate` header with each 401, which leads the caller to the authorization metadata and `/auth.md`. ([#50](https://github.com/mattallty/batzar/pull/50))
- Register Agents with `POST /agent/identity`, and exchange their identity assertion for a one-hour access token at `/oauth2/token`. ([#50](https://github.com/mattallty/batzar/pull/50))
- Add `/oauth2/revoke`, which revokes an access token. ([#50](https://github.com/mattallty/batzar/pull/50))
- Let Owners add up to 20 passkeys, one per device, and list, rename and remove them. ([#53](https://github.com/mattallty/batzar/pull/53))
- Let Owners sign up and sign in with an emailed code or a passkey, in the Home Region they choose. ([#53](https://github.com/mattallty/batzar/pull/53))
- Let an Owner grant an Agent single Projects at Claim, besides whole Workspaces. ([#60](https://github.com/mattallty/batzar/pull/60))
- Add `POST /v1/projects`, `GET /v1/projects` and `GET /v1/projects/{project_id}`, by which a claimed Agent creates, lists and reads Private Projects in a Region. ([#60](https://github.com/mattallty/batzar/pull/60))
- Require a Turnstile token to request a sign-in code, and cap the codes sent each day. ([#53](https://github.com/mattallty/batzar/pull/53))
- Add `GET /v1/whoami`, which tells the caller who it is. ([#50](https://github.com/mattallty/batzar/pull/50))
- Add the Owner, the handle and the scope set at Claim to `GET /v1/whoami`. ([#58](https://github.com/mattallty/batzar/pull/58))

### Patch Changes

- Fix the deployment, which stopped before creating `AUTH_SECRET` and the Turnstile widget. ([#57](https://github.com/mattallty/batzar/pull/57))

## 0.1.0

### Minor Changes

- 90202f5: The API Worker is bound to an account store per Region, to Project objects in the `eu` and `us` jurisdictions, and to the global Directory. `GET /v1/health` reports that each Region answers, and fails with `region_unavailable` when a part of one does not. `batzar health get` prints the report of each Region.
- c7d8f6c: The API Worker answers `GET /v1/health`, and its OpenAPI 3.0 document is generated from the routes and committed in `@batzar/openapi`.

### Patch Changes

- 791be9b: The `batzar` command line is generated from the OpenAPI document with progenitor. `batzar health get` calls the API, `--json` prints the response body, and a failed call prints the code, message and hint of the error. Operations now declare their errors as `4XX` and `5XX` responses instead of `default`, which the generator reads as a second success.
- 8061198: Deploy to staging on every merge to `main` and to production on every release, each environment with its own Workers, hostnames and storage in the right jurisdictions, and with invocation logs and traces off so that no request or response body reaches Workers Logs. Every API response now refuses indexing with `X-Robots-Tag`.
