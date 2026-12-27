---
"@libredb/libredb": patch
---

Open a database of 2 GiB or more under Node. Node refuses to read that much in one call, so a file that had grown past it took every commit and then never opened again: `open()` failed with `ERR_OUT_OF_RANGE`, and `readonlyFileSystem()` and the CLI's read commands with `ERR_FS_FILE_TOO_LARGE`. Nothing in such a file is damaged. It is now read in steps, and memory is the limit again.

`readonlyFileSystem()` also reads through the descriptor it opened. A compaction that puts another file at the path meanwhile no longer makes the open fail.
