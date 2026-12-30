# The relational lens

> Part of the [LibreDB guides](./README.md). See also: [key-value](./key-value.md) ·
> [document](./document.md) · [catalog](./catalog.md).

The `table` lens is the *typed* face over the same kernel: a table is a schema-validated collection of
rows. Where `doc` accepts any JSON object, `table` declares its columns and their types up front and
enforces them at insert. A row is stored under `<table>:<pk>`, so a table is literally a
schema-validated document collection — it reuses the document codec and the same collection-isolation
boundary.

You declare a schema (the columns, their types, and which one is the primary key) when you open the
table:

```ts
import { open, table } from "@libredb/libredb";

const db = open(); // or open({ path: "data.libredb" }) for durability

const users = table(db, "users", {
  primaryKey: "id",
  columns: { id: "string", name: "string", age: "number", active: "boolean" },
});

users.insert({ id: "1", name: "Ada", age: 36, active: true });
users.insert({ id: "2", name: "Grace", age: 45, active: false });

users.get("1"); // { id: "1", name: "Ada", age: 36, active: true }
users.get("missing"); // undefined
```

A column type is one of `"string"`, `"number"`, `"boolean"`, or `"object"` (a plain JSON object). A
`"number"` column accepts only finite numbers — `NaN` and `Infinity` are rejected at insert (JSON
cannot represent them, so they would round-trip as a schema-violating `null`). Inside an `"object"`
column they are refused as well, at any depth. What JSON makes of a value decides whether it is an
object, so a `Date` is refused there: store its text. A type with a `?` behind it is
[nullable](#nullable-columns). The `primaryKey` must name a declared `"string"` column, which becomes the
kernel key.

## Validation is strict at insert

Insert rejects a row that is missing a declared column, has a wrong-typed value, or carries a field
the schema does not declare, with `code: "INVALID_ARGUMENT"`. There is no silent coercion or
field-dropping:

```ts
users.insert({ id: "3", name: "Edsger" });
// throws: missing required column "age"

users.insert({ id: "3", name: "Edsger", age: "old", active: true });
// throws: column "age" expected number, got string

users.insert({ id: "3", name: "Edsger", age: 40, active: true, role: "ops" });
// throws: unknown column "role" (not declared in the schema of this handle)
```

## Nullable columns

A column whose type ends in `?` may hold `null`, and an insert may leave it out:

```ts
const members = table(db, "members", {
  primaryKey: "id",
  columns: { id: "string", name: "string", nick: "string?" },
});

members.insert({ id: "1", name: "Ada", nick: "countess" });
members.insert({ id: "2", name: "Grace" });

members.get("2"); // { id: "2", name: "Grace", nick: null }
members.where({ nick: null }).select("name").toArray(); // [{ name: "Grace" }]
```

A row that does not have the column reads as `null` there, for every query and for an
[index](#indexes). `undefined` is no value: leave the column out. The primary key cannot be nullable, and
there are no default values.

## Writes report what they changed

Like the other lenses, every write returns a `WriteResult` (`{ changed }`):

```ts
users.insert({ id: "1", name: "Ada Lovelace", age: 36, active: true }).changed; // 1 (overwrote)

users.delete("2").changed; // 1 (it existed)
users.delete("2").changed; // 0 (already gone)
```

`insert()` replaces the row that has the primary key already, as `put()` does. To refuse that, ask
`get()` first, in the same transaction.

## Querying — where, select, join

Reads return a chainable `Query` (which is itself a lazy, re-iterable `Result`). `where(predicate)`
takes the same predicates as document `find`: plain values, [operators](./document.md#operators) and
[paths](./document.md#paths) into an object column. Nothing is converted, so `36` does not match `"36"`.
`select(...columns)` projects each row down to the
named columns.

Each works on the rows that stand before it, so put `where` first: after `select("name")` there is no
`team` to ask for, and nothing matches. The names are not checked: a column that the schema does not have
matches nothing (with `$ne` everything), and `select` leaves it out.

```ts
const people = table(open(), "people", {
  primaryKey: "id",
  columns: { id: "string", name: "string", team: "string", active: "boolean" },
});

people.insert({ id: "1", name: "Ada", team: "research", active: true });
people.insert({ id: "2", name: "Grace", team: "research", active: false });
people.insert({ id: "3", name: "Edsger", team: "ops", active: true });

people.where({ team: "research", active: true }).select("name").toArray();
// [{ name: "Ada" }]

people.where({ team: { $in: ["ops", "sales"] } }).select("name").toArray();
// [{ name: "Edsger" }]
```

`select` and `join` take paths too. The projected row has the value under the text that was asked for:

```ts
const parcels = table(open(), "parcels", {
  primaryKey: "id",
  columns: { id: "string", address: "object" },
});

parcels.insert({ id: "p1", address: { city: "Ankara" } });
parcels.insert({ id: "p2", address: { city: "Izmir" } });

parcels.where({ "address.city": "Ankara" }).select("id", "address.city").toArray();
// [{ id: "p1", "address.city": "Ankara" }]

const depots = table(open(), "depots", { primaryKey: "id", columns: { id: "string", city: "string" } });
depots.insert({ id: "d1", city: "Izmir" });
depots.join(parcels, "city", "address.city").select("depots.id", "parcels.id").toArray();
// [{ "depots.id": "d1", "parcels.id": "p2" }]
```

`join(other, leftField, rightField)` is an inner equi-join via nested loop: it pairs each left row
with every right row whose `rightField` equals the left row's `leftField`. The result rows carry every
column of both sides, qualified as `table.column`, so the two sides never collide — and `select`/`where`
name a qualified column the same way as any other:

```ts
const orders = table(db, "orders", {
  primaryKey: "id",
  columns: { id: "string", userId: "string", total: "number" },
});

orders.insert({ id: "o1", userId: "1", total: 42 });
orders.insert({ id: "o2", userId: "1", total: 7 });

users.join(orders, "id", "userId").select("users.name", "orders.total").toArray();
// [
//   { "users.name": "Ada Lovelace", "orders.total": 42 },
//   { "users.name": "Ada Lovelace", "orders.total": 7 },
// ]
```

A `null` joins to nothing, as in SQL.

`where` is O(n) in the table size, unless an index answers it, and `join` is O(n*m), a nested loop that
uses no index. Unmatched rows on either side are dropped (inner join), and a left
key matching several right rows fans out to several result rows.

### Ordering

`orderBy(column, direction)` sorts the rows of a query, `"asc"` unless you say `"desc"`:

```ts
people.orderBy("name").select("name").toArray();
// [{ name: "Ada" }, { name: "Edsger" }, { name: "Grace" }]

people.where({ active: true }).orderBy("name", "desc").select("name").toArray();
// [{ name: "Edsger" }, { name: "Ada" }]

people.orderBy("name").orderBy("team").select("team", "name").toArray();
// [{ team: "ops", name: "Edsger" }, { team: "research", name: "Ada" }, { team: "research", name: "Grace" }]

people.orderBy("nmae").toArray();
// throws INVALID_ARGUMENT: cannot order by "nmae": a row has no string, number, boolean or null there
```

- **The order is that of `$lt` and `$gt`**, with `null` before every value: first with `"asc"`, last with
  `"desc"`.
- **Rows that are equal there keep the order they had**, so the last `orderBy` of a chain is the first
  criterion.
- **A path works too.** Where some rows have nothing under it, ask for those that do first:
  `parcels.where({ "address.city": { $gte: "" } }).orderBy("address.city")`.
- **It works on what stands before it**: after `select("name")` there is no `id` to order by.
- All rows are sorted in memory, O(n log n), with or without an index.

## Several rows in one transaction

Each operation commits on its own. To write several rows together, or rows and documents, put the lenses
inside one transaction. All of it is stored, or nothing if the body throws:

```ts
import { doc, type Store } from "@libredb/libredb";

const lines = { primaryKey: "id", columns: { id: "string", order: "string", pieces: "number" } } as const;

db.transact((tx) => {
  const inside: Store = { transact: (run) => run(tx), within: db };
  table(inside, "lines", lines).insert({ id: "1", order: "o1", pieces: 2 });
  table(inside, "lines", lines).insert({ id: "2", order: "o1", pieces: 1 });
  doc(inside, "log").add({ message: "o1 has two lines" });
});
```

A handle over `db` does not work in there: it begins a transaction of its own, which throws
`NESTED_TRANSACTION`. The [document guide](./document.md#several-documents-in-one-transaction) says the
rest.

## Changing a schema

`table()` refuses a schema that is not the one in the file. To change it, say so (in TypeScript a schema in
a variable needs `as const`, or the type `TableSchema`):

```ts
const v1 = { primaryKey: "id", columns: { id: "string", title: "string" } } as const;
const v2 = { primaryKey: "id", columns: { id: "string", title: "string", done: "boolean?" } } as const;

table(db, "tasks", v1).insert({ id: "1", title: "write" });

table(db, "tasks", v2);
// throws INVALID_ARGUMENT: table "tasks" was reopened with a schema that does not match the persisted one

const tasks = table(db, "tasks", v2, { evolve: true });
tasks.get("1"); // { id: "1", title: "write", done: null }

table(db, "tasks", v1, { evolve: true });
// throws INVALID_ARGUMENT: table "tasks" cannot evolve: column "done" is boolean? so far and not declared now

db.close();
```

- **Two changes are possible**: a new column that is nullable, and a column that becomes nullable. Every row
  fits then as it is, and none is rewritten.
- **Everything else is refused** and changes nothing: dropping or renaming a column, another type, a column
  that is nullable no longer. For such a change copy the rows into a table with another name. Nothing
  removes a table. While you are still trying things out, delete the file.
- **There is no way back.** A program that still has the old schema cannot open the table any more. Version
  0.3.1 does not know a nullable column: it refuses the table, or every insert into it. Bring all programs that
  use the file up to date together.
- **`{ evolve: true }` may stay in the code.** With the schema that is in the file it does nothing.
- **A handle from before throws** at every operation. Call `table()` again with the current schema.
- **The indexes stay**, and are compared with the rows once more. A new column can take the name of an indexed
  path: with a column `address.city` the index on that path is `STALE_INDEX`, and `createIndex()` builds it
  for the column.

## Indexes

A table has the same indexes as a collection:

```ts
people.createIndex("name", { unique: true });
people.createIndex("team");

people.where({ team: "research" }).where({ active: true }).toArray(); // the first where() uses the index

people.insert({ id: "4", name: "Ada", team: "ops", active: true });
// throws NOT_UNIQUE: "name" is unique in "people": "4" cannot have "Ada", which "1" has
```

The first `where` on the table uses an index if it asks one column for one value. What follows it,
and what stands behind `select` or `join`, filters the rows it is given. A string, number or boolean column
can be indexed, and a path into an `"object"` column. Anything else is refused with `INVALID_ARGUMENT`. The
[document guide](./document.md#indexes) says the rest: what an index holds, what `STALE_INDEX` means, and
when an index does not pay.
