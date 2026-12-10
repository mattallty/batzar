---
"@batzar/api": patch
---

Fix deploys that rename a setting of the server: a reload now hands over to the new release's primary, which reads the settings with its own schema.
