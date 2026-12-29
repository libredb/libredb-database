---
"@libredb/libredb": minor
---

Comparison operators and paths in `find()` and `where()`: `{ age: { $gte: 18, $lt: 65 } }`, `{ status: { $in: ["new", "open"] } }`, `{ "address.city": "Ankara" }`. There are `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte` and `$in`. Nothing is converted: a number is neither before nor after a text. `select()` and `join()` take paths too. A bare value still means deep equality, and a field whose name contains a dot still comes first.

Four things can stop a program that ran before. An object with a key that begins with `$` is now read as operators, and an unknown one throws `INVALID_ARGUMENT`; ask for such a value with `$eq`. A field whose own name begins with `$` is asked for in the same way, `{ $id: { $eq: "a" } }`: with a bare value it throws, so that `{ $or: [...] }`, which does not exist, is an error and not an empty result. A `Date`, a `RegExp`, a `Map`, a `Promise` that nobody awaited, `NaN`, a function or an `undefined` inside an object in a predicate throws too, where it used to find nothing, or the documents with an empty object; and so does anything in place of the predicate that is no object of fields: a function found every document. An object with a `Symbol.toStringTag` of its own was compared by its fields and throws now; `JSON.parse(JSON.stringify(value))` makes a plain one. And a predicate is copied when `find()` or `where()` is called, so changing it afterwards no longer changes the result.

One thing can find more than before: `{ "a.b": 1 }` asked for a field that is called `a.b` and for nothing else. In a document that has none it now reads `b` inside `a`.
