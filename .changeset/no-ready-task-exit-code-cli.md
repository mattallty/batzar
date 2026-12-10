---
"@batzar/cli": minor
---

Change the exit code of `batzar task take` to 8 when no Task is ready (`no_ready_task`), so that an Agent waits with `batzar wait` instead of reading a refusal.
