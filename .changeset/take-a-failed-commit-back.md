---
"@libredb/libredb": patch
---

Take a commit that failed back out of the log. When the fsync of a commit failed, `transact()` threw `FAILED` and the whole record stayed in the file, so the next open found the commit it had reported as failed. Worse, after a failed fsync such a record can be read back and never reach the disk: a database that was reopened and went on behind it lost every later commit when the power went, and refused to open with `CORRUPT_WAL`.

The log is now cut back to where it was, and fsynced, before the error reaches the caller. The database still latches until it is closed and reopened, because on a disk that has just failed the cut can fail as well.
