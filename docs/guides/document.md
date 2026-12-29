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

db.close();
```

Documents are scoped to their collection: `doc(db, "users")` never sees a `doc(db, "orders")`
document — and the boundary is exact, so `users` and `users2` stay fully separate.

A document is a JSON object. `put()` refuses anything that JSON does not write as one (`null`, a text,
an array, a `Date`) with `code: "INVALID_ARGUMENT"`, and stores nothing. It refuses `NaN` and the
infinities inside a document in the same way, because JSON would store `null` for them. The rest is what
`JSON.stringify` makes of it: a `Date` in a field becomes its text (an invalid one becomes `null`), and a
field that is `undefined` is left out.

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
  stands where a field is named (there is no `{ $or: [...] }`), or a value that JSON cannot hold (`undefined`,
  `NaN`, a `Date`), throws `code: "INVALID_ARGUMENT"`. A `Date` is stored as its text, so ask with the text:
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

`find` is an O(n) full collection scan with an in-engine predicate — there are no secondary indexes
(a deliberate v1 omission, so you can read exactly what a query costs). Like every read it returns a
lazy, re-iterable `Result`, so you can iterate it directly or call `toArray()`.
