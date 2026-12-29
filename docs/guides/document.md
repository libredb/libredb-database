# The document lens

> Part of the [LibreDB guides](./README.md). See also: [key-value](./key-value.md) ·
> [relational](./relational.md) · [catalog](./catalog.md).

The `doc` lens is the JSON face over the same kernel: a *collection* of JSON documents, each stored
under a string `id`. Where `kv` stores strings, `doc` stores objects — numbers stay numbers, and
nested objects and arrays survive the round-trip.

```ts
import { open, doc } from "@libredb/libredb";

const db = open(); // or open({ path: "data.libredb" }) for durability

const users = doc(db, "users");

users.put("1", { name: "Ada", age: 36, active: true });
users.put("2", { name: "Grace", age: 45, active: false });

users.get("1"); // { name: "Ada", age: 36, active: true }
users.get("missing"); // undefined
```

Documents are scoped to their collection: `doc(db, "users")` never sees a `doc(db, "orders")`
document — and the boundary is exact, so `users` and `users2` stay fully separate.

A document is a JSON object. `put()` refuses anything that JSON does not write as one (`null`, a text,
an array, a `Date`) with `code: "INVALID_ARGUMENT"`, and stores nothing. It refuses `NaN` and the
infinities inside a document in the same way, because JSON would store `null` for them. The rest is what
`JSON.stringify` makes of it: a `Date` in a field becomes its text (an invalid one becomes `null`), and a
field that is `undefined` is left out.

In TypeScript a document is a `Doc`, an object with any fields. A value whose type is an `interface` does
not fit, because an interface has no index signature: declare it with `type`, or pass a copy,
`put("1", { ...person })`. What you read is a `Doc` again: `users.get("1") as Person | undefined`.

## Generated ids

`add()` stores a document under a new id and tells you which:

```ts
const logs = doc(db, "logs");

const first = logs.add({ message: "started" }); // { changed: 1, id: "01kb1m04s6..." }
logs.add({ message: "ready" });

logs.get(first.id); // { message: "started" }
logs.all().toArray().map((entry) => entry.doc.message); // ["started", "ready"]
```

- **An id is 26 characters long and sorts behind the earlier ones**, so `all()` returns the documents in the
  order in which they were added. That holds within one process, also if its clock is set back. After a
  restart it holds as long as the clock was not set back.
- **It never overwrites.** If the id is taken, `add()` throws `code: "NOT_UNIQUE"` and stores nothing.
- **An id is no secret**: the time is in it, and two of the same millisecond can be neighbours.

For another scheme, or for ids that a test can expect, pass a generator:

```ts
let n = 0;
const events = doc(db, "events", { newId: () => `e${++n}` });
events.add({ kind: "click" }); // { changed: 1, id: "e1" }

const tokens = doc(db, "tokens", { newId: () => crypto.randomUUID() });
```

## Writes report what they changed

Like the kv lens, every write returns a `WriteResult` (`{ changed }`):

```ts
users.put("1", { name: "Ada Lovelace", age: 36 }).changed; // 1 (overwrote the existing document)

users.delete("2").changed; // 1 (it existed)
users.delete("2").changed; // 0 (already gone)
```

## Scanning and finding

`all()` returns every document in the collection as `{ id, doc }` rows, in ascending `id` (byte)
order:

```ts
const people = doc(open(), "people");

people.put("1", { name: "Ada", team: "research", active: true });
people.put("2", { name: "Grace", team: "research", active: false });
people.put("3", { name: "Edsger", team: "ops", active: true });

people.all().toArray();
// [
//   { id: "1", doc: { name: "Ada", team: "research", active: true } },
//   { id: "2", doc: { name: "Grace", team: "research", active: false } },
//   { id: "3", doc: { name: "Edsger", team: "ops", active: true } },
// ]
```

`find(predicate)` returns the documents that match every field of the predicate. A plain value asks for
an equal one, and equality is deep and type-sensitive: `1` does not match `"1"`:

```ts
people.find({ team: "research", active: true }).toArray();
// [{ id: "1", doc: { name: "Ada", team: "research", active: true } }]
```

### Operators

An object whose keys begin with `$` asks for more than an equal value. Several operators on one field
must all hold:

```ts
const members = doc(open(), "members");

members.put("1", { name: "Ada", age: 36, address: { city: "London" } });
members.put("2", { name: "Grace", age: 45, address: { city: "Arlington" } });
members.put("3", { name: "Edsger" });

members.find({ age: { $gte: 18, $lt: 40 } }).toArray(); // Ada
members.find({ name: { $in: ["Grace", "Edsger"] } }).toArray(); // Grace and Edsger
members.find({ age: { $ne: 36 } }).toArray(); // Grace and Edsger, who has no age
```

| Operator | Matches |
|---|---|
| `$eq` | a deeply equal value, like a plain one |
| `$ne` | everything `$eq` does not match |
| `$gt` | a larger number, a later text, or `true` for `false` |
| `$gte` | the same, or an equal value |
| `$lt` | a smaller number, an earlier text, or `false` for `true` |
| `$lte` | the same, or an equal value |
| `$in` | a value deeply equal to one in the list |

- **Nothing is converted.** `{ $gt: 1 }` does not match the text `"2"`. Text is ordered by code point, as
  the keys are.
- **A missing field matches only `$ne`.** It is not `null` either: `{ age: null }` finds a stored `null`.
- **A value that has a key with `$` itself is asked for with `$eq`:** `{ ref: { $eq: { $id: "a" } } }`. So is a
  field whose name begins with it: `{ $id: { $eq: "a" } }`.
