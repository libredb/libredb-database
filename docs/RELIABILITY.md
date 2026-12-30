# Reliability — the durability contract, precisely

Durability is the trust-critical promise, so it is stated here with its exact scope — the guarantee,
the failure modes outside it, and how each one is handled. The crash/recovery path is proven with
**deterministic simulation testing (DST)** — the write-ahead log tortured under a seeded, in-memory
simulated filesystem — plus IO-fault injection and a binary fuzz suite.

## The contract

**On a healthy disk, a `transact()` that returns has been fsync'd and survives a crash.** A crash can
only ever damage the last, un-fsync'd record. The file then ends in the middle of it, or in zeros,
because a file system can record the new size of a file before it writes the bytes (ext4 does so with
its default settings). Recovery detects both (length framing + CRC-32), truncates the record away, and
reports the truncation through the `onRecovery` open option: never silently, and never more than that
one record. One tear it refuses instead (`CORRUPT_WAL`, below): of a commit that spans several pages,
the first was lost and a later one was written, which cannot be told from damage in front of commits
that were acknowledged.

The failure modes *outside* the clean-crash model are handled explicitly rather than assumed away:

- **A failed append or fsync (ENOSPC, EIO) takes the commit back and latches the database.** The log is
  cut to where it was, so the next open neither finds a commit that was reported as failed nor builds on
  it: after a failed fsync a record can read back whole and still never reach the disk (the "fsyncgate"
  lesson), and every commit behind it would be lost with it. On a disk that has just failed the cut can
  fail as well, and then the tail may hold a torn record or the failed commit. So every later
  `transact()` that writes, and `compact()`, throws `code: "FAILED"` with the `cause` of that first
  failure, and changes nothing until the file is closed and reopened, which repairs a torn tail.
  Without the latch, later "successful" commits would sit behind the torn record and be silently
  destroyed by the next recovery. What no reopen can see is a failed commit that reads back whole.
  After an error of the disk itself, call `compact()` once the database is open again: it writes
  everything anew, and on Node to another file.
