---
"@libredb/libredb": minor
---

Comparison operators and paths in `find()` and `where()`: `{ age: { $gte: 18, $lt: 65 } }`, `{ status: { $in: ["new", "open"] } }`, `{ "address.city": "Ankara" }`. There are `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte` and `$in`. Nothing is converted: a number is neither before nor after a text. `select()` and `join()` take paths too. A bare value still means deep equality, and a field whose name contains a dot still comes first.

Three things can stop a program that ran before. An object with a key that begins with `$` is now read as operators, and an unknown one throws `INVALID_ARGUMENT`; ask for such a value with `$eq`. A `Date`, `NaN` or a function in a predicate throws too, where it used to find nothing, or the documents with an empty object. And a predicate is copied when `find()` or `where()` is called, so changing it afterwards no longer changes the result.
