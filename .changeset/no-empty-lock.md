---
"@libredb/libredb": patch
---

Leave no empty lock file behind when a process ends while it opens a database. The file was created first and what it says was worked out afterwards. A process that was killed in between, or whose stack ran out there, left a lock that names nobody, and every later open was refused with `LOCKED` until `--force`. Now nothing comes between creating the file and writing it.
