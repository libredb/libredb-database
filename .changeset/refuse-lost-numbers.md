---
"@libredb/libredb": patch
---

Refuse a number that JSON cannot hold ([#119](https://github.com/libredb/libredb-database/issues/119)). `NaN`, `Infinity` and `-Infinity` inside a document, or inside an `object` column of a row, were stored as `null` without an error. `put()` and `insert()` now throw `code: "INVALID_ARGUMENT"` with the name of the field, at any depth, and store nothing. A `number` column refused them already, and that error has the same code now.

This can stop a program that ran before: it was losing these numbers. Store `null` yourself where that is what you mean. A field that holds a `Date` is still stored as its text, and one that is `undefined` is still left out.
