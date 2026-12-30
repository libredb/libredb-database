# LibreDB in the browser

LibreDB is an **embedded, in-process database**. In a web app that means it runs
*inside the page* (or a Web Worker) — there is **no server, no backend, no network
round-trip**. You `import` it, `open()` a database, and read/write through the
lenses, exactly like on Node, except the bytes live in the browser instead of on
a server's disk.

This guide explains how a web app (React, Vite, Astro, Next.js, plain ESM, …)
uses LibreDB directly in the browser, the two storage modes, the one hard rule
(OPFS needs a Web Worker), the framework-specific gotchas (mostly SSR), and how
much data you can actually keep there (§7).

> TL;DR: import from `@libredb/libredb/browser`. `open()` is **in-memory** and
> works anywhere. For **durable** storage, run LibreDB **in a Web Worker** and
> back it with an OPFS sync access handle. There is no backend in either case.

---

## 1. Install and import

```sh
npm install @libredb/libredb   # or: bun add / pnpm add / yarn add
```

Always import the **browser entry** in browser code:

```ts
import { open, kv, doc, table, opfsFileSystem } from "@libredb/libredb/browser";
```

Why the explicit `/browser` subpath?

- It is built to import **nothing** from `node:`, so it bundles cleanly for the
  browser.
- Its `open` is typed with `BrowserOpenOptions` — `fs` is **required when you pass
  a `path`** (the browser has no default filesystem), so a mistake is a *compile*
  error instead of a runtime surprise.

The bare `@libredb/libredb` entry also resolves to the browser build at runtime
(via the package's `browser` export condition), but TypeScript will usually show
you the Node types for it unless you enable the `browser` condition
(`customConditions`). Importing `@libredb/libredb/browser` keeps types and runtime
in step. Use it.

---

## 2. The two storage modes

| Mode | How | Where it runs | Survives reload? |
| --- | --- | --- | --- |
| **In-memory** | `open()` | Anywhere (main thread, Worker, SSR) | No — gone on reload |
| **Durable (OPFS)** | `open({ path, fs: opfsFileSystem(handle) })` | **Web Worker only** | Yes — persists in the origin's OPFS |

Both are fully embedded — no backend either way. The synchronous LibreDB kernel
maps onto an OPFS **sync access handle** (whose `read`/`write`/`getSize`/
`truncate`/`flush` are synchronous), which is why durable browser storage works
with no async core. Sync access handles are only available **inside a dedicated
Web Worker**, so durable LibreDB *must* live in a Worker.

One honest caveat on the word *durable*: the kernel's durability point maps to
the handle's `flush()`, and the OPFS specification does not promise that
`flush()` carries POSIX-`fsync` strength against **power loss** — the browser's
storage layer decides when bytes reach stable media. In practice a committed
write survives a tab crash, a page reload, and a browser restart; what a sudden
power cut can lose is browser-and-OS dependent. Treat OPFS durability as "as
strong as the browser's flush", not as a battery-backed guarantee (the tests in
real browsers kill the browser, but cannot cut the power: §9). Storage may also
be evicted under pressure unless you request persistence, and the database has
size limits well below the browser's quota — both are in §7.

---

## 3. In-memory: the 30-second start (main thread)

Good for tests, demos, ephemeral UI state, or "I'll just use a `Map`" cases that
want real queries. No Worker, no setup:

```ts
import { open, kv, table } from "@libredb/libredb/browser";

const db = open(); // in-memory; lives only until the page reloads

kv(db).set("greeting", "hello");
kv(db).get("greeting"); // "hello"

const users = table(db, "users", {
  primaryKey: "id",
  columns: { id: "string", name: "string", age: "number" },
});
users.insert({ id: "1", name: "Ada", age: 36 });
users.where({ age: 36 }).select("name").toArray(); // [{ name: "Ada" }]
```

That's it — this runs on the main thread, in any framework, with no special
configuration.

---

## 4. Durable: persist to OPFS (in a Web Worker)

For data that survives reloads, store it in the **Origin Private File System
(OPFS)** — a private, per-origin filesystem built into modern browsers. The
database file lives there; still no server.

