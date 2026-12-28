---
"@libredb/libredb": patch
---

Refuse a transaction of 2 GiB or more with `INVALID_ARGUMENT` before anything is written. Neither Node nor Bun writes that much in one call, so the commit failed, and the database was closed to every further one (`FAILED`) until it was opened again, although nothing was wrong with the disk. A `FileSystem` of your own that writes in steps did take it, but from 4 GiB on the length no longer fitted the header of the record: the commit was acknowledged, and the file never opened again (`CORRUPT_WAL`).

The database now goes on as if the body of the transaction had thrown. It does the same when there is no memory to put the commit together, and that takes one copy of the commit less than before. A database without a file has no such limit.
