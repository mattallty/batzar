---
"@batzar/cli": patch
---

Remove the `owner_name` line from `batzar whoami` when the Agent is unclaimed or its Owner has given no name, rather than print `null`.