The shape of a real app: a Worker **owns** the database (it holds the one OPFS
handle and runs every transaction), and the UI talks to it with `postMessage`.

> Requirements: a **secure context** (HTTPS, or `localhost`) and a browser with
> OPFS sync access handles (Chrome/Edge 102+, Firefox 111+, Safari 16.4+; check
> caniuse for the current matrix). One file can be opened by **one** sync access
> handle at a time — LibreDB is single-writer (see §6).

### 4.1 The worker — `db.worker.ts`

```ts
/// <reference lib="webworker" />
import { open, kv, type Database, opfsFileSystem } from "@libredb/libredb/browser";

let db: Database;

// Acquiring the handle is async and happens ONCE; using it (and the kernel) is
// synchronous, so the database itself stays sync.
const ready = (async () => {
  const root = await navigator.storage.getDirectory();
  const file = await root.getFileHandle("app.libredb", { create: true });
  const handle = await file.createSyncAccessHandle(); // exclusive, Worker-only
  db = open({ path: "app.libredb", fs: opfsFileSystem(handle) });
})();

// A tiny request/response protocol. Swap in your own ops or a library like Comlink.
self.onmessage = async (event: MessageEvent) => {
  const { id, op, args } = event.data;
  try {
    await ready; // inside: if the database did not open, whoever asks hears why
    let result: unknown;
    switch (op) {
      case "set":
        result = kv(db).set(args.key, args.value);
        break;
      case "get":
        result = kv(db).get(args.key);
        break;
      case "scan":
        result = kv(db).prefix(args.prefix).toArray();
        break;
      default:
        throw new Error(`unknown op: ${op}`);
    }
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: (error as Error).message });
  }
};
```

The first line is for TypeScript, which knows `createSyncAccessHandle()` only from its
`webworker` library. It needs `skipLibCheck`, as in Vite's template. Without that, give the
worker a `tsconfig.json` of its own with `"lib": ["ES2023", "WebWorker"]`.

### 4.2 The main thread — a small client

```ts
const worker = new Worker(new URL("./db.worker.ts", import.meta.url), { type: "module" });

function call<T>(op: string, args: unknown = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const onMessage = (event: MessageEvent) => {
      if (event.data.id !== id) return;
      worker.removeEventListener("message", onMessage);
      event.data.error ? reject(new Error(event.data.error)) : resolve(event.data.result);
    };
    worker.addEventListener("message", onMessage);
    worker.postMessage({ id, op, args });
  });
}

await call("set", { key: "user:1", value: "Ada" });
await call<string | undefined>("get", { key: "user:1" }); // "Ada" — and still there after reload
```

`new Worker(new URL("./db.worker.ts", import.meta.url), { type: "module" })` is the
standard, bundler-friendly way to load a module worker; Vite, webpack/Next, and
esbuild all understand it.

