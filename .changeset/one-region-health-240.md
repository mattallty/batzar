---
"@batzar/api": minor
---

Change `GET /v1/health` to answer `account_store` and `project_store` at its top level, and to fail with `storage_unavailable` in place of `region_unavailable`.
