---
"@batzar/api": minor
---

Remove the `region` field from every request and answer, since a deployment stores everything in one Region: this breaks a client that sends or reads it.
