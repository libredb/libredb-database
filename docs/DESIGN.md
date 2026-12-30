# LibreDB Database - Design & Decision Record

> Status: working document. Captures the decisions locked during the founding-philosophy brainstorm.
> Pairs with [`MANIFESTO.md`](.././MANIFESTO.md): the manifesto is the public statement; this is the engineering record behind it.

## 1. What LibreDB Database is

A real database with a deliberately small, readable, hackable, and reliable core. Its primary value is comprehensibility: you can open the source and learn how a database actually works, then embed it in your own product quickly.

LibreDB Database is the third product in a single family that shares one spine:

| Product | The same access model, as... | Audience | License |
|---------|------------------------------|----------|---------|
| LibreDB Database | ...code (a library you import) | Developers | Open, free |
| LibreDB Studio | ...a visual surface (DB-GUI) | Individuals, Teams | Open, free |
| LibreDB Platform | ...a managed, team service | Organizations | Paid, closed |

## 2. The wedge

LibreDB does not compete with Postgres on features, nor with SQLite/Turso/DuckDB on production maturity. It competes on a different axis:

> **LibreDB competes with the database textbook and the "I'll just use a `Map` for now" hack — not with Postgres.**
> It is the database you read, learn from, hack on, and embed fast.

Competitive landscape that forced this framing:

- **SQLite** — the king of embedded OLTP, but closed-contribution. Our openness is the difference.
- **DuckDB** — embedded OLAP/analytics. Owns that niche.
- **Turso / libSQL** — the closest precedent: an open-contribution, readable, embedded, heavily-tested (deterministic simulation testing) SQLite successor in Rust. Must be studied closely; we differ on size discipline, multi-model intent, and the TypeScript/learnability angle.
- **SurrealDB** — multi-model, but a large, complex server. The cautionary example of multi-model going big; we are the opposite.

The empty space we claim: **small + readable + embedded + multi-model**, where the core stays comprehensible.

## 3. Locked decisions

| Decision | Lock |
|----------|------|
| Product | A real database — but a small, readable, hackable, reliable core. |
| Wedge | "Read, learn, hack, embed." Competes with the textbook and the `Map` hack, not Postgres. |
| Beachhead | Test/dev environments — but a starting point, not a ceiling. Earns production through the every-line-tested discipline. |
| Architecture | FoundationDB logic: one small storage core + thin model lenses. Multi-model, but the core stays small. |
| First lens | Key-value (`kv.ts`). The core is an ordered key-value store, so the KV lens is the thinnest possible — it proves the architecture with minimal extra surface. It is the *proof* lens, not the marketing centerpiece. |
| Language / distribution | TypeScript (`core.ts`), shipped as an npm package — the same spine as Studio and Platform. |
| Core API | Synchronous (no promises) — SQLite-faithful, readable, embedded-first. An async face can be layered later as an adapter over the sync core, so this does not foreclose async backends. Ratified by the maintainer 2026-06-24. |
| Line-count discipline | Start the core around ~1,000 lines; core ceiling ~10,000. The real metric is comprehension time, not line count. No code-golf. Tests, tooling, and docs do not count toward the budget. |
| Reliability | Every line tested, with deterministic-simulation-grade discipline. Non-negotiable. |
| Contribution model | Edges open and fast (smolagents-style); durability core open to read but guarded on merge (heavy review + deterministic tests). |
| Visibility | Query, schema, plan, and errors are all visible by default. |

## 4. Principles

1. **Conscious omission.** Not an everything-engine. One small core plus thin lenses. Strength comes from what we refuse.
2. **Visibility by default.** Query, schema, plan visible; errors not hidden. No magic, only explainable behavior.
3. **Read in one sitting.** Whoever opens the source learns how a database works. The metric is comprehension time, not line count — so we open code up rather than compress it. The limit is a discipline, not a stunt.
4. **Reliability is not negotiable.** Readable is not a toy. Every line is tested. Starts in test/dev, but has no ceiling — it earns production.
5. **No forced abstraction.** Against the experience that forces an ORM, not against ORMs. Access is direct; abstraction is a choice, not a tax.
6. **Proximity.** Data stays close to code. You import it and embed it into your product in an afternoon, without learning a whole ecosystem first.
7. **Open edges, guarded core; one spine, three faces.** Drivers, adapters, tooling, studio are open and fast; the durability core is open to read but protected on merge. Database, Studio, and Platform are three faces of one core.

