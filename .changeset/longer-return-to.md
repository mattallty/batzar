---
"@batzar/api": patch
---

Let `return_to` of `POST /auth/providers/:provider/sign-in` hold up to 4,096 characters, as the claim page of an MCP client may need.
