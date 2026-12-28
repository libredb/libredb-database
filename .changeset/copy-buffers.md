---
"@libredb/libredb": patch
---

Copy a Node `Buffer` that is handed to `set()` or `delete()` in a transaction. The kernel promises that a caller may use its array again right after the call, but on a `Buffer` it kept a view of the same memory. Several keys set through one reused `Buffer` within a transaction left only the last one, in the file too and without an error. Of several keys deleted that way, some were back after the next open. And writing into the `Buffer` after the commit changed what `get()` answered and what `compact()` wrote into the file.

`kv`, `doc` and `table` were never affected, nor was anybody who passes a plain `Uint8Array`. What an earlier version has lost this way is not in the file, so it does not come back.

One visible change: after a `Buffer` went in, `get()` and `getRange()` returned a `Buffer` until the next open and a plain `Uint8Array` from then on. Now it is always a plain `Uint8Array`, as the types say. And a string in place of a key or value, which was stored as other bytes without a word, now throws a `TypeError`, as a number or `undefined` always did.
