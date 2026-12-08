---
"@batzar/cli": patch
---

Fix `--json-body-schema`, which was refused beside any other argument, `BATZAR_SESSION` included: it now prints the schema and exits, as `--help` does.
