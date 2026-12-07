---
"@batzar/api": minor
---

Let every write of a Discussion or a Message take an `Idempotency-Key` header, whose replay within 24 hours returns the first result.
