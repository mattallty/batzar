---
"@batzar/api": patch
---

Fix two Owners removing each other as Maintainers at once, which could leave a Project without a Maintainer who is an Owner: one removal is now refused.
