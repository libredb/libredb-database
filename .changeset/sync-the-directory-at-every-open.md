---
"@libredb/libredb": patch
---

Make the file's directory entry durable at every open, not only at the one that creates the file. A process killed right after it created the database, before it could fsync the directory, left that undone for good: the next open saw the file, and commits it confirmed could vanish with the file on a power loss. A file reached by a symbolic link has the directory it lies in synced, not the link's.
