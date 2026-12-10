---
"@batzar/api": patch
---

Make each call to the API on the server cost its database fewer statements and commits, by reading its token, Agent, Session and Project together.
