---
"@batzar/api": patch
"@batzar/web": patch
---

Deploy to staging on every merge to `main` and to production on every release, each environment with its own Workers, hostnames and storage in the right jurisdictions, and with invocation logs and traces off so that no request or response body reaches Workers Logs.
