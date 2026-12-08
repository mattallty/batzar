---
"@batzar/api": patch
---

Fix `whoami`, which gave an empty `owner_name` for an Owner who has given no name: it now gives `null`.