## 5. Architecture: file boundary = trust boundary = comprehension boundary

The two-tier trust model is expressed physically. A single file cannot encode "these lines are guarded, those are flexible"; the file boundary makes the trust model visible and CI-enforceable.

```
@libredb/libredb
|-- core.ts          KERNEL: storage + transactions + recovery. Starts ~1k lines.
|                    Strictest line budget. Heavy tests. CODEOWNERS-guarded.
|                    Reading this file teaches "how a database works."
|-- lens/
|   |-- kv.ts            First lens (natural fit: the core is an ordered key-value store)
|   |-- document.ts      Second lens (shipped; section 6.1)
|   |-- relational.ts    Third lens (shipped; section 6.2)
|-- adapter/ , query/    Edges: flexible, fast, open contribution
```

**The honesty discipline (critical):** `core.ts` must be small because it is genuinely minimal — not because complexity was swept into other files. The file boundary must simultaneously be:

1. The trust boundary (core: heavy tests + guarded review).
2. The comprehension boundary (`core.ts` alone conveys the whole mental model).
3. The architecture boundary (core = storage substrate + transactions + recovery; lenses sit on top).

If `core.ts` is small only because the hard parts were pushed elsewhere, the wedge collapses.

**Repo enforcement (rule, not slogan):**
- `core.ts` -> high coverage gate (deterministic simulation testing), mandatory CODEOWNERS review.
- `lens/`, `adapter/` -> lighter gate, fast merge.
- Future option: ship `core` as its own npm package so the trust boundary becomes a package boundary. Not required for v1.

Naming note: prefer `core` over `engine`. "Engine" carries heavyweight connotations in the database world; "core" matches the small-core pitch. Avoid having both `core.ts` and `engine.ts` — it blurs which is which.

## 6. Lens roadmap

Locked order, each chosen for a distinct job:

1. **`kv.ts` (key-value) — the proof lens.** Ships first. The core is already an ordered key-value store, so this lens is the thinnest possible: it proves the architecture honestly with minimal extra surface ("here is the ordered KV core, usable directly"). It is *not* the product centerpiece — KV as a product is crowded (RocksDB, LMDB, BoltDB, Badger) and undifferentiated.
2. **`document.ts` (document) — the differentiator lens.** Where the product story actually wins users: the anti-thesis to heavy, opaque MongoDB, and the strongest fit for the anti-ORM, schemaless, "close to the developer" narrative. This is the marketing centerpiece even though KV ships first.
3. **`relational.ts` (relational) — the reach lens.** Last. Directly overlaps SQLite/Turso's decades of hardening, so it is the least urgent and the hardest to differentiate.

## 6.1 Document lens — v1 locked design (ratified 2026-06-24)

The document lens is the differentiator milestone. Locked decisions:

