---
"@libredb/libredb": minor
---

Open a database without holding its whole file in memory. Recovery used to read the log into one buffer and replay it from there, so for that moment `open()` needed the length of the file on top of the data. It now reads 4 MiB at a time, and a file full of overwritten values costs what is live in it. A log of 1 GB with 50 MB of live data peaked at 2.5 GB under Bun and 1.3 GB under Node, and now at 0.4 and 0.2 GB. It takes as long as before.

The length of a file is no longer limited by the longest buffer either: under Bun, one of more than 4 GiB could not be opened at all. A single transaction is still read whole, however long it is.

If another program changes the length of the file while it is opened, for example a backup that is still being copied, an incomplete record at its end is no longer cut off: `open()` throws `INCOMPLETE_READ` and leaves the file alone. `readonlyFileSystem()` reads up to the length the file had when it was opened, so a live writer does not disturb it.