> Prefer not to hand-roll the protocol? [Comlink](https://github.com/GoogleChromeLabs/comlink)
> wraps the Worker so you can `await dbApi.set("user:1", "Ada")` directly. LibreDB
> doesn't depend on it — it's just a nicer ergonomics layer over the same
> Worker boundary.

---

## 5. Framework guides

The only cross-cutting issue is **server-side rendering (SSR)**: frameworks like
Next.js and Astro render components on the server (Node), where `window`,
`navigator.storage`, and `Worker` don't exist. So browser-database code must run
**client-side only** — and durable (OPFS) code must additionally be in a Worker.

### Vite / React / SvelteKit (client) / SolidStart — client components

In a client component, set up the worker after mount:

```tsx
import { useEffect, useState } from "react";

export function useLibreDb() {
  const [api, setApi] = useState<ReturnType<typeof makeClient> | null>(null);
  useEffect(() => {
    const worker = new Worker(new URL("./db.worker.ts", import.meta.url), { type: "module" });
    setApi(makeClient(worker)); // makeClient wraps `call()` from §4.2
    return () => worker.terminate();
  }, []);
  return api;
}
```

Vite handles the `new Worker(new URL(...))` form out of the box, including in
production builds.

### Next.js (App Router) — keep it on the client

LibreDB browser code must not run during SSR. Two rules:

1. Mark the component `"use client"`.
2. Touch `navigator.storage` / create the `Worker` only inside `useEffect`
   (never during render), so it never executes on the server.

```tsx
"use client";
import { useEffect, useRef } from "react";

export default function Notes() {
  const workerRef = useRef<Worker>();
  useEffect(() => {
    workerRef.current = new Worker(new URL("./db.worker.ts", import.meta.url), { type: "module" });
    return () => workerRef.current?.terminate();
  }, []);
  // ... render UI, send ops to workerRef.current
}
```

If you only need **in-memory** LibreDB (no OPFS), you can `open()` directly in a
client component's `useEffect` without a Worker. For **durable** data, use the
Worker as above. (Tip: a `dynamic(() => import("./Notes"), { ssr: false })` import
also guarantees the module never loads on the server.)

### Astro — client islands

Astro is server-first; put the database in a hydrated island or a client script:

```astro
---
// component frontmatter runs at build/SSR time — no LibreDB here
---
<my-notes></my-notes>
<script>
  import { open, kv } from "@libredb/libredb/browser";
  const db = open();               // in-memory island state
  kv(db).set("opened", String(Date.now()));
  // for durable data, spawn the Worker from this client script instead
</script>
```

Use a framework island with `client:only="react"` (so it never SSRs) when
embedding a React/Vue/Svelte component that owns the Worker.

### Plain ESM / no framework

Import the browser entry directly from an esm.sh-style CDN or your bundle:

```html
<script type="module">
  import { open, kv } from "https://esm.sh/@libredb/libredb@0.4.0/browser";
  const db = open();
  kv(db).set("k", "v");
</script>
```

For durable storage, point a `new Worker(...)` at a module that does the OPFS
setup from §4.1.

---

## 6. Constraints and gotchas

- **OPFS is single-writer.** `createSyncAccessHandle()` takes an **exclusive** lock
  on the file — only one handle per file at a time. So one Worker owns the database;
  a second tab/Worker cannot open the same file concurrently: its
  `createSyncAccessHandle()` throws a `NoModificationAllowedError`, in Safari an
  `InvalidStateError`. §6.1 shows what an app in several tabs does.
  This matches LibreDB's single-writer model: on Node the kernel
  enforces it with an exclusive `<path>.lock` file (a second `open` throws
  `LOCKED`); in the browser the sync access handle's own exclusivity provides
  the same guarantee, so the OPFS adapter needs no lock file. It is the
  foundation, not a server.
- **OPFS needs a Worker and a secure context.** Sync access handles exist only in
  dedicated Web Workers, over HTTPS or `localhost`. In-memory `open()` has neither
  requirement.
- **Persistence can be evicted.** OPFS data is per-origin and may be cleared by the
  browser under storage pressure unless you request persistent storage. How much
  space you get, how to ask for it, and what happens when it runs out are in §7.
- **The file grows with every write.** Overwritten values and deleted keys stay in it and count against
  the origin's quota until you call `db.compact()`. When to call it and what it needs is in §7.5. (In
  memory it is a no-op.)
- **Hold on to the file while its handle is made.** If the `FileSystemFileHandle` is garbage-collected
  before `createSyncAccessHandle()` is through, Chrome (seen in 159) never settles that promise, and the
  Worker waits forever. A helper that chains the two calls,
  `(await root.getFileHandle(name)).createSyncAccessHandle()`, invites that now and then. Keep the file
  in a variable, as in §4.1.
- **In-memory is ephemeral.** `open()` data vanishes on reload — by design.
- **Release the handle.** Call `db.close()` (which closes the sync access handle)
  when you're done, e.g. on `worker` teardown, so the file's exclusive lock is
  freed for the next session.
- **It's still LibreDB.** All lenses behave exactly as documented in the
  [guides](./guides/) — kv, document, relational, and the catalog. The browser
  changes *where the bytes live*, not the API.

### 6.1 Several tabs