- **Document** = a JSON-serializable object, stored as UTF-8 JSON bytes (the value) in the kernel. What JSON does not write as an object is refused, and so is a number it would turn into `null` (NaN and the infinities, #119). The lens is the JSON-ergonomic face over the byte kernel, exactly as `kv` is the string face.
- **Identity & storage** = an explicit string `id` per document; the kernel key is `<collection>:<id>` (UTF-8). A `doc(db, "<collection>")` handle scopes one collection. A collection scan is a prefix scan of `<collection>:` over the ordered-KV core (reuses `query/range`'s `prefixRange`).
- **API** = `put(id, obj)`, `add(obj)`, `get(id)`, `delete(id)`, `all()`, and `find(predicate)`. `find` matches **by the matcher of `query/match.ts`**: for each field or path a value, compared by deep (structural) equality, or operators; multiple fields are an implicit AND. Reads return a lazy, re-iterable `Result<{ id, doc }>`; writes return `WriteResult { changed }`. No unified query language: only the shared envelope from `lens/types.ts` is reused.
- **Querying** = `find` is a full collection scan with the matcher of `query/match.ts` as its in-engine predicate, unless an index answers it (#52, below). A scan is O(n) per query, by design and documented. This is the honest minimal that still delivers real document querying (the anti-MongoDB story).
- **Collection isolation (correctness, not nicety)** = a `<collection>:` prefix scan must select exactly that collection's documents and nothing from a collection whose name shares a prefix (e.g. `users` vs `users2`). The prefix upper bound is computed on raw bytes — the same soundness rule `query/range` already enforces.
- **Atomicity** = each operation auto-commits in its own kernel transaction (a file-backed write is fsync'd before returning); multi-document atomicity is a conscious omission: drop to the kernel's `transact`, with the lens inside it, `doc({ transact: (run) => run(tx), within: db }, name)`.
- **Resolved 2026-12-29 (#53):** operators and dot paths. An operator object, not a query language: seven operators, plain JSON, nothing converted, an unknown one is an error. The one definition is `src/query/match.ts`. Left out: `$nin`, `$exists`, `$or`, `$not`, `$regex`, and steps into arrays.
- **Resolved 2026-12-29 (#52):** secondary indexes, as recorded in the issue on 2026-07-09, in `src/lens/index-store.ts`. Equality on one field, no planner. Two things differ from the record: the backfill is one transaction, and an index is compared with its documents before its first answer after an open, because a writer that knows nothing of indexes leaves them behind. Left out: range and composite indexes.
- **Resolved 2026-12-29 (#56):** generated ids, `add(obj)`, which returns `{ changed, id }`. Ids are keys, so they sort: 48 bits of time and 80 random bits as in a ULID, written with the 26 digits `0-9a-v`, each larger than the last one of the process. So `all()` is in the order of insertion, where random UUIDs would scatter. A generator can be injected, `doc(db, name, { newId })`. `add` never overwrites and never tries a second id: a taken one is `NOT_UNIQUE`.
- The kernel is **unchanged**; the lens is `lens/document.ts` reusing `lens/types.ts`, `adapter/store.ts`, and `query/`.

## 6.2 Relational lens — v1 locked design (ratified 2026-06-24)

The relational lens is the reach lens. It is the identity-risk lens: a SQL engine would betray "small, readable, conscious omission" and put LibreDB head-to-head with SQLite, which DESIGN section 2 explicitly refuses. So v1 is a deliberately minimal **relational view**, not a SQL engine. Locked decisions:

- **Programmatic, typed tables — NO SQL.** `table(db, name, schema)`. There is no SQL lexer/parser/planner; SQL text is a deliberate omission (it is "Level 3", refused).
- **Schema (the relational value over documents)** = `{ primaryKey, columns: { name: type } }`, `type` in `string | number | boolean | object`, with a `?` behind it if the column is nullable. `insert` strictly validates: declared columns required unless nullable, types checked, unknown fields rejected. The `primaryKey` column must be a string (it becomes the kernel key).
- **Storage** = a row is a JSON object under `<table>:<pk>`, reusing the document lens's JSON codec, `query/range` prefix scan, and the collection-isolation soundness rule. Primary-key lookup is free (it is the kernel key).
- **Operations (chainable, lazy, returning the shared `Result`)**: `insert(row)`, `get(pk)`, `delete(pk)`, `all()`, `where(predicate)` (by the matcher of `query/match.ts`, like the document lens's `find`), `select(...columns)` (projection to columns or paths; qualified `table.column` after a join), `orderBy(column, direction)` (sorted in memory, O(n log n)), and `join(other, leftField, rightField)`, an **inner equi-join, nested-loop, O(n*m), documented**; no index serves a join. `toArray()` / iteration are the terminals.
- **No unified query language** — it is a programmatic builder over the shared envelope, not parsed text.
- **Honest deferrals (later, not v1):** SQL. Aggregation / group-by, outer / non-equi joins, foreign keys and default values stay out until somebody needs them (#54).
- **Resolved 2026-12-29 (#52, part of #54):** secondary indexes, those of the document lens. A unique constraint is an option of the index, `createIndex(column, { unique: true })`, and not a word in the schema; null and a missing value are no duplicates.
- **Resolved 2026-12-29 (#54):** nullable columns, `"string?"`. Such a column may hold null and may be left out, and a row that does not have it reads as null for every reader, an index included; the stored bytes stay as they are. Null joins to nothing. There are no default values: a missing value would then mean one thing in the file and another in the schema.
- **Resolved 2026-12-29 (#54):** `orderBy`, by the order of `$lt` and `$gt` with null first, stable in both directions. What has no order is an error, not the order the rows came in. No index serves it: an index holds JSON text, in which `10` sorts before `9`.
- The kernel is **unchanged**; the lens is `lens/relational.ts`, built on top of the document lens and reusing `lens/types.ts`, `adapter/store.ts`, and `query/`.

## 6.3 Catalog — v1 locked design (built as `lens/catalog.ts`; see section 7)

**Motivation.** A LibreDB file is raw ordered key-value bytes. Which lens a key belongs to (kv / document / relational) and a relational table's schema live in *application code* (`table(db, name, schema)`), NOT on disk. So a tool that opens a file cold — e.g. the LibreDB Studio provider — can only show the raw KV store grouped by key prefix; it cannot know that `orders:` is a relational table with schema X. The catalog persists that interpretation so tools can offer richer, faithful views. (Studio's raw-KV browser, "Option A", ships without this; the richer "Option B" views depend on it.)

**Locked design (as built):**

- **A lens-level convention, NOT a kernel feature.** The kernel stays pure ordered-KV and unchanged. The catalog is just additional KV entries written by the lenses under a reserved key prefix. Honesty discipline: do not grow `core.ts` for this.
- **Reserved prefix.** Catalog entries live under a reserved namespace (e.g. a low-byte prefix like `\x00libredb:catalog:`, sorting before user data). User collection/table names starting with the reserved marker are rejected — a correctness rule, like the prefix-soundness rule already enforced.
- **What is recorded** = a registry mapping each user namespace to `{ kind: "kv" | "document" | "relational", schema?: TableSchema, indexes?: { field, unique }[] }`:
  - `table(db, name, schema)` records `{ kind: "relational", schema }` on creation — the relational schema is the valuable, otherwise-unrecoverable information.
  - `doc(db, name)` records `{ kind: "document" }` on first write (documents are schemaless; only kind/existence is recorded).
  - `kv` namespaces are NOT cataloged — kv is the raw layer.
  - `createIndex` and `dropIndex` record `indexes` in the entry of their namespace, in the transaction that writes or removes the index entries (#52).
- **Validate-on-reopen.** Opening `table(db, name, schema)` against a name already in the catalog validates the passed schema equals the persisted one; a mismatch is a loud error. With `{ evolve: true }` the persisted schema becomes the passed one if every row fits it as it is. There is no migration that rewrites a row, and none without being asked.
- **A read API for tools:** `catalog(db)` returns the registry so Studio (and any tool) can enumerate tables/collections with their kinds and schemas.
- **Honest deferrals:** per-collection statistics.
- **Resolved 2026-12-29 (#55):** evolution. A new column must be nullable, and a column may become nullable. Dropping, renaming, narrowing and changing a type stay refused, because each needs rows to be rewritten or reinterpreted. The indexes stay, and are compared with the rows again. A handle is good for the schema it was built with: afterwards it throws, because it would store rows without the columns it has not heard of.

**Scope-creep guard.** A catalog is the doorway to "real DBMS" features (system tables, DDL, migrations). Keep v1 to the minimum that unblocks faithful tooling views — registry + validate-on-reopen — and resist the rest. If it cannot stay a thin reserved-prefix convention over the unchanged kernel, it does not belong in v1.

## 6.4 Deterministic simulation testing (DST) — v1 locked design (ratified 2026-06-24)

The real reliability bar (DESIGN principle 4). The first lens shipped on standard TDD + 100% coverage; DST is the next layer, scoped to **crash/recovery torture** of the WAL — the trust-critical durability path.

**Key simplification:** the kernel is synchronous and single-threaded, so there is NO concurrency/scheduler to simulate (unlike FoundationDB). DST here is **storage-fault simulation**, not interleaving simulation.

**Locked design:**

- **Scope = crash/recovery torture only** (ratified). Property-based lens testing and a full FoundationDB-style scheduler sim are out of scope (the latter is N/A for a single-threaded sync engine).
- **Injectable FS seam in the kernel (the one guarded-core change).** `open()` gains an optional filesystem dependency — `open({ path, fs? })` — where `fs` is a small interface covering exactly what the WAL uses (append, read, fsync, truncate, size, open/close). The default is a thin real-`node:fs` adapter, so production behaviour is unchanged. Honesty discipline: keep the seam small and readable; it makes the IO boundary explicit (a readability gain) and also opens the door to alternative backends later. `core.ts` may grow modestly (~481 -> ~520) — legitimate functionality, not hidden complexity.
- **SimFS** (in the test/sim harness, not shipped): a seeded, in-memory filesystem that records writes and can simulate a crash by keeping only the bytes durably present — fsync'd data always survives; the tail of the last un-fsync'd append is truncated at a seeded point, or reads as zeros from one on (a torn record). Also injects CRC corruption / short reads on demand.
- **Workload + oracle:** a seeded PRNG drives a random sequence of `put`/`set`/`delete`/`transact` across keys; a model (committed map, updated only on a successful commit) is the oracle.
- **The invariant (what every seed asserts):** after crash + reopen, the recovered committed state EQUALS the model's committed state — it includes every transaction that returned successfully (was fsync'd) and NEVER a torn or un-committed one. A corrupt/torn tail is dropped, never surfaced as committed.
- **Determinism + replay:** everything is seed-driven; on failure the seed is logged and a replay entry point reruns that seed byte-for-byte. The suite runs a bounded number of seeds in `bun run test` (CI), with a longer soak mode available.
- **Lives in a `test/`/`sim/` harness** — it does not ship and does not count against the core LOC budget; only the FS seam is in `core.ts`.
- **Honest deferrals:** directory-fsync / power-loss-of-directory-entry modelling, multi-file scenarios, performance/throughput simulation.

## 7. Open questions

- **Line-count target. (RESOLVED 2026-06-24 — all three lenses complete.)** With the `kv.ts` scope now
  drafted and shipped, the §3 targets stand and are validated against real code: `core.ts` is 481 lines
  (ordered-KV kernel + transactions + WAL crash recovery), comfortably under the ~1,000-line starting
  target and far under the ~10,000-line ceiling. Comprehension time, not line count, remains the governing
  metric. The "lenses land on top of (not inside) the core" bet is VERIFIED, not predicted: the
  document (311 lines) and relational (369 lines) lenses, and the entire catalog (`lens/catalog.ts`,
  286 lines), all landed ON TOP of the kernel. `core.ts` grew only once — the S1 injectable-FS seam for
  DST (see §6.4) took it from 481 to 548 lines (+67, against an estimated ~520), the one guarded-core
  change the DST work sanctioned; it is still far under the ~1,000-line starting target. The DST harness
  (`src/sim/`, roughly 1,200 lines including its tests) is test-only and never ships, so it does not count
  against the budget. The budget held with headroom.
  **Update (2026-07-03, the pre-announcement hardening wave):** `core.ts` now measures 950 physical
  lines — but 456 of them are explanatory comments and 45 are blank; the CODE is 449 lines, still
  under the original ~500-line shape. The growth is the audit-driven hardening (the `LRDB` file
  header and self-checksummed record headers, recovery corruption classification, the IO-failure
  latch, the exclusive-lock seam, typed errors) plus the prose that keeps each mechanism teachable.
  Comprehension time remains the governing metric; the ~1,000-physical-line starting target still
  holds, with the code half comfortably inside the original budget.
  **Update (2026-12-26, compaction and taking a failed commit back):** `core.ts` is 1,059 physical
  lines, 503 of them code. That is 59 past the ~1,000-line starting target, and the code half is at its
  original ~500. Compaction itself is about 40 lines of code; it is here and not beside the kernel
  because it replaces the log, the most dangerous thing done to it. What it needs from the platform (a
  second file, an atomic rename) stays in the adapter, behind one optional method of the seam.
  **Update (2026-12-28, recovery in pieces):** `core.ts` is 1,115 physical lines, 533 of them code. The
  30 new ones are the reader that hands recovery the log 4 MiB at a time, and the check that a tail
  still holds still before it is cut. They are here and not in the adapters because what a torn tail is
  gets decided while reading, and because a `FileSystem` that somebody else wrote should not need them.
  **Update (2026-12-28, what a transaction hands over):** `core.ts` is 1,145 physical lines, 544 of them
  code. The 11 new ones copy a `Buffer` for real, and make the bytes of a commit, or refuse to, before
  the step that can latch the database.
  **Update (2026-12-28, a write that takes nothing):** `core.ts` is 1,147 physical lines, 545 of them
  code. The new ones are the error code `INCOMPLETE_WRITE` and what it means; the check is in the OPFS
  adapter.
  **Update (2026-12-28, a write after the transaction is over):** `core.ts` is 1,169 physical lines, 553
  of them code. The new ones refuse `set()` and `delete()` on a `tx` that has committed, whose copy is
  the store by then: such a write showed in memory and never reached the log.
  **Update (2026-12-28, the store in sorted blocks):** `core.ts` is 1,201 physical lines, 572 of them
  code. The store was one sorted array and is now a list of sorted blocks of at most 128 entries. A key
  that did not come last moved everything behind it, again in every open: 300,000 records of 100 B with
  random keys took 11 to 55 s to open on Node 24 (nine runs) and take 1.2 now. Every transaction copied
  the array: one `get` among 1,000,000 records took 3.4 ms and takes under 0.1. A write copies the one
  block it changes. Only recovery changes blocks in place, because nobody has seen them yet: a copy for
  each record of the log made every open slower and left its garbage with the process. The price is the
  search in two steps, for a log in which most records overwrite others (an open takes 3 to 14% longer
  with values of 100 B, and about a third on Node and a fifth on Bun with 8 B), and
  some memory: 122 MiB instead of 100 on Node and 45 instead of 35 on Bun for 100,000 records of 100 B,
  and for 1,000,000 the same on Node and 311 instead of 273 on Bun.
  **Update (2026-12-29, the codes of the indexes):** `core.ts` is 1,210 physical lines, 574 of them
  code. The two new ones are the error codes `NOT_UNIQUE` and `STALE_INDEX`, which only the lenses throw.
  **Update (2026-12-30, a path in place of the options):** `core.ts` is 1,214 physical lines, 577 of them
  code. The three new ones refuse `open("app.libredb")`, which was a database in memory without a word.
  **Update (2026-12-30, blocks that shrink):** recovery changes its blocks in place, and an array that
  shrinks keeps its room. Where most keys of a log are deleted again, a record that stayed took up to
  2,071 bytes of the heap on Node 26 and 1,427 on Bun, instead of 507 and 171 in full blocks. A block is
  now copied each time its length falls to a power of two: 593 and 237. An open takes longer where a log
  brings a block to such a length again and again: 3 to 8% for a queue with 8 jobs waiting, and 9% on
  Node 26 and 19% on Bun where every second record leaves 64 entries. `core.ts` is 1,216 physical lines
  and still 577 of code.
- **Reliability tooling. (RESOLVED 2026-06-24 — DST built and green.)** The open question "how is
  deterministic simulation testing actually implemented in a TS project" is now answered by shipped,
  green code, exactly per the §6.4 locked design: an injectable FS seam in `core.ts` (S1), a seeded
  crash-injecting in-memory `SimFS` (S2), a seeded workload generator + an independent committed-map model
  oracle (S3), and a crash/recovery torture runner asserting THE INVARIANT — recovered state is always a
  valid committed prefix, never a torn or un-committed transaction (S4). Every run is seed-driven and
  replayable (`runSeed(seed)`); `bun run test` runs a bounded 50 seeds, with a longer soak available (see
  README "Reliability"). The harness lives in `src/sim/` and is excluded from the npm build. This is the
  DST layer §6.4 and DESIGN principle 4 promised, no longer hand-waved.
- **Production arc. (RESOLVED 2026-12-30, #58.)** "Production" means data that somebody would be sorry to lose,
  written by one process, inside the limits that `README.md` names. LibreDB earns the word when every line of this
  list holds:
  - The file need not grow without a bound: `compact()`, on Node since 0.3.0, in the browser since 0.4.0.
  - A crash loses nothing that was acknowledged: the simulation in the gate, and before every release 5,000 seeds for
    each of the five suites that `docs/RELIABILITY.md` lists. After a power cut in the browser that holds only as far
    as `flush()` reaches the disk.
  - Damage in front of a later commit is refused and never misread (in a file of 0.1.x only once `compact()` has
    rewritten it). At the end of the file it cannot be told from a crash: it is cut off and reported (`onRecovery`).
  - A backup can be checked before it is needed: `libredb doctor <copy>`, and a comparison with the original for a
    copy that was cut short (`docs/CLI.md`).
  - The engines of the browsers we name run it: `bun run e2e` in Chromium, Firefox and WebKit. Safari itself is not
    tested (`docs/BROWSER.md`, section 9).
  - Limits are numbers: "Performance envelope" in `README.md`.
  - The file format is a promise, see below.
  - It is in use: LibreDB Studio can keep its own store in it since 2.8.0.
  - 30 days pass after the release that meets the lines above, without a report of lost or changed data. 0.4.0
    (2026-12-30) meets them.

  **The file format** is the header and the records of the log. Every version reads all that an earlier release has
  committed, back to 0.1.0. After a compaction in the browser was cut short only the OPFS adapter does: Node and the
  CLI refuse the file until that adapter has opened it once. A version that does not know a format refuses the file and
  leaves it as it is (`UNSUPPORTED_VERSION`, from 0.2.0 on; 0.1.3 and older cut it to nothing). A change of the format
  raises the version in the header and comes with a test that opens the files of all formats before it. There is no
  way back: a file that a newer version has written need not open in an older one. What the lenses keep in the records
  is not covered by the version: 0.3.1 opens a file of 0.4.0, writes to it and leaves its indexes behind
  (`STALE_INDEX`).

  **Not on the list, because it is the design:** one process writes, the data fits in memory, the API is synchronous,
  there is no server.

  The release that meets the list is 1.0.0. With it "early beta" leaves the README, and from then on a breaking change
  of the API needs a major version.

  **WAL compaction (RESOLVED 2026-12-26):** `Database.compact()` rewrites the log to hold the committed
  state and nothing else, as a second file renamed over the first, and the DST loses power in the
  middle of every write it does. "The WAL is the database" stands: there is still no separate data
  file and no checkpoint. Decided along with it: the trigger is manual, because the rewrite is
  synchronous and only the application knows when a pause is welcome; and OPFS did not get it then,
  because a sync access handle cannot take another file's place.
  **Update (2026-12-28, compaction on OPFS):** the adapter now does it inside the one file it has: it
  writes the new log behind the old one, marks it as the one that counts, copies it to the front and
  cuts the rest off (`src/adapter/opfs.ts` lists the states). The kernel does not change, and neither
  does the way an application opens a database. The price is the top bit of the format version: it is
  that mark, so a file that is interrupted from there on is a newer format to every reader but this
  adapter, and refused. Decided against: a second handle that the application would have to open and
  pass in (more API, and still no rename); an asynchronous helper around `move()` (not in the standard,
  and it needs the handle closed); swapping the file inside the kernel (the platform's limits belong in
  its adapter); and holding the new log in memory (as much again as the live data, on the devices that
  have the least).
- **An async face. (RESOLVED 2026-12-30: none for now, #57.)** The issue asks for a consumer first, and there is none
  yet. The nearest is the provider of LibreDB Studio, where opening a large file blocks the process that serves
  everybody. If it asks, the answer is a host in a worker that takes commands instead of closures, beside the kernel
  and not in it.
- **A fourth lens. (RESOLVED 2026-12-30: none for now, #61.)** The candidates were time series, graph, queue and
  search. The document and relational lenses got indexes, operators, nullable columns, order and generated ids
  instead. What the candidates need, ordered keys and atomic transactions, is there for an application today. The
  question opens again with a job that the three cannot do.
- **Group commit. (RESOLVED 2026-12-30: no, #62.)** It lets several commits share one fsync. LibreDB is
  synchronous: a commit returns after its own fsync, so two never wait for the same one. All that a mode could do is
  report a commit before it is on disk. A program that wants one fsync for many writes puts them into one
  `transact()`.

## 8. Lineage of the idea

The founding analysis drew on three references:
- **SQLite** — power through omission; reliability through obsessive testing; "competes with `fopen()`, not Oracle."
- **smolagents** — readability as a feature; a core small enough to read in an afternoon.
- **Nothing** — the lesson taken is sequencing, not branding: build community on a lower-risk product first (Studio), then move to the hard product (Database).