- **What cannot be asked is an error**, at the call and not at the first row: an unknown operator, one that
  stands where a field is named (there is no `{ $or: [...] }`), a value that JSON cannot hold (`undefined`,
  `NaN`, a `Date`, a `RegExp`), or anything in place of the object, such as a function, throws
  `code: "INVALID_ARGUMENT"`. A `Date` is stored as its text, so ask with the text:
  `{ at: { $gte: since.toISOString() } }`.

### Paths

A dot leads into a nested object:

```ts
members.find({ "address.city": "London" }).toArray(); // Ada
```

- **A field that is called exactly like that comes first.** In `{ "a.b": 1, a: { b: 2 } }` the path `a.b`
  reads `1`.
- **Of several names that could be the first step, the longest one that exists is taken**, and there is no
  second try. In `{ "a.b": 5, a: { b: { c: 1 } } }` the path `a.b.c` reads nothing.
- **An array is a value, not a step.** `tags.0` reads nothing. Ask for the whole list, or filter the rows in
  JavaScript.
- **A very long path is slow**: one with 10,000 dots took 16 milliseconds for each document under Bun and
  130 under Node. Limit the length where strangers choose the names of the fields.

Without an index `find` is an O(n) full collection scan with an in-engine predicate. Like every read it
returns a lazy, re-iterable `Result`, so you can iterate it directly or call `toArray()`.

## Indexes

An index lets `find` read the documents that have a value instead of all of them:

```ts
import { catalog } from "@libredb/libredb";

const contacts = doc(db, "contacts");

contacts.put("1", { email: "ada@x.io", address: { city: "London" } });
contacts.put("2", { email: "grace@x.io", address: { city: "Arlington" } });

contacts.createIndex("email", { unique: true }).changed; // 2 (index entries written)
contacts.createIndex("address.city");

contacts.find({ email: "ada@x.io" }).toArray(); // reads one document

contacts.put("9", { email: "ada@x.io" });
// throws NOT_UNIQUE: "email" is unique in "contacts": "9" cannot have "ada@x.io", which "1" has

catalog(db).get("contacts")?.indexes;
// [{ field: "email", unique: true }, { field: "address.city", unique: false }]

contacts.dropIndex("address.city").changed; // 2 (index entries removed)
```

**The one rule:** a predicate that asks one field for one string, number, boolean or null uses the index on
that field. `{ email: "ada@x.io" }` and `{ email: { $eq: "ada@x.io" } }` are the same question. Every other
predicate is a scan: other operators, several fields, objects, arrays. The answer is the same either way,
and so is its order.

- **Every write through `doc()` or `table()` keeps the indexes right**, in the transaction that writes the
  document. That holds for every handle, because the file says which indexes there are.
- **An index holds strings, numbers, booleans and null.** A document without the field, or with an object
  or an array in it, has no entry. Asking for an object or an array is a scan, so nothing is missed.
- **`unique` refuses a second document with the same value** with `code: "NOT_UNIQUE"`, and stores nothing.
  `null` and a missing field are no duplicates. An object or an array in a unique field is refused with
  `INVALID_ARGUMENT`, because the index could not tell a second one.
- **`createIndex()` on documents that already break the rule** throws as well, and creates nothing.

### `STALE_INDEX`

Some writers know nothing of indexes: `kv`, a raw `transact()`, the CLI's `set`, `delete` and `import`, the
editor of LibreDB Studio 2.8.0, and every version of this package before indexes. They write a document
and leave its entries as they were. So an index is compared with its documents before its first answer
after each open, and a unique one also before the first `put`. If they disagree, the call throws
`code: "STALE_INDEX"` instead of a wrong answer. Everything that does not ask the index goes on working.

The way out is in the message: `createIndex()` with the arguments the index was created with. It builds the
index again. If a value is there twice by now under a unique index, it throws `NOT_UNIQUE` and names the
two documents. Then call `dropIndex()`, correct one of them with `put()`, and create the index again. In
this order, because `put()` is refused as long as a unique index is stale.

For a table there is one more cause: a new column that took over the name of an indexed path, see
[changing a schema](./relational.md#changing-a-schema).

What `kv` writes in the same process is noticed. **What a raw `db.transact()` writes after the comparison
is not**, until the next open: a lookup can then miss a document, and a unique index can let a second one
with the same value in. Nor is what a second copy of this package writes to the same database object, if it
uses `kv` or is older than indexes: a dependency can bring such a copy, and a bundler can make one. Write
with the lens inside the transaction instead (below), or call `createIndex()` again afterwards for every
index of the collection.

### When an index does not pay

The first lookup after an open, or after `createIndex()` has built an index, costs about two to five scans:
in our measurements two to three when the documents were written in ascending order of their ids, and four
to five in random order. After that a lookup takes a fraction of a millisecond. So a short process that asks
once is faster without an index. An index is also one more record for each document, in memory and in the
file, and every open reads it. And a value that most documents have is no faster through an index: where all
100,000 had it, a lookup took up to one and a half times as long as a scan.

## Several documents in one transaction

Each operation commits on its own. To write several documents together, put the lens inside one
transaction of the kernel. All of it is stored, or nothing if the body throws:

```ts
db.transact((tx) => {
  const inside = doc({ transact: (run) => run(tx), within: db }, "contacts");
  inside.put("3", { email: "edsger@x.io" });
  inside.put("4", { email: "barbara@x.io" });
});

db.close();
```

- **An error that you catch inside leaves the rest as it is.** A `put()` that is refused has changed
  nothing, and what you wrote before and after it is committed.
- **`within` names the database the transaction belongs to.** An index that was compared for the database is
  then not compared again. Without it every transaction that needs an index compares it with all documents.
- **Such an object is for this one transaction.** A store is a database or one transaction. Do not keep one
  that joins whatever transaction is running, nor one that stands for a database you close and open again: it
  would count as compared, whatever was written in between. Make a new one for each open.
