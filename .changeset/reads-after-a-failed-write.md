---
"@libredb/libredb": minor
---

Reads go on after a write that failed on the disk. When a commit could not be written, because the disk or the browser's quota was full, or when the last step of `db.compact()` failed, every later `transact()` threw `FAILED` until the database was closed and opened again, a mere read included. Now `transact()` with a body that only reads returns, and so does every read of `kv`, `doc` and `table`. They give exactly what was committed before, without the write that failed.

Writing still needs a new open. A transaction that writes is refused when it would commit and changes nothing, and `compact()` is refused before it writes anything. Both throw the error of the first failure itself, so its `cause`, a full disk for example, can be seen on every later one.

A program that took a successful read for a sign that writes work again has to look at the write now.

If the file may be damaged as well, the open database is the way to the data: `docs/RELIABILITY.md` has a few lines that copy everything into a new file on another disk.
