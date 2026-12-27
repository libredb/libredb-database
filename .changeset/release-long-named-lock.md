---
"@libredb/libredb": patch
---

Release the lock of a database with a long file name. `close()` moved the lock aside before deleting it, and for a file name of about 235 characters or more the name it moved to was longer than file systems allow, so the lock stayed behind and the same process could not open the database again (`LOCKED`).