- **Reads go on after such a failure.** The acknowledged state is whole in memory, so a `transact()`
  that only reads returns, and so does every read of a lens. They see exactly what was acknowledged,
  without the commit that failed. So a read that works is no sign that a write would. If the file may
  be damaged as well, do not close the database before its data is [somewhere else](#getting-the-data-out-of-a-database-that-cannot-write).
- **A transaction of 2 GiB or more is refused** (`code: "INVALID_ARGUMENT"`) before anything is written.
  It goes to the file as one record, and neither Node nor Bun writes that much in one call. The
  database goes on; split the load into several transactions.
- **A second writer is refused.** `open({ path })` takes an exclusive lock (`<path>.lock`, holder
  pid/host recorded); a second open — same process or another — throws `code: "LOCKED"` instead of
  silently diverging two in-memory stores over one log. The lock belongs to the file, so a symbolic
  link is followed first: a second open through a link is refused too, and the lock lies beside the
  file, not beside the link. So a container needs the folder of the database mounted, not the file
  alone: otherwise the lock stays inside, and nobody outside sees it.
  A lock whose holder is verifiably dead is reclaimed automatically, also
  after a power loss, and of several openers that find one exactly one gets the file: a dead lock is
  only ever removed under a lock of its own, and a live one is never touched. A pid alone does not
  verify a death, because pids are reused (a container killed and restarted hands out the same ones),
  so on Linux the lock also records when the holder started, and in which container: the same pid with
  another start is a dead holder, and a holder in another container is never judged by its pid, also
  when the two share a pod, a network or a host name. A container is known by what it keeps when it is
  started again: in Kubernetes the pod and its name there, in Docker its id and the directory of its
  overlay that takes its writes. One that crashed and was then *replaced* (not restarted) leaves a lock
  nobody can verify. So does one that keeps less than that (another storage driver, another runtime, a
  sandbox with pids of its own), until the machine is started again. Then make sure nothing else has
  the file open and remove the `.lock` file, or let the CLI's `--force` do it. What has no such name is
  known by its host name alone, so machines that share a file need host names of their own, and so do
  system containers such as LXC.
- **A file that is not a LibreDB database is refused, untouched.** New databases carry an `LRDB`
  magic/version header; a foreign file (a typo'd path) throws `code: "NOT_A_DATABASE"` and is left
  byte-for-byte intact. Headerless files written by v0.1.x still open through a legacy read path. What
  a crash can leave of a database's very first commit, less than the header or zeros in its place, is
  refused too: nothing in it was acknowledged, so delete the file.
- **Mid-log corruption refuses to open.** A record that fails its checksum with intact records *after*
  it cannot be a crash artifact (only the final append can tear) — it is damage to once-durable bytes
  (bit rot, a partial copy). Recovery throws `code: "CORRUPT_WAL"` and truncates nothing, preserving
  the evidence and the committed records behind it. An application that had the database open before
  still has the data in memory, and a restart loses it: copy the file elsewhere, and a leftover
  `<path>.libredb-compact` with it, then let the application call `db.compact()`, which deletes that one
  and writes a whole file. It refuses after a commit that failed on the disk (`FAILED`), and when
  another file has taken the place of the one it has open. Then
  [read the data out](#getting-the-data-out-of-a-database-that-cannot-write) before the application
  ends.
  The v1 record header additionally checksums its own *length field*, so a damaged length is also
  refused as corruption instead of being mistaken for
  a torn tail (a tear loses bytes at the end; it never rewrites bytes already written). Only with
  nothing but zeros after it is it taken for one. Zeros that damage left at the end of the file look
  the same and are cut off as well, however many commits they replaced: `truncatedBytes` says how much.
  Headerless v0.1.x files have no header checksum, so a damaged legacy length field still reads as a
  torn tail, and zeros read as empty records that nothing reports: documented legacy limitations the
  v1 format closes.
- **Downgrade warning.** A v1 file opened by LibreDB 0.1.3 or older is silently truncated to zero (the
  old recovery cannot recognize the header). Never downgrade past this version with live data; back up
  first. Also: a headerless legacy file whose only record is torn now refuses to open (it is
  indistinguishable from a foreign file); 0.1.3 opened it as empty.
- **Compaction never puts the log at risk.** `compact()` writes the live data to a second file,
  `<path>.libredb-compact`, fsyncs it, and only then renames it over the log, so a crash at any moment
  leaves the old log or the new one, each complete. If writing fails (a full disk), the error
  surfaces, the second file is removed and the database goes on with the log it had; if the rename
  fails, the database latches like after a failed commit. A crash can leave the second file behind:
  the next compaction replaces it, and deleting it is safe as long as the log has lost nothing. If the
  log was damaged since, the second file may be the last whole copy, also when the log opens whole
  again because an open has cut the damaged end off. A log that something else replaced while the
  database was open (a restored backup, a sync tool) is not overwritten: `compact()` refuses.
- **Nor does it in the browser, where one file cannot replace another.** On OPFS the new log is
  written behind the old one in the same file, copied over it, and the rest is cut off. Every step is
  flushed before the next one begins, so a crash at any moment leaves one of the two logs complete,
  and the next `open()` finishes what was begun. From the moment the new log counts until the old one
  is gone, the header carries a mark that makes every other reader (Node, the CLI, earlier versions
  from 0.2 on) refuse the file with `code: "UNSUPPORTED_VERSION"` instead of misreading it. If a step
  fails, it ends as above: with the old log and an error, or latched until the next open.
- **A short read is an IO fault, not missing data.** Recovery reads the log a piece at a time. If the
  filesystem returns fewer bytes for one of them than the file held when recovery began, it throws
  (`code: "INCOMPLETE_READ"`) instead of mistaking the cut for a torn tail and truncating committed
  transactions. A filesystem of your own that returns more than it was asked for is refused the same
  way: the bytes on top would pass for the log that follows. And so is a file that has another length
  when an incomplete record is to be cut off its end: something that heeds no lock is writing to it,
  for example a backup being copied back. In Firefox nothing throws when the disk refuses, and the
  count that a read or a write on OPFS returns can be wrong. So the adapter goes by what is there: a
  write has to show in the file's length or read back, and the last byte of a read has to have come.
  What does not is an IO fault, `INCOMPLETE_WRITE` or `INCOMPLETE_READ`, from `open()` and `compact()`
  as well.
- **Opening a database fsyncs the parent directory** (POSIX does not make a new directory entry
  durable until then, and whoever created the file or compacted it may have been killed before doing
  so), and a recovery truncation is itself fsync'd. On platforms without directory fsync (Windows),
  new-file entry durability is the OS's best effort.
- **In the browser (OPFS), the durability point is `flush()`**, which may be weaker than a POSIX
  `fsync` against power loss — see [`BROWSER.md`](./BROWSER.md). Compaction there also counts on it to
  keep its steps in order. A crash of the tab or the browser cannot change that order. A power cut in
  the middle of a compaction can, where `flush()` does not reach the disk itself, and may then damage
  the file.

## Getting the data out of a database that cannot write

A database that refuses every write with `FAILED` still has all that was acknowledged. When its file
is whole and its disk has room again, closing and reopening it is enough. While the disk is full
`open()` can throw, because it writes a lock; `open({ path, fs: readonlyFileSystem() })` still reads
the file then. When the file may be damaged, or its disk is failing, copy everything into a new file on
another disk first, from the program that has it open:

```ts
import { open } from "@libredb/libredb";

const copy = open({ path: "/mnt/other-disk/app.libredb" }); // a file that does not exist yet
try {
  db.transact((from) =>
    copy.transact((to) => {
      // Every key that a lens writes sorts below 0xff. If you write keys of your own bytes, take a higher end.
      for (const { key, value } of from.getRange(new Uint8Array(), Uint8Array.of(0xff))) to.set(key, value);
    }),
  );
} finally {
  copy.close(); // also when it failed, or its lock refuses the next try
}
```

The keys of the lenses are among them, so the copy has the catalog, the schemas and the indexes too,
and opens with `kv`, `doc` and `table` like the original. It is one transaction: if the other disk
fails as well, the copy has nothing, and the original goes on answering. Delete the file of the copy
then, and run the lines again. The copy is held in memory too, so make sure first that the process can
take about as much again as it uses now: one that is killed for its memory takes the data along. A
transaction is limited to 2 GiB, so copy more than that in several ranges.

## How it works

The kernel reaches the disk only through an injectable FS seam (`open({ path, fs })`), so a test can
run the real engine on a `SimFS` that crashes on command, tears the un-fsync'd tail at a seeded point
or fills it with zeros from there on, and injects CRC corruption or short reads.

Every run is driven by one integer seed and a seeded workload of `set` / `delete` / `transact`
operations. After the crash and reopen, recovery must reproduce **a valid committed prefix** of the
workload — every transaction that returned successfully, and never a torn or un-committed one. An
independent committed-map model (sharing no code with the engine) is the oracle the recovered state is
compared against.

Beyond clean crashes, the suite injects the IO faults the contract above names: an append that
persists only a torn prefix then throws, an fsync that throws and leaves bytes that can be read but
never reach the disk, short reads, mid-log corruption, and multi-cycle crash-recover-write schedules.
Each case asserts that acknowledged commits survive, that a failed commit is gone, and that the
database latches instead of appending past damage. A separate seeded fuzz drives binary keys
and values (the full byte alphabet, empty and multi-KB payloads) through commit/crash/recovery and
asserts the recovered store is exactly the model and strictly sorted.

Recovery reads 4 MiB at a time, more than a simulated log holds. So a profile of its own recovers every
seed's log again with reads of one byte up to a few hundred, damages it, lets each read in turn come
back short, and requires the same result as from a single read.

Compaction is the one operation that replaces the log instead of appending to it, so it is tortured
exhaustively rather than at one seeded point: for every seed, power is lost in the middle of each
write the rewrite does, one run per write, and what reopens must be exactly the committed state.

On OPFS it even writes over the old log, below the seam that `SimFS` stands in for. So there the real
adapter runs on a simulated sync access handle, whose crash decides for every call since the last
flush whether it got to the disk, in part or not at all. Power is lost in each call of the compaction
and again in each call of the open that follows. Every call is also made to fail, alone and together
with those that would clean up after it, and a commit after that has to survive the next power loss.

What a simulation cannot know is how the browsers themselves behave. So `bun run e2e` runs the built
package on real OPFS files in Chromium, Firefox and WebKit, up to a full quota, a full disk and a
browser that is killed: see [`BROWSER.md`](./BROWSER.md#9-what-is-tested-in-real-browsers).

## Running it

The DST suite runs as part of the normal gate:

```sh
bun run test            # runs a bounded 50 seeds (fast, CI-friendly)
```

Run a longer soak by raising the seed count (and optionally the base seed). `--config=/dev/null` leaves
out `bunfig.toml`, whose demand for full coverage a single file cannot meet:

```sh
LIBREDB_DST_SEEDS=5000 bun test --config=/dev/null src/sim/dst.test.ts
LIBREDB_DST_BASE=1000000 LIBREDB_DST_SEEDS=5000 bun test --config=/dev/null src/sim/dst.test.ts
LIBREDB_DST_SEEDS=5000 bun test --config=/dev/null src/sim/compact.test.ts   # the same for compaction
LIBREDB_DST_SEEDS=5000 bun test --config=/dev/null src/sim/opfs.test.ts      # and for compaction on OPFS
LIBREDB_DST_SEEDS=5000 bun test --config=/dev/null src/sim/recovery.test.ts  # and for recovery in pieces
LIBREDB_DST_SEEDS=5000 bun test --config=/dev/null src/sim/index-store.test.ts  # and for indexes
```

## Replaying a failure

When a seed fails, the suite prints the exact replay hint — `Replay with runSeed(<seed>)`. Because
everything is seed-driven, one seed reproduces the whole run byte-for-byte:

```ts
import { runSeed } from "./src/sim/dst.ts";

const result = runSeed(42);
result.passed;     // true — recovered state is a valid committed prefix
result.recovered;  // Map of the recovered committed key-value state
result.expected;   // the model oracle's committed state
```

The DST harness lives in `src/sim/` and is excluded from the published package — it is test machinery,
not shipped code.

## The durability path, precisely

The on-disk file opens with an 8-byte header — the `LRDB` magic and a format version — which is what
lets `open()` refuse a file that is not a LibreDB database instead of misreading (and damaging) it.
Each committed transaction is then a length-framed, CRC-32-checksummed redo record appended to that
single write-ahead log (there is no separate data file — the log *is* the database). The commit
sequence is: encode the transaction's writes into one record, append it to the log, `fsync`, and only
*then* swap the in-memory committed state to make the writes visible. The fsync happens before the
swap, so a `transact()` that has returned is on disk. If the append or fsync throws, the log is cut back
to where it was, the database refuses every further write and the swap never happens: memory and disk
stay on the prior state, which can still be read. On reopen the log
is replayed into sorted blocks in memory; a torn tail record (a crash mid-append) fails its
length/CRC check and is truncated away (and reported via `onRecovery`), leaving exactly the committed
prefix — while a bad record with intact records after it refuses the open as corruption.

```mermaid
flowchart LR
    A["transact(run)"] --> B["snapshot the committed state<br/>copy-on-write"]
    B --> C["run body: set / delete / get<br/>read-your-writes on the copy"]
    C -->|body threw| X["abort: discard the copy<br/>no rollback code needed"]
    C -->|body returned| D["encode writes into one record<br/>length + crc32 + payload"]
    D --> E["append to the log file"]
    E --> F["fsync - the durability point"]
    F --> G["swap committed = working<br/>one atomic ref swap, now visible"]
```

For the full design rationale, see [`../ARCHITECTURE.md`](../ARCHITECTURE.md) sections 5 (durability)
and 9 (the IO seam and DST), and [`DESIGN.md`](./DESIGN.md).
