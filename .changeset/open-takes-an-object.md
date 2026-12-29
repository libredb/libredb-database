---
"@libredb/libredb": patch
---

`open("app.libredb")` from JavaScript throws `INVALID_ARGUMENT`. It opened a database in memory, and everything in it was gone with the process.
