---
"@libredb/libredb": patch
---

Keep memory and file the same when a write fails half way. When the stack ran out inside `tx.set()` or `tx.delete()`, Node could throw the `RangeError` after the data in memory had already changed. If the body caught the error, went on and committed, every read showed what the file did not have. After the next open the row was gone, or a deleted one was back, unless a `compact()` in between had written the file anew. Now a write that throws is in neither.
