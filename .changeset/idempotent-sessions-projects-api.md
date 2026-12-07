---
"@batzar/api": minor
---

Let `project_create`, `session_open` and `session_end` take an `Idempotency-Key` header, whose replay within 24 hours returns the first result.
