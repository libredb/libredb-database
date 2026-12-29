---
"@libredb/libredb": patch
---

`table()` refuses a column type that does not exist, such as `"int"` from JavaScript. It was recorded, then every row was refused, and no other schema could take the name of the table. In a file that has such a table the name stays taken: use another one, there is no row to lose.

The errors of `table()` and `insert()` about a wrong schema or a wrong row have `code: "INVALID_ARGUMENT"` now, as the one about `NaN` in a column had. They were plain `Error`s, and a program could not tell a bad row from a failing disk.
