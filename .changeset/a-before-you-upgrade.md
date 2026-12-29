---
"@libredb/libredb": minor
---

Before you upgrade from 0.3.1. The file format is the same. These can stop a program that ran before, and each has its entry below:

- a predicate with a key that begins with `$`, with a `Date`, a `RegExp`, `NaN`, a function or `undefined` in it, or anything but an object of fields in its place;
- `NaN` or an infinity in a document or an `object` column, a `Date` as the value of an `object` column, and a document that is no JSON object;
- `tx.set()` or `tx.delete()` after the transaction has committed, and a text in place of a key or value there;
- `value.toString()` or `JSON.parse(value)` on what `tx.get()` returns when a `Buffer` went in: it is a plain `Uint8Array` at once, and not only after the next open;
- a text that begins with U+FEFF, read through `kv` and handed to `JSON.parse`;
- a column type that does not exist, and a path in place of the options of `open()`;
- a `FileSystem` of your own whose `read()` gives more or fewer bytes than it was asked for;
- in TypeScript: the values of a `Row` can be null, `ColumnType` has four members more and `ErrorCode` three, and your own `Table`, `Query` or `DocCollection` needs the new methods.

The way back: 0.3.1 reads what 0.4.0 has written, but it does not keep indexes in step (`STALE_INDEX` afterwards) and does not open a table with a nullable column. The library is larger, 8.9 kB minified and compressed instead of 5.8.
