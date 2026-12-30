# Understanding the LibreDB Kernel

*A guided walk from a single byte to a durable database.*

This document teaches how the LibreDB kernel actually works, from the ground up.
It is the **learning companion** to the reference material:

- [`ARCHITECTURE.md`](../ARCHITECTURE.md) is the authoritative tour of the structure and algorithms.
- [`docs/DESIGN.md`](./DESIGN.md) records the locked decisions and their rationale.
- [`MANIFESTO.md`](../MANIFESTO.md) says what LibreDB refuses to be.

Where those explain *what the system is*, this one walks the *path a learner
takes to understand it* -- opening the hood of a real database for the first
time and following one insight into the next. It is deliberately paced, uses
analogies, and decodes real bytes from a real file. If a claim here ever
disagrees with the code, the code wins (see the repo's honesty discipline); this
is a teaching text, and the source is the truth.

The whole kernel lives in one file: [`src/core.ts`](../src/core.ts). Every line
reference below points there unless noted. It is small on purpose -- small enough
to read in an afternoon -- and this document is a map for that read.

---

## Table of contents

1. [The central idea: a ledger, not a snapshot](#1-the-central-idea-a-ledger-not-a-snapshot)
2. [The ladder of abstraction: bytes, bits, and hex](#2-the-ladder-of-abstraction-bytes-bits-and-hex)
3. [The on-disk format, decoded from real bytes](#3-the-on-disk-format-decoded-from-real-bytes)
4. [The write path: two operations, no magic](#4-the-write-path-two-operations-no-magic)
5. [Durability: fsync, the page cache, and what we do not delegate](#5-durability-fsync-the-page-cache-and-what-we-do-not-delegate)
6. [The read path: cold recovery and hot queries](#6-the-read-path-cold-recovery-and-hot-queries)
7. [Three representations of the same data](#7-three-representations-of-the-same-data)
8. [The lifecycle: open, use, close -- and the memory constraint](#8-the-lifecycle-open-use-close----and-the-memory-constraint)
9. [How LibreDB compares to other databases](#9-how-libredb-compares-to-other-databases)
10. [Where LibreDB is strong](#10-where-libredb-is-strong)
11. [What LibreDB deliberately avoids](#11-what-libredb-deliberately-avoids)
12. [Glossary](#12-glossary)
13. [References](#13-references)

---

## 1. The central idea: a ledger, not a snapshot

Most application developers meet persistence through XML, JSON or YAML files: you hold
an object in memory, serialize the *whole thing* to disk, and to read it back you
parse the *whole thing*. The file is the **current state**. Every save rewrites
it from scratch.

A database does not work this way, and understanding why is the first real step.
The LibreDB file is not the current state -- it is an **append-only log of every
change that ever happened**. You never seek back into the file to edit a spot;
you only ever **append to the end**. This structure is called a **write-ahead log
(WAL)** ([`core.ts`](../src/core.ts) L514-553).

```
JSON / snapshot model          LibreDB / WAL model
---------------------          -------------------
[ {all the data} ]             set users:1 = Ada
 rewrite the whole             set users:1 = Ada (age 37)   <- does NOT overwrite; APPENDS
 file on every save            delete users:1
                               "current state" = replay every record in order
```

Three familiar systems share this exact shape, which is why the model feels
recognizable once named:

- **An accounting ledger.** A bookkeeper never erases a balance and writes a new
  one -- that destroys history and is how fraud hides. They append every
  transaction as a line; the balance is the sum of the lines. A mistake is fixed
  by appending a *correcting entry*, not by going back.
- **`git`.** A commit is never edited in place. New work is a new commit; `HEAD`
  is just a pointer to "the latest valid state." All history stays.
- **`app.log`.** You append log lines; you never rewrite the file to change line 400.

Even a delete is an append: it writes a *tombstone* record that says "this key is
gone now" (`OP_DELETE`, [`core.ts`](../src/core.ts) L556), not a physical erasure.
Until it is compacted, the file only ever grows.

**Why append-only?** Because appending is atomic and safe. Rewriting the middle
of a file and losing power halfway corrupts it. Appending and losing power can
only damage the **last** record; everything before it is intact. That single
property is what makes the rest of the design possible.

> A consequence, worth flagging early: because nothing is rewritten in place,
> superseded and deleted data stay on disk. Reclaiming that space is
> **compaction**, `db.compact()`: it writes the current state out as a new, shorter
> log and renames it over the old one. The ledger analogy holds: the bookkeeper
> opens a new book with the balances carried forward, and only then retires the old.
> (In the browser, where no file can be renamed over another, this happens inside
> the one file: see [`ARCHITECTURE.md`](../ARCHITECTURE.md) section 5.)

---

## 2. The ladder of abstraction: bytes, bits, and hex

When you first run `xxd` on a `.libredb` file, the hex looks alien. It is not.
The anxiety most developers feel here is "if I look deeper, will I fall into a
1/0 abyss and get lost?" The answer is no, because the ladder of abstraction has
a floor you can comfortably stand on, one step above the hardware:

```
  Layer 7   Business logic       user.age = 36
  Layer 6   Object / JSON        {"name":"Ada","age":36}
  Layer 5   String               "Ada"
  ------------------------------------------------- you always stood here
  Layer 4   Byte array           [65, 100, 97]                <- the kernel works here
  Layer 3   Byte (0-255)         65
  Layer 2   Hex notation         0x41   (a short way to write 65)
  Layer 1   Bits (eight 0/1)     01000001
  ------------------------------------------------- solid floor to stand on
  Layer 0   Voltage / transistor ~0V / ~1V          <- hardware's job, not yours
```

A database developer lives between Layer 1 and Layer 4. Layer 0 (transistors,
voltage) is real but you never need to descend to it -- just as a car designer
knows a metal's strength without reasoning about the quantum states of its
electrons. Every layer trusts the one below it.

The key realization: **a string is already bytes.** The letter `l` you have typed
a million times *is* the number 108 *is* `0x6c` *is* `01101100`. These are not
four different things -- they are one thing wearing four costumes. Your editor
always showed you the top costume ("l"). `xxd` just takes the costume off.

- A **bit** is one yes/no: high voltage (1) or not (0).
- A **byte** is 8 bits, giving 2^8 = 256 combinations, so it holds a number from
  **0 to 255**. `Key = Uint8Array` in the kernel ([`core.ts`](../src/core.ts) L94)
  means "unsigned 8-bit integers" -- a sequence of bytes.
- **Hex** is just a compact way to *write* a byte. Because 4 bits map exactly to
  one hex digit (2^4 = 16), one byte is always exactly two hex digits. `0x6c`
  splits as `0110` (=6) and `1100` (=c). Hex is for human eyes; the machine only
  ever knows bits.

The deepest point: **a byte is a universal medium.** A string, a number, an
image, a video -- on disk they are all the same thing, a sequence of bytes. The
only difference is *interpretation*: the byte `01100001` is "97" through one lens
and "a" through another. This is exactly why the kernel keeps values as opaque
bytes and never interprets them ([`core.ts`](../src/core.ts) L96-98) -- that
decision is a lens concern, not a kernel one, and it is what lets one storage
substrate carry three data models.

---

## 3. The on-disk format, decoded from real bytes

The best way to believe all of the above is to decode a real record. The shipped
sample `libredb-studio/data/demo.libredb` begins:

```
00000000: 0000 009d ea44 7848 0100 0000 1600 6c69  .....DxH......li
00000010: 6272 6564 623a 6361 7461 6c6f 673a 7573  bredb:catalog:us
00000020: 6572 7300 0000 7e7b 226b 696e 6422 3a22  ers...~{"kind":"
```

This sample predates the v1 on-disk format, so it uses the legacy v0.1.x framing: no file header, and an 8-byte record header. The formats ([`core.ts`](../src/core.ts) L524-548) are:

```
v1 file       = [4-byte magic "LRDB"][u16 formatVersion][u16 reserved], then records
v1 record     = [u32 payloadLength][u32 crc32(the 4 length bytes)][u32 crc32(payload)][payload]
legacy record = [u32 payloadLength][u32 crc32(payload)][payload]   <- decoded below
payload = one or more ops, back to back
  set:    [u8 1][u32 keyLength][key][u32 valueLength][value]
  delete: [u8 0][u32 keyLength][key]
integers are big-endian (most significant byte first)
```

The kernel still opens legacy files (recognized by their first record replaying cleanly) and keeps appending legacy-framed records to them; a new database starts with the 8-byte file header and uses the 12-byte record header, whose extra checksum covers the length field itself.

Decoding the first record byte by byte:

| Bytes | Value | Meaning | Code |
| --- | --- | --- | --- |
| `00 00 00 9d` | 157 | payloadLength | `encodeRecord` ([`core.ts`](../src/core.ts) L661) |
| `ea 44 78 48` | 0xea447848 | crc32 of the payload (legacy framing) | L663 |
| `01` | 1 | OP_SET | L648 |
| `00 00 00 16` | 22 | keyLength | L649 |
| `00 6c 69 ... 73` | `\x00libredb:catalog:users` | the key (22 bytes) | L651 |
| `00 00 00 7e` | 126 | valueLength | L654 |
| `7b 22 6b ...` | `{"kind":"relational",...}` | the value (126 bytes) | L656 |

Note the key begins with a `0x00` byte. That is the catalog's reserved marker
([`lens/catalog.ts`](../src/lens/catalog.ts), `RESERVED_MARKER`): `0x00` is the
lowest byte, so the engine's internal catalog entries sort *before* every
user key. This is how a tool opening the file cold (e.g. the LibreDB Studio
provider) can tell "this namespace is relational, here is its schema" from
user data.

Why does a database bother with this binary framing instead of just storing JSON
text? Four reasons, each of which you can now see in the bytes:

1. **Fixed-width numbers give computable addresses.** Lengths are `u32` (always
   4 bytes), not text like `"126"` (variable width). The reader can *compute*
   where the next field is -- "offset + 4 bytes is the length" -- instead of
   scanning for it. Fixed-width fields are a `struct`; JSON is free text you must
   parse.
2. **Length-prefixing kills delimiter-hunting.** "Read 4 bytes for the length,
   then read exactly that many bytes" ([`core.ts`](../src/core.ts) L689-701).
   No scanning for a closing quote, no escaping. Crucially, the value can then
   contain *any* byte -- even `0x00`, even `"` -- so the store is byte-safe and
   can hold arbitrary blobs. Text formats are not byte-safe.
3. **Space and speed.** Binary integers are smaller than their text spellings and
   need no parser; `readU32` ([`core.ts`](../src/core.ts) L585) turns 4 bytes into
   a number with one shift-and-add.
4. **Sortability.** Ordering over raw bytes is exact and stable, and big-endian
   makes byte-lexicographic order match numeric order. String order is not stable
   across encodings (`"10" < "2"` in UTF-16). See `compareKeys`
   ([`core.ts`](../src/core.ts) L354).

The **CRC-32** ([`core.ts`](../src/core.ts) L600, written without a lookup table
so the mechanism stays visible) is the record's "is this complete?" checksum. It
is what lets recovery tell a fully-written record from one a crash left
half-flushed.

---

## 4. The write path: two operations, no magic

A common early misconception: "every write is appended to the file, so writing to
the file must keep memory in sync automatically." It does not. There is **no
magic** and **no automatic bridge** between the file and the in-memory data.
Appending (`append` in [`adapter/node-fs.ts`](../src/adapter/node-fs.ts)) only
means "writes go to the end of the file." It says nothing about memory.

Memory and disk are two separate worlds -- JavaScript arrays on the heap, and a
byte stream on disk -- and *the kernel's code explicitly bridges them*. Writing
`employees.insert(...)` runs through `transact`
([`core.ts`](../src/core.ts) L1161):

```ts
transact(run) {
  const working = committed.slice();          // 1) a COPY of the list of blocks
  const journal = [];
  let over = false;
  const result = run(makeTransaction(working, journal, () => {
    if (over) throw new LibreDbError("ASYNC_TRANSACTION", "...");
  }));
  //   inside, each tx.set calls the function above, makes the op, and then:
  //     applySet(working, key, value)   // (A) update the in-memory COPY   L477
  //     journal.push(op)                // records the op in a list        L478
  //   in this order: a write that throws half way must be in neither of the two
  if (log !== null && journal.length > 0) {
    assertNotFailed();                        // throws if an earlier write failed on the disk
    const record = log.encode(journal);       // the bytes; failing here only aborts L1195
    log.append(record);                       // (B) write to DISK (append + fsync)  L1196
  }
  over = true;                                // a late tx.set throws from here on L1202
  committed = working;                        // (C) make it official (atomic swap)  L1203
}
```

So a write is **three explicit, hand-written steps**, two in memory and one on
disk: (A) update the working copy, (B) append the record to disk and fsync, (C)
swap the reference. Appending governs only *where in the file* (B) writes; it
has zero connection to (A) or (C). The only thing linking file and memory is this
function.

Three design choices fall out of this being explicit:

- **Copy-on-write commit.** The transaction works on a *copy* (`working`). It is a copy
  of the list of blocks, not of the entries: a write puts a changed copy of one block in
  that list, and the blocks themselves are shared and no write changes them. A successful
  commit is a single atomic reference assignment `committed = working`
  ([`core.ts`](../src/core.ts) L1203). If `run` throws, that line is never reached
  and `committed` keeps its old value -- so an abort applies nothing, with no undo
  logic. Atomicity is "the reference either changed or it did not."
- **The order matters: disk before memory.** (B) runs before (C). If the disk
  append fails, we cut the log back to where it was and throw a typed error (code
  `FAILED`) *before* the swap, so memory keeps the prior state -- and the database
  latches: every later `transact()` that writes throws `FAILED` in place of (B),
  until close and reopen, because the cut may have failed too and left a torn record
  that only recovery can repair. Reads touch neither (B) nor (C), so they go on.
  This is only possible *because* they are separate operations you can order.
- **A `tx` that is over takes no more writes.** After (C) the copy *is* the store. A
  callback that went on after an `await` and called `tx.set` would change it with no
  (B) behind it: a row that every read shows until the next open. So once (C) is
  reached, `set` and `delete` on that `tx` throw `ASYNC_TRANSACTION`, the error an
  async body gets. Reads still answer from the snapshot. A transaction that did not
  commit has given its error already, and a late write to its discarded copy is
  harmless, so that one throws nothing.

A subtle bonus: writes within one transaction accumulate in `journal` (a list in
RAM) and are flushed as **one** appended record ([`core.ts`](../src/core.ts)
L1196). Five `set`s in a transaction produce one disk append, not five -- atomicity
and throughput at once.

> Aside: memory-mapped files (mmap) *do* let the OS couple a memory region to a
> file. LibreDB deliberately does not use mmap -- it blurs *when* durability
> happens and pulls OS paging mechanics into the reasoning, against the
> comprehension budget. Explicit, hand-coded sync is more lines but fully visible.

---

## 5. Durability: fsync, the page cache, and what we do not delegate

It is tempting to think that once we delegate file I/O to Node and the OS, "data
loss on sudden shutdown is not our problem anymore." That inverts cause and
effect. The worry is very much real -- it is *the* central worry -- and the only
reason it *feels* gone is that LibreDB was built specifically to handle it, with
the WAL, `fsync`, CRC, and recovery.

Here is the danger. `append` hands bytes to the OS, but the OS may keep them in
its **page cache** (RAM) and write to the physical device "later." If the power
fails in that window, a commit you already reported as successful is lost.
**`fsync`** ([`core.ts`](../src/core.ts) L260, called at L995; `fsyncSync` in the
Node adapter) is the command that closes this window: "OS, flush this file to
durable storage now, and do not return until it is there." It is the single line
that gives the word "durability" its weight.

So the correct mental model is: **we delegate the mechanics but not the
durability.** Byte transport, syscalls, disk scheduling -- delegated and
forgotten. But *when* bytes become durable is something we reach down through the
abstraction and command, precisely because the lower layer's default (lazy
writeback) is unsafe. Delegating is not the same as forgetting.

"No data loss" is also not absolute -- it loses exactly the *right* thing:

- Committed (fsync'd) data survives; recovery brings it back.
- An in-flight transaction not yet fsync'd is lost -- which is *correct*
  (atomicity: it never happened).
- A torn last record is truncated away on recovery, fsync'd, and reported through
  the `onRecovery` open option ([`core.ts`](../src/core.ts) L916-935).

**The trust boundary.** Good systems do not "trust the language" broadly; they
shrink and make explicit exactly what they must trust. The kernel imports nothing
from `node:`. Every byte to disk goes through one tiny interface, the
`FileSystem` seam ([`core.ts`](../src/core.ts) L223-278):

```ts
interface FileSystem { open(path): WalFile; lock?(path): release }  // lock is optional
interface WalFile { size; read; append; fsync; truncate; close; rewrite? }
interface RewriteFile extends WalFile { commit }  // that is all
```

That is auditable trust, not blind trust: "everything I need from the outside
world is these six operations," plus an optional seventh that compaction uses to
put a new file in the old one's place. The Node adapter
([`adapter/node-fs.ts`](../src/adapter/node-fs.ts)) fills it with `node:fs`; the
browser adapter ([`adapter/opfs.ts`](../src/adapter/opfs.ts)) fills it with OPFS;
a test fills it with a fake to simulate crashes. The kernel knows none of them --
dependency inversion in service of comprehension and portability. The honest
floor: even `fsync`'s guarantee ultimately depends on the hardware honoring it
(some disks have their own write cache), but that is the OS/hardware contract, one
layer below yours.

---

## 6. The read path: cold recovery and hot queries

Writing is easy ("append to the end"). Reading looks harder -- if you write
everything, including dead records, out of order, you have to work to read it
back. LibreDB's answer has two parts, and only the first part is the "hard work":

```
1. COLD read (recovery)  -- from disk, at open, ONCE.       the "work hard" moment
2. HOT read (query)      -- from memory, many times, cheap. every get / getRange
```

The trick that makes even the cold read mechanical rather than guesswork: **the
write format was designed for the reader.** Every record is length-framed, so the
reader never guesses where a record ends -- it reads the header, jumps exactly
that many bytes, and lands on the next record. The format is *self-describing*.

**Cold read -- `recover`** ([`core.ts`](../src/core.ts) L846) reads the file a
piece at a time and replays every record:

```
identify the file first (`recover`, L846):
  empty file -> new database (header written with the first commit)
  starts with "LRDB" magic -> v1; a newer version -> throw UNSUPPORTED_VERSION
  no magic, but the first record replays cleanly -> legacy v0.1.x
  anything else -> throw NOT_A_DATABASE; the file is left untouched
then replay records (`replayLog`, L797):
  read the record header (12 bytes v1, 8 legacy) -> payloadLength, checksums
  v1: if the header fails its own checksum:
    with more than zeros after it -> throw CORRUPT_WAL               L808
    with only zeros after it      -> STOP: torn tail                 L810
  end = header end + payloadLength
  if end > file length -> STOP: torn tail                            L813
  if crc32(payload) != stored crc:
    with data after it -> throw CORRUPT_WAL, never truncate          L817
    at the file's end  -> STOP: damaged tail                         L822
  replayPayload(payload) -> apply set/delete                         L824
  offset = end
leftover tail bytes -> truncate + fsync, reported via onRecovery    L916-935
```

Three things happen as the flat log becomes the in-memory state -- this is the
whole of "reading":

1. **Collapse.** Superseded records and tombstones are replayed and dropped via
   `applySet` / `applyDelete` ([`core.ts`](../src/core.ts) L407, L418) -- the same
   functions live writes use, so "what a set means" has exactly one definition. Only
   recovery lets them change a block in place, because nobody has seen its blocks yet.
   The last write of a key wins. In `demo.libredb`, `project:1` is written twice
   on disk but collapses to one live key in memory.
2. **Re-sort.** On disk, records are in *write order* (chronological). In memory,
   they are in *key order* (sorted, byte-lexicographic). This is a real physical
   reorganization, not just cleaning:

   ```
   DISK (write order)           MEMORY (key order, sorted)
   0  \0catalog:users           \0catalog:people
   1  users:1                   \0catalog:users
   2  users:2                   config:locale
   3  \0catalog:people          config:theme
   3  people:1                  people:1
   ...                          people:2
   8  project:1  (dead)         project:1   (collapsed)
   9  project:1  (live)         project:2
   10 project:2                 session:abc
                                users:1
                                users:2
   ```

   Sorting is what makes queries cheap (below); the cold read pays for it once.
3. **Restructure.** A flat, framed byte stream becomes JavaScript arrays of
   `{key, value}` objects (`StoredEntry`, [`core.ts`](../src/core.ts) L340): a list of
   sorted blocks with at most 128 entries each (`Blocks`, L372). The framing (lengths,
   CRC) is gone -- the JS arrays hold structure natively.

Torn-tail handling is the payoff of append-only: because a crash can only damage
the last record, recovery trusts every record up to a genuinely torn or half-flushed
tail, truncates that tail away (fsync'd, and reported through the `onRecovery` open
option so it is never silent), and refuses to open with a `CORRUPT_WAL` error when a
record fails its checksum with intact data after it -- that is corruption, not a crash
artifact, and truncating there would silently destroy committed records.

**Hot read -- queries.** Once in memory, reads never touch disk:

- `get(key)` is a **binary search** for the block and another one inside it
  (`locate`, [`core.ts`](../src/core.ts) L388; `get` at L468) -- O(log n), like finding
  the page of a dictionary by halving, and then the word on it.
- `getRange(start, end)` is "find the start, walk until the end"
  ([`core.ts`](../src/core.ts) L486-510). Because the blocks and the entries in them
  are sorted, all keys in a range are contiguous -- which is why `prefix("users:")`
  (scanning a table) is cheap even though `users:1` and `users:2` were far apart on disk.
- **Read-your-writes**: a transaction reads from its `working` copy, so it sees
  its own not-yet-committed writes ([`core.ts`](../src/core.ts) L466-471).

The resolution to the "reading is hard" worry: all the hard work is concentrated
into a *single moment* (open), which produces a clean sorted structure that makes
every subsequent read easy. And that one moment can be shortened by compaction
(`db.compact()`), since a bloated log means replaying more dead records on every
open.

---

## 7. Three representations of the same data

A single insight ties the whole kernel together: **logical content and physical
representation are different things.** The same live key/value set exists in three
physical forms at once, each optimized for a different job:

| Aspect | Disk (WAL) | Kernel memory (`committed`) | Lens surface |
| --- | --- | --- | --- |
| Type | flat framed byte stream | JS arrays of `{key, value}`, in blocks | strings / JSON |
| Order | write order (chronological) | key order (sorted) | key order |
| Dead records | present | absent (collapsed) | absent |
| Framing | length prefixes + CRC | none (JS holds structure) | none |
| key/value form | raw bytes | **still raw bytes** (`Uint8Array`) | decoded string |
| Optimized for | append + durability | search | ergonomics |

Two points surprise most learners:

- **In kernel memory, keys and values are still `Uint8Array`, not strings.**
  `StoredEntry` is `{key: Uint8Array, value: Uint8Array}`
  ([`core.ts`](../src/core.ts) L340, L94, L98). The kernel never decodes to strings;
  that happens one layer up, in the lens (`encode`/`decode` in
  [`lens/kv.ts`](../src/lens/kv.ts)). Strings are *born at the lens*, not in the
  kernel.
- **Recovery is therefore a format converter**, turning a chronological byte
  stream into sorted, collapsed, structured blocks. That conversion is the
  essence of the cold read.

This layering is exactly why LibreDB is multi-model: the byte substrate stays
honest and uninterpreted, and different lenses (kv, document, relational) put
different interpretations on the same bytes. See
[`ARCHITECTURE.md` section 6](../ARCHITECTURE.md) for the lenses.

---

## 8. The lifecycle: open, use, close -- and the memory constraint

Concretely, for an app using the npm package:

```ts
import { open, table } from "@libredb/libredb";

const db = open({ path: "hr.libredb" });   // COLD BOOT: every record replayed, memory built
const employees = table(db, "employees", { primaryKey: "id",
  columns: { id: "string", name: "string", salary: "number" } });

const ada = employees.get("1");            // from memory (binary search)
employees.insert({ id: "9", name: "Linus", salary: 5000 }); // append + fsync
for (const row of employees.all()) { /* ... */ }            // from memory, sorted

db.close();                                // free memory, close the file descriptor
```

- **`open`** ([`index.ts`](../src/index.ts) wires the `node:fs` adapter when a
  path is given without one) calls `openLog` -> `recover`
  ([`core.ts`](../src/core.ts) L958, L846). It opens one descriptor for everything,
  reads it from start to end, 4 MiB at a time (a positional-read loop over the file
  descriptor in the Node adapter), and replays it into the sorted blocks
  of `committed`. This is the cold boot.
- **Use.** Reads come from memory; writes append + fsync through the descriptor
  that stays open for the session.
- **`close`** ([`core.ts`](../src/core.ts) L1218) sets `closed`, closes the file
  descriptor (`log.close()`), releases the exclusive open lock, and drops the
  store (`committed = []`) for GC. It is idempotent. Importantly, **durability
  does not depend on `close`** -- every commit was already fsync'd, so
  committed data survives even a crash with no `close`. `close` only releases
  resources.

**The memory model, and its one big consequence.** Two memory moments matter:

- *Transient peak* at open: the store as it grows, plus the piece of the file that
  is being replayed: 4 MiB, or one record if that is longer.
- *Retained*: the live data only (say 50 MB of a 500 MB file), because recovery
  collapsed the dead records, plus what the runtime keeps for each record: about 500
  bytes, whatever its size, as V8 counts it. The process holds more than V8 has in
  use ([README](../README.md#performance-envelope)).

So a 500 MB file with 50 MB of live data settles to ~75 MB in V8 with records
of 1 KB, and to ~220 MB with records of 100 bytes. But note what this means:
**the entire live dataset must fit in RAM.** LibreDB is an
*in-memory database with a durable log*, not a disk-paged engine. This is a
deliberate simplicity choice (see [`docs/DESIGN.md`](./DESIGN.md)), with a
trade-off:

| | PostgreSQL | LibreDB (today) |
| --- | --- | --- |
| In memory | hot pages only (buffer pool) | the entire live dataset |
| 1 TB data, 16 GB RAM? | works (pages in/out from disk) | does not fit |
| Reads | may hit disk | always from memory (very fast) |
| Cost | complex (buffer pool, page manager) | simple, readable core |

The upside of the constraint is that reads never touch disk, so for a dataset
that fits in RAM, LibreDB reads are extremely fast. Growing past RAM would reopen
the in-memory sorted blocks in favor of an on-disk paged structure (a B-tree or
LSM tree) -- the deepest possible change, listed as a scaling decision in
[`ARCHITECTURE.md` section 10.3](../ARCHITECTURE.md).

---

## 9. How LibreDB compares to other databases

LibreDB is not trying to be Postgres. The comparison is useful for locating it,
not for scoring it.

| Dimension | PostgreSQL | SQLite | LibreDB |
| --- | --- | --- | --- |
| Durable log | WAL (`pg_wal/`) | WAL mode (`-wal` file) | the `.libredb` file itself |
| Main data store | heap + B-tree data files | B-tree in one file | none on disk; sorted blocks in RAM |
| Current state lives | on disk, cached in buffer pool | on disk (paged) | in RAM (whole live set) |
| Reclaiming dead data | `VACUUM` (dead tuples) | `VACUUM` | `db.compact()`, on request |
| Concurrency | MVCC, many writers | reader/writer locking | serial (single-threaded); serializable by construction |
| Interface | SQL over the network | SQL, embedded | typed lenses, embedded, synchronous |
| Larger than RAM | yes | yes | no |
| Read the source in an afternoon | no | almost | yes (the point) |

Two structural facts explain most of the differences:

1. **Most engines keep two disk structures** (an append-only log *and* an
   in-place-updated main store), splitting "be safe/fast to write" from "be
   queryable." LibreDB keeps only the log on disk and puts the queryable form in
   RAM. This is why its core is small and why it must fit in RAM.
2. **The `VACUUM` you have run in Postgres/Oracle/SQL Server** is the same family
   of problem as LibreDB's compaction. Append-only structures always accumulate dead
   versions (Postgres dead tuples, LibreDB duplicate records), and something must
   periodically reclaim them. Postgres has `VACUUM` and a background worker that
   runs it; LibreDB has `compact()`, and leaves running it to the application.

Serializability deserves a note. In Postgres, serializable isolation is expensive
machinery (MVCC + conflict detection). In LibreDB it is *free*: the API is
synchronous and single-threaded, so each transaction body runs to completion
before the next begins -- the schedule is serial by construction, and the kernel
forbids nested transactions to keep it that way
([`core.ts`](../src/core.ts) L1124-1126). Cheap serializability is a gift of the
constraint, not a feature that was built.

---

## 10. Where LibreDB is strong

- **Comprehensibility as a feature.** The entire durability core is one small
  file you can read in an afternoon. The file boundary is the trust boundary
  ([`ARCHITECTURE.md`](../ARCHITECTURE.md)); you can audit exactly what you trust.
- **Fast reads.** Everything queryable is in RAM in sorted blocks; reads never
  touch disk. Binary search and contiguous range scans are cheap.
- **Honest, simple durability.** One mechanism (append + fsync + CRC + replay),
  no separate data file to keep in sync, no checkpoint machinery. A commit is
  durable the instant it returns. Compaction adds one step to it: a rename.
- **A byte-honest multi-model foundation.** The kernel stores opaque bytes in a
  single ordered keyspace; three data models (kv, document, relational) are lenses
  over it with no duplicated storage.
- **A small, explicit trust boundary.** The `FileSystem` seam is `open` (plus an
  optional advisory `lock`) returning a six-operation file handle (plus an
  optional `rewrite`, which compaction needs). The same
  kernel runs on Node, in the browser (OPFS), and against a fault-injecting
  fake, with zero `node:` imports in the core.
- **Free serializability.** The serial execution model gives the strongest
  isolation level at no cost.
- **Reliability discipline.** 100% line/function/statement coverage, plus a
  deterministic-simulation crash/recovery harness ([`docs/RELIABILITY.md`](./RELIABILITY.md),
  [`src/sim/`](../src/sim/)).

---

## 11. What LibreDB deliberately avoids

These are conscious omissions, not gaps of neglect. Each is a decision to keep the
kernel small; see [`ARCHITECTURE.md` section 10.2/10.3](../ARCHITECTURE.md) and
[`docs/DESIGN.md`](./DESIGN.md).

- **Automatic compaction.** The kernel never rewrites the log by itself: that
  holds everything up while it runs, and only the application knows when a pause
  is welcome. A `hr.libredb` written for months will bloat until something calls
  `db.compact()`.
- **Larger-than-RAM storage.** No disk paging; the live set must fit in RAM.
  Adding it means an on-disk B-tree/LSM -- the deepest change, deliberately not
  taken in v1.
- **Concurrent writers / MVCC.** Serializability is currently free *because*
  execution is serial. Real concurrency would mean MVCC or OCC with conflict
  detection -- a much larger kernel. Deferred on purpose.
- **A SQL engine.** The relational lens is a relational *view*, not SQL. A SQL
  parser/planner would put LibreDB head-to-head with SQLite, a competition the
  project explicitly refuses (see [`MANIFESTO.md`](../MANIFESTO.md)).
- **mmap and OS-coupled memory.** Explicit hand-coded sync is chosen over
  memory-mapped files for clarity and control over the durability point.
- **Group commit / fsync batching.** Decided against on 2026-12-30
  ([#62](https://github.com/libredb/libredb-database/issues/62)): a commit returns
  after its own fsync, so no two ever wait for the same one, and a mode could only
  report a commit before it is on disk. Many writes in one `transact()` have one fsync.

The unifying rule: **durability hardening lands inside the guarded core under
heavy review; scaling features are pushed above the trust boundary wherever the
ordered-KV substrate allows.** The kernel earns production by staying small and
correct, not by absorbing every feature.

---

## 12. Glossary

- **WAL (write-ahead log).** An append-only file of change records; the durable
  representation. In LibreDB, the WAL *is* the database.
- **fsync.** A syscall that forces buffered writes to physical storage before
  returning; the durability point of a commit.
- **Page cache.** The OS's in-RAM buffer of file data; makes writes fast but
  loses unflushed data on power failure (hence fsync).
- **CRC-32.** A checksum used to detect a partially written (torn) record.
- **Tombstone.** A record that marks a key as deleted, rather than physically
  erasing it.
- **Compaction / checkpointing.** Rewriting the log to keep only live data,
  reclaiming space and speeding recovery. The log-structured analog of `VACUUM`.
- **Big-endian.** Byte order with the most significant byte first; makes
  byte-lexicographic order match numeric order.
- **Length-prefixing.** Writing a field's length before the field so the reader
  knows exactly how many bytes to read, with no delimiters.
- **Copy-on-write commit.** A transaction mutates a copy of the state; commit is a
  single atomic reference swap.
- **Read-your-writes.** Within a transaction, reads see that transaction's own
  pending writes.
- **Serializable.** The strongest isolation level; here achieved for free by
  serial, single-threaded execution.
- **MVCC.** Multi-version concurrency control -- keeping multiple versions of a row
  so readers and writers do not block. LibreDB does not use it.
- **Lens.** A typed view over the byte substrate (kv, document, relational) that
  adds ergonomics but no storage.
- **Trust boundary.** The small, explicit surface the system must trust; in
  LibreDB, `core.ts` plus the `FileSystem` interface.

---

## 13. References

**Source (all line numbers are [`src/core.ts`](../src/core.ts) unless noted):**

- Types: `LibreDbError`/`ErrorCode` (L50-83), `Key`/`Value` (L94-98), `Transaction`
  (L137-153), `FileSystem`/`WalFile` (L223-278), `RecoveryInfo` (L282-287),
  `OpenOptions` (L296-317).
- Ordered store: `compareKeys` (L354), `Blocks` (L372), `locate` (L388), `applySet` (L407),
  `applyDelete` (L418), `makeTransaction` (L466).
- Record codec: format comment (L514-553), `writeU32` (L576), `readU32` (L585),
  `crc32` (L600), `encodeFileHeader` (L614), `encodeRecord` (L628),
  `replayPayload` (L681).
- Durability + recovery: `replayLog` (L797), `recover` (L846), `isLegacyLog` (L898),
  `finishReplay` (L916), `openLog` (L958, fsync at L995), `open` (L1057),
  `transact` (L1161, disk-then-memory at L1196-1203), `compact` (L1211; the new log is
  written at L1009 and put in place at L1025), `close` (L1218).
- Adapters and lenses: [`src/adapter/node-fs.ts`](../src/adapter/node-fs.ts),
  [`src/adapter/opfs.ts`](../src/adapter/opfs.ts),
  [`src/adapter/store.ts`](../src/adapter/store.ts),
  [`src/lens/kv.ts`](../src/lens/kv.ts),
  [`src/lens/catalog.ts`](../src/lens/catalog.ts),
  [`src/index.ts`](../src/index.ts).

**Documents:**

- [`ARCHITECTURE.md`](../ARCHITECTURE.md) -- authoritative structure and algorithms.
- [`docs/DESIGN.md`](./DESIGN.md) -- locked decisions and rationale.
- [`MANIFESTO.md`](../MANIFESTO.md) -- what LibreDB refuses to be.
- [`docs/RELIABILITY.md`](./RELIABILITY.md) -- the deterministic-simulation harness.

**Issues:**

- [#9](https://github.com/libredb/libredb-database/issues/9) -- kernel durability
  hardening (WAL headers, fsync-batching, DST fault profiles).
- [#12](https://github.com/libredb/libredb-database/issues/12) -- WAL compaction.
