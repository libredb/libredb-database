---
"@libredb/libredb": minor
---

Refuse a document that is not a JSON object. `put(id, undefined)` from JavaScript stored a value that is no JSON, and from then on `all()`, every `find()` and `get()` of that id threw a `SyntaxError`; after `put(id, null)` every `find()` with a field threw a `TypeError`. `put()` now throws `code: "INVALID_ARGUMENT"` for anything that JSON does not write as an object, and stores nothing. TypeScript never allowed it.
