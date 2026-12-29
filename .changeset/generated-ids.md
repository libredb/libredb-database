---
"@libredb/libredb": minor
---

`doc(db, "logs").add(document)` stores a document under a new id and returns it: `{ changed: 1, id }`. The ids are 26 characters long and sort in the order in which they were made, after a restart too unless the clock was set back, so `all()` returns the documents in the order they were added. It never overwrites: if an id is taken it throws `NOT_UNIQUE`. For another scheme, or for fixed ids in a test, pass a generator: `doc(db, "logs", { newId })`.

The ids are not secrets: the time is in them, and two of the same millisecond can be neighbours. An object of your own that implements `DocCollection` needs `add()`.
