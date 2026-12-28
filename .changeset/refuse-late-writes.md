---
"@libredb/libredb": minor
---

Refuse a write to a transaction that has already committed. `db.transact((tx) => { ids.forEach(async (id) => tx.set(key(id), await load(id))); })` commits an empty transaction, and its callbacks write later. Such a row was there for every read until the next open, and then it was gone without an error: it never reached the file, unless a `compact()` in between wrote it there. When another transaction had run first, a mere read included, it never showed at all.

`tx.set()` and `tx.delete()` now throw `ASYNC_TRANSACTION` once their transaction has committed, and change nothing. A database in memory is no exception. In a callback that nobody awaits, as above, that is an unhandled rejection. Node ends the process with exit code 1. So does Bun, but not while a top-level `await` is pending: until then it prints the error and runs on. So a program that seemed to work can stop here: it was losing these rows.

Load first, then write in one transaction: `const rows = await Promise.all(ids.map((id) => load(id))); db.transact((tx) => rows.forEach((row, i) => tx.set(key(ids[i]), row)));`

Reads are as before: `tx.get()` and a `tx.getRange()` returned from the body still answer from the snapshot of their transaction. `kv`, `doc` and `table` over a database were never affected. Over a `tx` they are refused in the same way.