One tab owns the database, and the browser picks it: the Worker of every tab asks for the
same lock, one gets it, and the next one when that tab is closed. In the Worker of §4.1,
`ready` becomes:

```ts
const ready = new Promise<void>((resolve, reject) => {
  navigator.locks
    .request("app.libredb", async () => {
      db = open({ path: "app.libredb", fs: opfsFileSystem(await acquire()) });
      resolve();
      await new Promise(() => {}); // keep the lock until this tab is closed
    })
    .catch(reject);
});

// In Firefox the lock can come a moment before the closed tab has let go of the file.
async function acquire(): Promise<FileSystemSyncAccessHandle> {
  for (let tries = 0; ; tries++) {
    try {
      const root = await navigator.storage.getDirectory();
      const file = await root.getFileHandle("app.libredb", { create: true });
      return await file.createSyncAccessHandle();
    } catch (error) {
      if (tries === 100) throw error; // after two seconds it is something else
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}
```

What a tab asks before it is the owner waits until it is. To answer sooner, pass the
request on to the owner, over a `BroadcastChannel` for example.

With a single tab this is the safer form as well. After a reload in the middle of long
work the old Worker can keep the file a while longer (seen in Chromium and WebKit), and
the code of §4.1 then fails until the next reload.

A `SharedWorker` cannot be the owner: Chromium and Firefox have no
`createSyncAccessHandle()` in one.

---

## 7. Storage limits and persistence

"How big can my database be in the browser, and will it survive?" Three
different ceilings answer that, and they are not the same number:

1. **Memory** — the whole store lives in RAM. This is the real limit today.
2. **WAL growth** — the file grows with write *history*, not just live data,
   until you compact it.
3. **The origin's storage quota** — usually the largest of the three, and the
   only one people expect.

Quota is the number everyone asks about; memory is the number that actually
stops you. Both are below.

### 7.1 The quota: OPFS is not `localStorage`

The 5-10 MB figure you remember belongs to **Web Storage** (`localStorage` /
`sessionStorage`) and does not apply here. OPFS draws on the Storage Standard's
per-origin quota pool — shared with IndexedDB and the Cache API — and that pool
is a fraction of the *disk*, not a handful of megabytes.

Approximate per-origin quotas. These are browser *policy*: they vary by browser,
version, device, and free disk space, so treat them as orientation and measure at
runtime (§7.2) rather than budgeting against the table.

| Browser | Best-effort (the default) | With persistent storage granted |
| --- | --- | --- |
| Chrome / Edge (Chromium) | up to ~60% of total disk | the same ~60% |
| Firefox | the smaller of ~10% of disk **or 10 GiB** | up to ~50% of disk (capped at 8 TiB) |
| Safari / WebKit (macOS 14+, iOS 17+) | ~60% of disk in the browser; ~15% for a non-browser app embedding web content | the same |

Two details that catch people out: Firefox's best-effort mode is capped at
**10 GiB** however large the disk is, and all origins of one site share that cap;
and in WebKit a cross-origin iframe gets roughly a tenth of its parent's quota.
Eviction is also all-or-nothing — an origin's storage is dropped as a whole, never
partially.

Reference: MDN,
[Storage quotas and eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria).

### 7.2 Ask the browser: `navigator.storage.estimate()`

The runtime number is worth more than any table, and it works in the Worker that
owns the database:

```ts
// Window and Worker, secure contexts only.
const { usage = 0, quota = 0 } = await navigator.storage.estimate();
console.log({ usage, quota, headroom: quota - usage });
```

Two caveats. The values are deliberately imprecise — browsers pad and deduplicate
them — so use them for headroom decisions ("am I near the edge?"), never as an
exact byte budget. And `usage` covers the **whole origin**, IndexedDB and Cache
API included, not just your `.libredb` file.

### 7.3 Persistent storage and eviction

By default an origin's storage is **best-effort**: under disk pressure the
browser evicts least-recently-used origins, and an evicted origin loses
everything at once. **Persistent** storage takes the origin out of that sweep —
it is then cleared only by explicit user action.

You ask for it with `navigator.storage.persist()`. Two facts to design around:

