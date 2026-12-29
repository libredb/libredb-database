---
"@libredb/libredb": minor
---

Secondary indexes. `createIndex("email")` on a collection or a table makes `find({ email })` and `where({ email })` read the documents that have the value instead of all of them, and `createIndex("email", { unique: true })` refuses a second document with the same value (`NOT_UNIQUE`). An index holds strings, numbers, booleans and null, also under a path such as `address.city`. It answers a predicate that asks one field for one value, `{ email: "a" }` or `{ email: { $eq: "a" } }`; everything else is a scan, as before. `catalog(db).get(name).indexes` lists them, `dropIndex` removes one, and `libredb inspect` and `libredb doctor` show them.

`kv`, a raw `transact()`, the CLI and every earlier version write documents without touching their indexes. So an index is compared with its documents once after each open, and if they disagree a lookup throws `STALE_INDEX`; `createIndex` with the same arguments builds it again. After a raw `transact()` into an indexed collection, call it yourself, for each index, or write through the lens inside the transaction: `doc({ transact: (run) => run(tx), within: db }, "people")`. Each index is one more record for each document, in memory and in the file.

`ErrorCode` has `NOT_UNIQUE` and `STALE_INDEX` now, and an object of your own that implements `DocCollection` or `Table` needs the two methods.
