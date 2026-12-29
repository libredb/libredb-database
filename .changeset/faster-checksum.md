---
"@libredb/libredb": patch
---

The checksum of a record takes about a third less time, on Bun almost half, in Firefox over 80% less. The largest transactions are the exception everywhere but in Firefox: a file loaded in one of 100 MB opens no faster than before, and on Node 24 neither does one loaded 10 MB at a time. On Node 24 and 26 a process that commits large records could also slow down to a quarter of its speed after some hundred of them, and no longer does. The file format is the same.