- **It is a request, not a switch.** The browser decides by its own rules
  (Firefox prompts; Chromium decides from engagement signals; WebKit refuses it to
  most sites, see below). Read the boolean it resolves to and handle `false`.
- **It is a `Window` method.** `persist()` is not exposed in workers, so it
  cannot be called from the database Worker. `persisted()` and `estimate()`
  *are* worker-exposed.

So the persist call belongs in the **main-thread half of the Worker setup** from
§4.2, next to where the Worker is spawned:

```ts
// main thread — alongside creating the DB worker
const worker = new Worker(new URL("./db.worker.ts", import.meta.url), { type: "module" });

// persist() exists only on Window: call it here, never inside the Worker.
if (navigator.storage?.persist) {
  const granted = await navigator.storage.persist();
  if (!granted) {
    // Still best-effort. The origin can be evicted under disk pressure, so keep
    // an export or sync path — do not treat the database as the only copy.
  }
}
```

Inside the Worker you can still read the state you were granted:

```ts
// db.worker.ts — persisted() and estimate() are available in workers
const persistent = await navigator.storage.persisted(); // boolean
const { usage, quota } = await navigator.storage.estimate();
```

**Safari/WebKit adds a rule of its own.** With cross-site tracking prevention
enabled, an origin the user has not interacted with for seven days of browser use
has its script-created storage deleted. For a database this is the eviction risk
that matters more than quota, and `persist()` does not take it away: WebKit
currently grants it only to sites that are exempt from the deletion anyway, such
as a web app opened from the Home Screen, and resolves to `false` in an ordinary
tab. So on Safari, ask users to add the app to the Home Screen, and give everyone
else an export or sync path. (References: MDN, above; WebKit,
[Full Third-Party Cookie Blocking and More](https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/)
and [Updates to Storage Policy](https://webkit.org/blog/14403/updates-to-storage-policy/).)

### 7.4 What happens when the quota runs out

Quota exhaustion is the browser's `ENOSPC`, and it travels LibreDB's existing
IO-failure path. The adapter adds one thing to it, for Firefox, whose handle
reports no error: it checks that what a call claims to have read or written is
there.

```
  OPFS write() exceeds the origin's quota
        |  throws QuotaExceededError (Chromium, Safari)
        v
  opfsFileSystem(handle).append()      adapter/opfs.ts - passes it through,
        |                              or finds it out (Firefox)
        |
        v
  kernel commit path: append -> fsync  core.ts - takes the commit back, latches
        |
        v
  LibreDbError { code: "FAILED", cause: QuotaExceededError }
```

Concretely:

- the `transact()` that hit the wall throws `code: "FAILED"`, carrying the
  browser's `QuotaExceededError` as `cause` in Chromium and Safari. Firefox throws
  nothing, neither for a full quota nor for a disk that is full or fails, and the
  count it returns can be wrong. The adapter finds out, and there the `cause` is a
  `LibreDbError` with `code: "INCOMPLETE_WRITE"` (seen with Firefox 162). When the
  disk rather than the quota is full, WebKit throws an `InvalidStateError` (seen
  with Playwright's build on Linux);
- its writes are **not** applied: memory keeps the last good state, and the log is
  cut back to where it was before the commit;
- the database **latches**. Every later `transact()` that writes, and `compact()`,
  throws the same error with the same `cause`, until you `close()` and open again.
  `close()` also closes the sync access handle, so the next `open()` needs a new
  one;
- **reads go on**, through `transact()` and through every lens, and give what was
  committed before the failure. So a read that works does not mean that a write
  would: look at the write;
- after the reopen, everything committed before the failure is there and can be
  read. `onRecovery` reports something only if cutting the log back failed as
  well and left a torn record at its end.

```ts
import { LibreDbError, kv } from "@libredb/libredb/browser";

try {
  kv(db).set("user:1", "Ada");
} catch (error) {
  if (error instanceof LibreDbError && error.code === "FAILED") {
    const cause = error.cause as { name?: string; code?: unknown } | undefined;
    if (cause?.name === "QuotaExceededError" || cause?.code === "INCOMPLETE_WRITE") {
      // Out of quota (in Firefox perhaps a disk that is full or fails). Reads go
      // on, so the application can keep showing its data. To write again, make
      // room, close() this instance, create a new sync access handle and open.
    }
  }
}
```

Why the latch exists at all — appending past a torn record would let the next
recovery silently destroy commits that already returned — is the durability
contract in [`RELIABILITY.md`](./RELIABILITY.md); this section only connects the
browser's failure to it.

**One trap specific to append-only storage: deleting data does not free quota.**
A delete appends a tombstone record, so the file gets *bigger*, and once the quota
is full the delete itself fails and latches the database again. Compacting is what
frees it, but that needs some room to begin with (§7.5), so do it before the quota
is full. After that, room has to come from somewhere else: the origin's other data
(IndexedDB, the Cache API), or in Firefox the larger quota that comes with
persistent storage.

### 7.5 WAL growth: quota is spent on history, not just data

The file is a write-ahead log, so every set, overwrite, and delete appends a
record and nothing is ever edited in place. Memory holds the current result; the
file holds the whole history. A 500 MB live data set that has been rewritten many
times can easily sit behind a multi-gigabyte file — the quota is consumed by
superseded versions and tombstones, not by your data.

Compaction is what reclaims that history (one record per live key, superseded
versions and tombstones dropped), and `db.compact()` does it. On Node it writes a
second file and renames it over the first. A sync access handle cannot do that, so
here the new log is written behind the old one in the same file, then copied to the
front, and the rest is cut off.

- **When to call it is yours to decide.** The Worker does nothing else meanwhile. As
  a measure: 200,000 records of about 100 bytes, in a file that went from 59 MB to
  22 MB, took 0.3 to 1.2 seconds on a desktop, depending on the browser. A file that
  has doubled since the last time is a fair sign, and `handle.getSize()` tells you
  how long it is.
- **It needs room for a second copy of the live data** while it runs. If the quota
  does not have it, `compact()` throws the browser's `QuotaExceededError`, in Firefox
  a `LibreDbError` with `code: "INCOMPLETE_WRITE"`, and the database goes on with the
  file as it was. So compact while there is room, not after a write has failed.
- **A crash in the middle costs nothing.** Whether the user closes the tab or the
  browser dies, the file has the old log or the new one complete, and the next
  `open()` finishes what was begun. It may call `onRecovery` with what it cleared
  away, though no commit was lost. For a sudden power cut that is as true as
  `flush()` is strong on that system (§2).
- **Open an interrupted file here before you use it elsewhere.** If it was stopped in
  its last part, Node, the CLI and older versions (from 0.2 on) refuse the file as
  `UNSUPPORTED_VERSION` and leave it as it is.
- **Live data of about 4 GiB cannot be compacted.** `compact()` then throws
  `INVALID_ARGUMENT`, and the database goes on. Memory (§7.6) is the nearer limit.

### 7.6 The ceiling that actually stops you: memory

Quota is rarely the first wall. LibreDB keeps the **whole store in memory** in
sorted blocks (the file is only the log that rebuilds it). So:

- **steady state** costs your live data set plus an overhead for every record, in
  RAM, in the Worker. Large values cost about their size, small ones a multiple:
  200,000 records with values of 100 bytes, 23 MB of data, took 116 MB in V8;
- **peak at open** is little more. The log is read 4 MiB at a time, so superseded
  versions and tombstones cost time, not memory. A single transaction is read whole,
  however long it is: after one that wrote 500 MB, `open()` needs that much beside
  the store. Split a load of that size over several.

Above that sit two harder caps, both of them the browser's:

- **The longest single buffer.** Every engine limits the length of a typed array
  (Firefox documents 2^33 on 64-bit builds and 2 GiB - 1 on 32-bit ones). That
  limits one transaction, which is written and read whole, but not the file.
  LibreDB itself refuses a transaction of 2 GiB or more (`INVALID_ARGUMENT`); where
  the browser's arrays are shorter still, the browser's limit comes first.
- **The tab or Worker's memory budget**, which is much lower on mobile, in
  embedded WebViews, and in headless/CI browsers than the engine cap suggests.

Rules of thumb for the engine as it stands — guidance, not guarantees. They assume
values of a kilobyte or more; many small records reach each row sooner:

| Live data set | What to expect |
| --- | --- |
| up to ~100 MB | comfortable everywhere, mobile included |
| ~500 MB | fine on desktop; already heavy on a phone |
| ~1 GB | the practical edge — slow opens, and peak memory is the risk |
| ~10 GB | out of reach today, whatever quota `estimate()` reports |

Memory limits LibreDB on Node in the same way: it comes from the in-memory store
(see [`ARCHITECTURE.md`](../ARCHITECTURE.md) section 5), not from the browser.

**So a reported 60 GB of free quota does not mean a usable 60 GB database.** Size
against memory first, then check the quota can hold the log that memory implies.

### 7.7 A worked example

An offline-first app launches with 300 MB live in a 400 MB file. Six months of
edits later it holds **450 MB live in a 2.2 GB file**; the other 1.8 GB is
superseded versions and tombstones, not data.

- **Quota** is not the problem: `estimate()` reports 2.2 GB used out of tens of GB.
- **Memory** is closer: the 450 MB that are live have to fit, which a phone may
  refuse. The other 1.8 GB are replayed and dropped again, which costs time, about
  12 seconds for each GB on a desktop under Node.
- **Eviction** is the risk nobody sees coming: the origin goes as a whole, and in a
  Safari tab seven days of browser use without interaction are enough.

What to do, in order: call `compact()` long before the file gets there, while the
quota has room for a second copy of the live data (§7.5); request persistence and
keep an export or sync path for when it is refused; check `estimate()` before large
imports; and keep the live set inside the memory budget of the weakest device you
support.

---

## 8. Which mode should I use?

- **Ephemeral UI state, prototypes, tests, demos** → in-memory `open()`, main
  thread. Simplest possible setup.
- **Data that must survive reloads (offline notes, local-first app state, caches)**
  → OPFS in a Worker (§4).
- **Data that several tabs share** → OPFS, in the Worker of one tab at a time (§6.1).

In all of these there is no backend: LibreDB is embedded in the browser, and the
data never leaves the user's machine unless *you* send it somewhere.

---

## 9. What is tested in real browsers

`bun run e2e` builds the package and runs it as an application does: imported as
`@libredb/libredb/browser`, in a dedicated Worker, on a real OPFS file. CI does so
on every pull request, in the three engines that Playwright 1.66.1 brings:
Chromium 161, Firefox 162 and WebKit 27.2 (December 2026).

Covered in each of them:

- every lens, with indexes, in a Worker on OPFS, and in memory on the main thread;
- hundreds of commits, and single values of up to 20 MB, read back after a reopen;
- a torn end that is cut off, and damage in the middle that is refused;
- `compact()`, and the exclusive handle that stands in for the lock file;
- a used up quota and a full disk: the commit is taken back, and what was
  acknowledged before is there after a reopen (§7.4);
- the browser killed ten times during commits and compactions.

Not covered: Safari itself, because Playwright's WebKit on Linux is Safari's engine
with a quota and eviction rules of its own; eviction in any browser; and a power cut,
so a commit that is written and never flushed would not show here.

To run it from a checkout:

```sh
bun install
bunx playwright install --with-deps   # once; or only one: firefox. On Linux it asks
                                      # for root, to install the libraries they need
bun run e2e                           # all three; or: bun run e2e firefox
```

The full disk needs a small file system of its own, because the scenario fills it to
the last byte. `E2E_SMALL_DISK` names a directory on one, of 1 GiB at most, and
without it that scenario is reported as not run. CI mounts a tmpfs of 160 MB for it.
Every run prints a seed, and `E2E_SEED` sets it: the browser is then killed after the
same delays again, or after the same part of a compaction. The driver finds the
browser's processes with `ps`, so the suite does not run on Windows. It has been run
on Linux only.

---

See also: [`ARCHITECTURE.md`](../ARCHITECTURE.md) for how the WAL and recovery
work under the hood, and the [lens guides](./guides/) for the query APIs.
