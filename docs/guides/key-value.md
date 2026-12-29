# The key-value lens

> Part of the [LibreDB guides](./README.md). See also: [document](./document.md) ·
> [relational](./relational.md) · [catalog](./catalog.md).

The first lens is `kv`: a durable, ordered, string-keyed map over the kernel. You `open` a kernel
database and put a `kv` lens over it.

```ts
import { open, kv } from "@libredb/libredb";

// In-memory: the natural fit for tests and ephemeral use.
const db = open();

// Or file-backed and durable. Every write is appended to a write-ahead
// log and fsync'd before it returns, so a committed write survives a
// crash; reopening the same path reconstructs exactly the committed state:
//
//   const db = open({ path: "data.libredb" });

const store = kv(db);

store.set("user:1", "Ada");
store.set("user:2", "Grace");

store.get("user:1"); // "Ada"
store.get("missing"); // undefined
```

## Writes report what they changed

Every write returns a `WriteResult` (`{ changed }`), so a caller can always see what the write
actually did:

```ts
store.set("user:1", "Ada Lovelace").changed; // 1 (overwrote the existing value)

store.delete("user:2").changed; // 1 (it existed)
store.delete("user:2").changed; // 0 (already gone)
```

## Ordered scans

Keys are ordered by byte order, so reads come back in ascending key order. `range(start, end)` scans
the half-open interval `[start, end)` — `start` included, `end` excluded:

```ts
store.set("a", "1");
store.set("b", "2");
store.set("c", "3");

store.range("a", "c").toArray();
// [{ key: "a", value: "1" }, { key: "b", value: "2" }] — "c" is excluded
```

`prefix(p)` scans every key beginning with `p` — the canonical ordered-KV query:

```ts
store.prefix("user:").toArray();
// [{ key: "user:1", value: "Ada Lovelace" }]
```

A read returns a `Result`, which is **lazy and re-iterable**: nothing runs until you iterate it (or
call `toArray()`), and each pass re-runs the scan against the current state. It is no array: call
`toArray()` before you send it as JSON. Iterate it directly or materialize it:

```ts
for (const { key, value } of store.prefix("user:")) {
  console.log(key, value);
}
```

## Multi-key atomicity

Each `kv` operation auto-commits in its own transaction. When you need several writes to apply
atomically, put the lens inside one `transact()`: it commits all of the body's writes together,
or nothing if the body throws:

```ts
db.transact((tx) => {
  const inside = kv({ transact: (run) => run(tx) });
  inside.set("from", "90");
  inside.set("to", "110");
}); // both writes commit together, or neither does

db.close();
```

`tx` itself takes bytes: `tx.set(key, value)`, each a `Uint8Array`.

The body must be synchronous. Load what you need first, then write it in one transaction. A callback
that goes on after an `await` finds the transaction over, and its `tx.set()` or `tx.delete()` throws
`ASYNC_TRANSACTION`:

```ts
// Wrong: transact() returns before the first load() does.
db.transact((tx) => ids.forEach(async (id) => tx.set(key(id), await load(id))));

// Right:
const rows = await Promise.all(ids.map(async (id) => ({ id, value: await load(id) })));
db.transact((tx) => {
  for (const { id, value } of rows) tx.set(key(id), value);
});
```

The kernel speaks raw bytes on purpose; the `kv` lens is the string-ergonomic face over it.

A document or a row that you write through `kv`, under its key `<collection>:<id>`, does not reach the
[indexes](./document.md#stale_index) of its collection: the next lookup through one of them then throws
`STALE_INDEX` if they disagree.
