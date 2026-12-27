---
"@libredb/libredb": patch
---

Open a database whose last commit a power loss left as zeros. A file system can record the new size of a file before it writes the bytes: ext4 does so with its default settings when a commit fits into the file's last block. When the power went in between, the file ended in zeros, recovery took them for damage, and the database refused to open with `CORRUPT_WAL` until somebody cut the file by hand, although nothing acknowledged was in that part.

Zeros up to the end of the file are now the torn tail they are: cut off, and reported through `onRecovery`. In front of anything else they are still refused as corruption. Files written by v0.1.x, which have no checksum of the record header, are read as before.
