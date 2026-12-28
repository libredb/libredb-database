---
"@libredb/libredb": patch
---

Refuse a transaction of 4 GiB or more with `INVALID_ARGUMENT` before anything is written. A record gives its length in 32 bits, and nothing checked that it fits. Under Node and Bun the write of such a commit failed, and the database was closed to every further one (`FAILED`) until it was opened again, although nothing had gone wrong on the disk. With a `FileSystem` of your own that can write that much it was worse: the commit was acknowledged, and the file never opened again (`CORRUPT_WAL`).

The database now goes on as if the body of the transaction had thrown. It does the same when there is no memory to put the commit together, and that takes one copy of the commit less than before. A database without a file has no such limit.
