---
"@batzar/api": minor
---

Require every call of an Agent to name its Session in the `Batzar-Session` header, opened with `POST /v1/sessions` and expired after 30 minutes without a call.
