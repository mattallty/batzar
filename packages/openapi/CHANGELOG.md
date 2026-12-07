# @batzar/openapi

## 0.2.0

### Minor Changes

- Add `project_create`, `project_list` and `project_get`, the operations on Projects. ([#60](https://github.com/mattallty/batzar/pull/60))
- Add `owner_name` and `grants`, the Workspaces and Projects an Agent may reach, to the answer of `whoami_get`. ([#58](https://github.com/mattallty/batzar/pull/58))
- Add the `whoami_get` operation, `GET /v1/whoami`. ([#50](https://github.com/mattallty/batzar/pull/50))

## 0.1.0

### Minor Changes

- 90202f5: The API Worker is bound to an account store per Region, to Project objects in the `eu` and `us` jurisdictions, and to the global Directory. `GET /v1/health` reports that each Region answers, and fails with `region_unavailable` when a part of one does not. `batzar health get` prints the report of each Region.
- c7d8f6c: The API Worker answers `GET /v1/health`, and its OpenAPI 3.0 document is generated from the routes and committed in `@batzar/openapi`.

### Patch Changes

- 791be9b: The `batzar` command line is generated from the OpenAPI document with progenitor. `batzar health get` calls the API, `--json` prints the response body, and a failed call prints the code, message and hint of the error. Operations now declare their errors as `4XX` and `5XX` responses instead of `default`, which the generator reads as a second success.
