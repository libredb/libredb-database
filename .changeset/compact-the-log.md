---
"@libredb/libredb": minor
---

Add `db.compact()`, which rewrites the log to hold the committed state and nothing else. The log is append-only, so until now every overwritten value and deleted key stayed in the file for good, and every open replayed them all.

The live data is written to a second file beside the log, fsynced, and renamed over it, so a crash at any moment leaves the old log or the new one, each complete. The file keeps its owner and permissions, and a headerless v0.1.x file comes out in the current format. A full disk surfaces as an error and the database goes on with the log it had; only a failure to put the new log in place latches it (`FAILED`), as a failed commit does. Nothing compacts by itself: the call is synchronous, and when to make it is the application's decision.

In memory it is a no-op. A `FileSystem` of your own supports it through the new optional `WalFile.rewrite()`; without that (OPFS, the read-only filesystem) `compact()` throws `INVALID_ARGUMENT`. `RewriteFile` is a new exported type, and code that implements the whole `Database` interface needs the new method. A lens still needs nothing but `transact`.
