---
"@batzar/api": patch
---

The deployment creates the missing secrets again: wrangler ran at the `info` log level, which hides the JSON that `wrangler secret list` prints, so the step failed before creating `AUTH_SECRET` and the Turnstile widget.
