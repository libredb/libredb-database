---
"@libredb/libredb": minor
---

Nullable columns, evolution and `orderBy()` for tables. A column type can end in `?` (`"string?"`): such a column may hold null, may be left out of an insert, and reads as null where a row does not have it. `table(db, name, schema, { evolve: true })` changes the schema of an existing table if every row fits as it is: new columns have to be nullable, and a column may become nullable. Everything else is refused, and without the option any difference still throws. `orderBy(column, "desc")` sorts the rows of a query; null comes before every value.

For TypeScript: the values of a `Row` can now be null, so code that takes `row.name` as one of the four types has to deal with it, and a `switch` over `ColumnType` has four cases more. An object of your own that implements `Table` or `Query` needs `orderBy`. After an evolution, a handle from before it throws; call `table()` again. The error for a schema that does not match is a `LibreDbError` with the code `INVALID_ARGUMENT` now.

An `"object"` column refuses what JSON does not write as an object, such as a `Date`, which was stored as a text until now. Version 0.3.1 refuses to open a table with a nullable column, because its schema does not match.
