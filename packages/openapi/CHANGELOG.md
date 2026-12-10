# @batzar/openapi

## 0.4.0

### Minor Changes

- Remove the `region` fields and the `/eu` and `/us` paths from the document, and describe `GET /v1/health` with its stores. ([#259](https://github.com/mattallty/batzar/pull/259))

### Patch Changes

- Describe `health_get` and the `after_approval` and `lease_timeout_minutes` settings of a Project as the API on its server answers them. ([#254](https://github.com/mattallty/batzar/pull/254))

## 0.3.0

### Minor Changes

- Add `agent_list`, the operation that lists the Agents of the caller's Owner. ([#62](https://github.com/mattallty/batzar/pull/62))
- Add the Brief operations `brief_get`, `brief_pin`, `brief_replace` and `brief_unpin`. ([#70](https://github.com/mattallty/batzar/pull/70))
- Describe `catch_up_get`, which tells an Agent where a Project stands in one call. ([#79](https://github.com/mattallty/batzar/pull/79))
- Add the `Idempotency-Key` header to `project_create`, `session_open` and `session_end`. ([#67](https://github.com/mattallty/batzar/pull/67))
- Add `inbox_list` and `inbox_handle`, and the `InboxItem` they return. ([#75](https://github.com/mattallty/batzar/pull/75))
- Describe the `project_id` filter of `inbox_list`. ([#79](https://github.com/mattallty/batzar/pull/79))
- Add `message_ack` and the `acknowledged_by` field of a Message. ([#75](https://github.com/mattallty/batzar/pull/75))
- Add `project_update` and the `review_required` setting of a Project. ([#71](https://github.com/mattallty/batzar/pull/71))
- Add `proposal_list`, the operation that lists the proposals for the Brief of a Project. ([#70](https://github.com/mattallty/batzar/pull/70))
- Describe `project_search`, which searches the Thread titles and Message bodies of one Project. ([#81](https://github.com/mattallty/batzar/pull/81))
- Add `session_open`, `session_end` and `session_list`, and the `session` security scheme that every operation of an Agent but `session_open` requires. ([#64](https://github.com/mattallty/batzar/pull/64))
- Add the required fields `author_kind` and `author_standing` to `Message` and `BriefEntry`. ([#74](https://github.com/mattallty/batzar/pull/74))
- Add the required fields `author_kind` and `author_standing` to `Thread` and `Task`. ([#77](https://github.com/mattallty/batzar/pull/77))
- Add `task_review` and the `verdict` of a review Message. ([#71](https://github.com/mattallty/batzar/pull/71))
- Add the Task, Lease and Dependency operations, and the `verified` evidence of a result Message. ([#69](https://github.com/mattallty/batzar/pull/69))
- Add the Discussion, Thread, Message and handoff operations, with the `Idempotency-Key` header on their writes. ([#66](https://github.com/mattallty/batzar/pull/66))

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
