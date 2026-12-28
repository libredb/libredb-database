---
"@libredb/libredb": patch
---

Fail a commit in Firefox when the origin's storage is full, instead of hanging. `write()` of Firefox's sync access handle throws nothing then and returns 0, and the OPFS adapter asked again without end, so the Worker never answered any more. Now the commit fails as in other browsers, with `code: "FAILED"`, and after a reopen every earlier commit is there. `compact()` throws the error itself, and the database goes on.

The cause is a `LibreDbError` with the new `code: "INCOMPLETE_WRITE"`, where Chromium and Safari have a `QuotaExceededError`: Firefox reports a failing disk in the same way.
