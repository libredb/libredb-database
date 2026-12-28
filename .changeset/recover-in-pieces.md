---
"@libredb/libredb": minor
---

Open a database without holding its whole file in memory. Recovery used to read the log into one buffer and replay it from there, so for that moment `open()` needed the length of the file on top of the data. It now reads 4 MiB at a time, and a file full of overwritten values costs what is live in it. A log of 1 GB with 50 MB of live data peaked at 2.5 GB under Bun and 1.2 GB under Node, and now at 0.4 and 0.2 GB. It takes about as long as before.

The length of a file is no longer limited by the longest buffer either: under Bun, one of more than 4 GiB could not be opened at all. A single transaction is still read whole, however long it is.

If another program changes the length of the file while it is opened, for example a backup that is still being copied, an incomplete record at its end is no longer cut off: `open()` throws `INCOMPLETE_READ` and leaves the file alone. `readonlyFileSystem()` reads up to the length the file had when it was opened, so a writer that goes on appending does not disturb it. One that takes back a failed commit in the meantime can make it throw `INCOMPLETE_READ`.

For a `FileSystem` of your own: recovery now calls `read()` once for every piece of the log, at any offset, and refuses more or fewer bytes than it asked for. The array may be used again for the next call. A file system that only reads, beside a program that writes, should let `size()` return what the file held when it was opened, because recovery asks again before it cuts off an incomplete record.
