---
"@libredb/libredb": patch
---

Notice every read and write that fails in Firefox. Its sync access handle throws nothing when the storage is full or the disk fails, and the count it returns can be wrong. The OPFS adapter believed it:

- With the origin's quota used up, a commit hung the Worker for good.
- With the disk itself full, commits were acknowledged and lost.
- With a disk that could not be read, `open()` could take the rest of the log for a commit that a crash had cut short, and cut it off.

Now the adapter checks that the bytes are there. A commit fails as in other browsers, with `code: "FAILED"`, and after a reopen every earlier commit is there. `open()` throws and leaves the file alone. The error, or its cause, is a `LibreDbError` with `code: "INCOMPLETE_READ"` or the new `"INCOMPLETE_WRITE"`, where Chromium and Safari throw one of their own.
