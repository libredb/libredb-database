---
"@libredb/libredb": patch
---

Refuse a transaction of more than 2 GB (2,000,000,000 bytes) with `INVALID_ARGUMENT` before anything is written. Neither Node nor Bun writes 2 GiB in one call, so the write of such a commit failed, and the database was closed to every further one (`FAILED`) until it was opened again, although nothing had gone wrong on the disk. With a `FileSystem` of your own that writes in steps it was worse from 4 GiB on: the length no longer fitted the header of its record, the commit was acknowledged, and the file never opened again (`CORRUPT_WAL`).

The database now goes on as if the body of the transaction had thrown. It does the same when there is no memory to put the commit together, and that takes one copy of the commit less than before. A database without a file has no such limit.
