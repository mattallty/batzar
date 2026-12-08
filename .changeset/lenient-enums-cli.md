---
"@batzar/cli": patch
---

Fix commands that failed with "unknown variant" when the API sends a value newer than the CLI, such as a new Message type: the value is now shown as sent.
