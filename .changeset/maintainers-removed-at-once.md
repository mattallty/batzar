---
"@batzar/api": patch
---

Fix two Owners removing each other as Maintainers at once, which could leave a Project without an Owner Maintainer: one removal is now refused.
