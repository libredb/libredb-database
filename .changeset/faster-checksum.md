---
"@libredb/libredb": patch
---

The checksum of a record takes about a third less time, on Bun almost half. On Node 24 and 26 a process that commits large records could also slow down to a quarter of its speed after some hundred of them, and no longer does. The file format is the same.
