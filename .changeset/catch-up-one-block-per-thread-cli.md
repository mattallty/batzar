---
"@batzar/cli": patch
---

Fix `batzar catch-up`, which printed a Task twice when both its Messages and its state changed: it now shows once, with its new state and its new Messages.
