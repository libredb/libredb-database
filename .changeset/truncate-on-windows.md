---
"@libredb/libredb": patch
---

Open a database on Windows after a crash cut its last commit short. The Node adapter opened the file in append mode, and Windows does not let a file that is open in that mode be truncated. Recovery cuts an incomplete record off the end, so there `open()` failed with `EPERM: operation not permitted, ftruncate`, at every try, although nothing acknowledged was damaged. A commit that failed, on a full disk for example, could not be taken back out of the log either and led to the same.

The file is now opened for reading and writing, and each record is written at the end by its offset, as the OPFS adapter always did. A database that an earlier version refuses to open on Windows with this error opens with this one. Nothing changes in the file, and nothing on Linux and macOS.
