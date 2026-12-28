---
"@libredb/libredb": minor
---

Let `db.compact()` work in the browser, on OPFS. A sync access handle stands for one file and cannot be renamed over another, so until now `compact()` threw `INVALID_ARGUMENT` there, and every overwritten value and deleted key counted against the origin's quota for good. The adapter now does it inside the one file: it writes the new log behind the old one, copies it to the front and cuts the rest off. An application opens its database as before, and when to compact is still its decision.

It needs room for a second copy of the live data while it runs. If the quota does not have that, the browser's `QuotaExceededError` comes through, in Firefox a `LibreDbError` with `code: "INCOMPLETE_WRITE"`, and the database goes on with the log it had. A crash at any moment leaves the old log or the new one complete, and the next `open()` finishes what was begun; `onRecovery` may then report bytes that belonged to no commit. A file that was interrupted in the last part of a compaction is refused as `UNSUPPORTED_VERSION`, and left alone, by Node, the CLI and earlier versions (from 0.2 on) until this adapter has opened it once.
