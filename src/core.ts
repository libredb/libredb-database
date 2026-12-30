/**
 * core.ts — the LibreDB kernel.
 *
 * This file is the trust boundary, the comprehension boundary, and the
 * architecture boundary all at once (see DESIGN.md section 5). Everything that
 * touches durability lives here and nowhere else:
 *
 *   - storage      an ordered key-value substrate
 *   - transactions atomic apply with the isolation scoped in DESIGN.md
 *   - recovery     survive a crash and reopen with consistent state
 *
 * The kernel is small because it is genuinely minimal, never because
 * complexity was swept into sibling files. Model lenses (lens/kv.ts,
 * lens/document.ts, lens/relational.ts) sit on top of this; they never
 * reach around it.
 *
 * The boundaries are declared first as types — the contract every lens builds
 * on — followed by the implementation: an ordered key-value store, serializable
 * transactions, and a write-ahead log for durability. Recovery replays that log,
 * discards a record a crash left half-written, and refuses to touch a file it
 * does not recognize as a LibreDB database.
 */

/** The LibreDB package version. Kept in sync with package.json. */
export const version = "0.5.0";

/**
 * The stable failure codes of the kernel. Every error the kernel throws is a
 * {@link LibreDbError} carrying one of these, so a caller can branch on `code`
 * instead of matching message strings (which the package is free to reword).
 *
 *   - CLOSED               the database was closed; open a new one
 *   - NESTED_TRANSACTION   transact() or compact() called inside a transaction body
 *   - ASYNC_TRANSACTION    the transaction body returned a Promise/thenable, or wrote after its transaction committed
 *   - CLOSE_IN_TRANSACTION close() called inside a transaction body
 *   - FAILED               a commit or compaction hit an IO error; reads go on, reopen to write
 *   - NOT_A_DATABASE       the file at `path` is not a LibreDB database
 *   - UNSUPPORTED_VERSION  the file was written by a newer format version
 *   - CORRUPT_WAL          mid-log corruption; refusing to destroy data
 *   - INCOMPLETE_READ      a read did not return the bytes asked for, or the file's length changed meanwhile
 *   - INCOMPLETE_WRITE     a browser wrote fewer bytes than it was given: its storage is full, or the disk failed
 *   - LOCKED               another writer holds the database open
 *   - INVALID_ARGUMENT     a malformed argument (empty path, missing or unfit fs), or a transaction of 2 GiB or more
 *
 * Two are thrown by the lenses alone, and are here because a code belongs to one list:
 *
 *   - NOT_UNIQUE           another document has the value or the id that was to be unique
 *   - STALE_INDEX          an index does not agree with its documents; createIndex() builds it again
 */
export type ErrorCode =
  | "CLOSED"
  | "NESTED_TRANSACTION"
  | "ASYNC_TRANSACTION"
  | "CLOSE_IN_TRANSACTION"
  | "FAILED"
  | "NOT_A_DATABASE"
  | "UNSUPPORTED_VERSION"
  | "CORRUPT_WAL"
  | "INCOMPLETE_READ"
  | "INCOMPLETE_WRITE"
  | "LOCKED"
  | "INVALID_ARGUMENT"
  | "NOT_UNIQUE"
  | "STALE_INDEX";

/**
 * The error type of the kernel (and of the adapters that implement its
 * filesystem seam). The `code` is the stable contract; the message is for
 * humans and may change between releases.
 */
export class LibreDbError extends Error {
  /** The stable failure code — the part of the error a caller may branch on.
   * See {@link ErrorCode} for the meaning of each value. */
  readonly code: ErrorCode;

  /** Build a kernel error: `message` is prefixed with `libredb: `, and the
   * adapter error that caused the failure (if any) rides along as `cause`. */
  constructor(code: ErrorCode, message: string, options?: { cause?: unknown }) {
    super(`libredb: ${message}`, options);
    this.name = "LibreDbError";
    this.code = code;
  }
}

/**
 * A key in the kernel: an immutable sequence of bytes.
 *
 * Keys are bytes, not strings, on purpose. Byte order is unambiguous and
 * stable (unlike JavaScript's UTF-16 string order), and only bytes let the
 * higher lenses build COMPOSITE keys by concatenation and scan them as ranges
 * — the move the whole multi-model architecture rests on. The kv lens adds
 * string ergonomics on top; the kernel stays at the honest substrate.
 */
export type Key = Uint8Array;

/** A value in the kernel: an opaque sequence of bytes. The kernel never
 * interprets a value; serialization is a lens concern, not a kernel one. */
export type Value = Uint8Array;

/** One key/value pair yielded by an ordered range scan. */
export interface Entry {
  /** The entry's key. A copy owned by the caller — mutating it cannot touch
   * the committed store. */
  readonly key: Key;
  /** The value stored under {@link key}. Also a caller-owned copy. */
  readonly value: Value;
}

/**
 * The unit of atomic work against the kernel.
 *
 * Every read and write happens inside a transaction — it is the kernel's one
 * atomicity primitive. Within a transaction, reads observe the transaction's
 * own pending writes (read-your-writes). Across transactions the isolation
 * level is SERIALIZABLE: the synchronous, single-threaded API runs each body to
 * completion before the next begins, so the schedule is always serial. The
 * kernel forbids re-entrant transactions (the only way to overlap two) to keep
 * that guarantee real — see {@link Database.transact}.
 *
 * A `tx` is good for writing until its body returns. Once the transaction has
 * committed, set() and delete() throw with code ASYNC_TRANSACTION and change
 * nothing: a callback that went on after an `await` would otherwise write into
 * memory and never into the log. A write to a transaction that was aborted is
 * dropped without an error, since its caller has had one. Reads still answer from
 * the transaction's own snapshot.
 *
 * Buffer ownership: the kernel COPIES every key and value that crosses this
 * boundary, in both directions. A caller may freely reuse a scratch buffer
 * after set()/delete(), and may freely mutate anything get()/getRange()
 * returned — neither can corrupt the committed store. A Node Buffer may be handed
 * over like any Uint8Array; what comes back is always a plain Uint8Array.
 *
 * Keys are ordered by unsigned byte-lexicographic comparison. That ordering is
 * the kernel's defining property: it is what makes `getRange` meaningful and
 * what later lenses encode their indexes against.
 */
export interface Transaction {
  /** The value for `key` (a copy), or `undefined` if it is not set. */
  get(key: Key): Value | undefined;
  /** Set `key` to `value`, overwriting any existing value. Both are copied. */
  set(key: Key, value: Value): void;
  /** Remove `key`. A no-op if it is not set. */
  delete(key: Key): void;
  /**
   * Scan the half-open range `[start, end)` in ascending key order:
   * `start` is included, `end` is excluded. The matching entries are
   * SNAPSHOTTED when iteration starts (at the first `next()`), so mutating the
   * transaction while scanning — the delete-what-you-find pattern — visits
   * every entry exactly once; the writes are visible to reads and to later
   * scans, not to this one.
   */
  getRange(start: Key, end: Key): Iterable<Entry>;
}

/**
 * An open kernel instance: the storage substrate plus its durability.
 *
 * The API is synchronous. LibreDB is embedded and single-process (its first
 * home is test/dev), and SQLite shows a synchronous core is both correct and
 * far easier to read than one colored by promises everywhere. Durability uses
 * synchronous fsync (see the write-ahead log further down).
 */
export interface Database {
  /**
   * Run `run` inside a transaction and apply its writes atomically. If `run`
   * returns, the writes commit together and become durable; if `run` throws,
   * the transaction aborts and applies nothing. The return value of `run` is
   * passed through.
   *
   * `run` MUST be synchronous. An async callback returns a pending Promise —
   * the kernel cannot see writes made after an `await`, so committing at that
   * point would silently lose them. The signature rejects a Promise-returning
   * callback at compile time (the `T extends PromiseLike ? never : ...`
   * intersection), and any thenable that slips past the types aborts the
   * transaction at runtime with {@link ErrorCode} ASYNC_TRANSACTION.
   *
   * If a commit fails to reach the disk (the append or fsync throws), the
   * database LATCHES into a failed state: until it is closed and reopened, every
   * later transact() that wrote something throws when it would commit, with code
   * FAILED and the `cause` of that failure, and applies nothing. Continuing to
   * append after a torn write could let recovery silently discard later,
   * acknowledged commits: refusing further writes is what keeps "a returned
   * transact() is durable" true. One that only reads goes on as before and sees
   * exactly the acknowledged state, which is whole in memory: should the file be
   * damaged as well, this is the way to get the data out.
   */
  transact<T>(run: (tx: Transaction) => T & (T extends PromiseLike<unknown> ? never : unknown)): T;
  /**
   * Rewrite the log so that it holds the committed state and nothing else. Until
   * then every overwritten value and deleted key stays in the file. When to do it
   * is the caller's to decide (a file that has doubled since the last time is a
   * fair sign): nothing else runs while the live data is written out, and the
   * disk needs room for a second copy of it.
   *
   * A crash leaves the old log or the new one, each complete. Failing to write
   * the new log (a full disk) surfaces the filesystem's own error, and the
   * database goes on with the old one; failing to put it in the old one's place
   * latches with code FAILED, as a failed commit does, and on a latched database
   * it is refused as a write is, before it writes anything. A value of 2 GiB or more,
   * which only a file system of the caller's own can have written, is refused with
   * code INVALID_ARGUMENT and the database goes on: delete its key first. A no-op
   * for an in-memory database, which has no log. Throws if called from inside a
   * transaction body.
   */
  compact(): void;
  /** Flush pending state and release resources. Safe to call once. Throws if
   * called from inside a transaction body. */
  close(): void;
}

/**
 * The filesystem the write-ahead log runs on — the kernel's one IO seam.
 *
 * The kernel never calls `node:fs` directly; every byte that reaches the disk
 * goes through this interface. That keeps the IO boundary explicit and in one
 * place (a readability gain), and it lets a test inject a simulated filesystem
 * to torture crash recovery without a real disk (DESIGN.md section 6.4). The
 * kernel carries NO default filesystem: a path-backed open must be given one.
 * The Node entry (index.ts) supplies a `node:fs`-backed adapter by default; the
 * browser entry supplies none. The interface is deliberately the SMALLEST set
 * of operations the WAL performs and nothing more.
 */
export interface FileSystem {
  /** Open the log file at `path` for reading and appending, creating it if it
   * is absent, and return a handle to it. Once this returns, the path durably
   * names that file. */
  open(path: string): WalFile;
  /**
   * Optional: take an exclusive advisory lock on the database at `path`,
   * returning a function that releases it. A filesystem that implements this
   * makes double-open loud: the kernel calls it before touching the file and
   * expects a second concurrent lock of the same path to throw with code
   * LOCKED. A filesystem without it (a read-only inspector, a test fake)
   * simply opts out of the protection.
   */
  lock?(path: string): () => void;
}

/**
 * An open handle to a write-ahead log file: exactly the operations the WAL
 * performs on it. Writes are append-only; recovery reads the file and may
 * truncate a torn tail.
 */
export interface WalFile {
  /** The number of bytes currently in the file. Recovery asks when it begins, and
   * again before it cuts off a torn tail. A commit asks before its append, so that
   * it can be taken back if it fails. A file system that only reads, beside a
   * program that writes, returns what the file held when it was opened. */
  size(): number;
  /** Read `length` bytes starting at `offset`. Recovery calls this once for every
   * piece of the log. May return fewer only when the file itself ends early, and
   * never more; the kernel treats anything else as an IO fault, never as missing
   * data. The array may be used again for the next call: the kernel has copied
   * what it keeps by then. */
  read(offset: number, length: number): Uint8Array;
  /** Append `bytes` to the end of the file. */
  append(bytes: Uint8Array): void;
  /** Flush appended bytes to durable storage. After this returns the bytes
   * survive a crash — the durability point of a commit. */
  fsync(): void;
  /** Shrink the file to `length` bytes, dropping anything after it. */
  truncate(length: number): void;
  /** Release the handle. */
  close(): void;
  /** Optional: start an empty file that is to replace this one, which stays as
   * it is until {@link RewriteFile.commit}. Without it {@link Database.compact}
   * is refused. */
  rewrite?(): RewriteFile;
}

/** A file that is to replace another (see {@link WalFile.rewrite}). Closing it
 * before {@link commit} discards it. */
export interface RewriteFile extends WalFile {
  /** Take the other file's path over in one step: after a crash the path names
   * the one or the other, and once this returns, durably this one. The handle
   * stays open. */
  commit(): void;
}

/** What recovery had to do to the log, reported through
 * {@link OpenOptions.onRecovery} so a torn-tail truncation is never silent. */
export interface RecoveryInfo {
  /** Bytes discarded from the tail of the log: the remains of a commit a crash
   * interrupted mid-append or, on OPFS, of a compaction, which lost nothing.
   * Always > 0 when the callback fires. */
  readonly truncatedBytes: number;
}

/**
 * How to open a kernel instance.
 *
 * With `path`, the kernel is file-backed and durable: reopening the same path
 * after a crash reconstructs exactly the committed state. Without `path`, the
 * kernel is purely in-memory — the natural fit for tests and ephemeral use.
 */
export interface OpenOptions {
  /** The file the write-ahead log lives at. Omit it for a purely in-memory
   * database (the natural fit for tests and ephemeral use). */
  readonly path?: string;
  /**
   * The filesystem the write-ahead log runs on. Optional at the type level, but a
   * path-backed open needs one at runtime: the kernel and the browser entry throw
   * when `path` is given without `fs`, while the Node entry (index.ts) supplies a
   * `node:fs` adapter by default so `open({ path })` works there. Injecting one
   * lets tests simulate crashes and IO faults deterministically (DESIGN.md section
   * 6.4). Ignored when there is no `path` (an in-memory database never touches a
   * filesystem).
   */
  readonly fs?: FileSystem;
  /**
   * Called when recovery discarded a torn tail — the bytes of a commit a crash
   * interrupted, which were never acknowledged as durable. This is the expected
   * crash-model outcome, not corruption (corruption refuses to open instead),
   * but it should never be invisible; pass a callback to log or count it.
   */
  readonly onRecovery?: (info: RecoveryInfo) => void;
}

/** The signature of the kernel's entry point (see {@link open} for the
 * implementation). Naming the contract separately lets lenses depend on it. */
export type Open = (options?: OpenOptions) => Database;

// ---------------------------------------------------------------------------
// Implementation
//
// The store is a list of blocks, short arrays of entries, all of it in unsigned
// byte-lexicographic key order. That ordering is not an implementation detail
// to hide behind a Map — it IS the kernel's defining property, so the code
// compares raw bytes directly. Locating a key is a binary search for its block
// and one inside it; a range scan is "find the start, walk until the end". One
// array would be simpler still, but an insert moves everything behind it, and
// every open would do that again. Nothing more elaborate is justified yet:
// comprehension is the budget (DESIGN.md section 3), not throughput.
// ---------------------------------------------------------------------------

/** One stored key/value pair. Identical in shape to {@link Entry}; the distinct
 * name marks a value living in the committed store rather than one handed back
 * to a caller. The buffers are owned by the kernel: they were copied on the way
 * in and are copied again on the way out, so no caller ever aliases them. */
interface StoredEntry {
  readonly key: Key;
  readonly value: Value;
}

/**
 * Compare two keys by unsigned byte-lexicographic order: the first differing
 * byte decides, and if one key is a prefix of the other the shorter sorts
 * first. Returns <0, 0, or >0 like every comparator.
 *
 * Bytes are unsigned (0..255) because they come from a Uint8Array, so this is
 * the byte order a sorted file would use — not JavaScript's UTF-16 string
 * order, where "10" would sort before "2".
 */
function compareKeys(a: Key, b: Key): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    const delta = (a[i] as number) - (b[i] as number);
    if (delta !== 0) return delta;
  }
  return a.length - b.length;
}

/** The most entries a block holds. */
const BLOCK_SIZE = 128;

/**
 * The store: all entries in key order, cut into blocks. No block is empty, and none
 * that a transaction can see is ever changed: a write puts a changed copy in its place.
 * So a transaction works on a copy of the list of blocks, which is short, and an insert
 * moves the entries of one block instead of everything behind it.
 */
type Blocks = (readonly StoredEntry[])[];

/** How many of `items` come first, given that all for which `isBefore` holds do. */
function countBefore<T>(items: readonly T[], isBefore: (item: T) => boolean): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (isBefore(items[mid] as T)) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Where `key` is, or where inserting it would keep the order: the block, the index in
 * it, and whether it is there. */
function locate(blocks: Blocks, key: Key): { readonly found: boolean; readonly block: number; readonly index: number } {
  // The last block that begins at or before the key, or the first one.
  const begun = countBefore(blocks, (entries) => compareKeys((entries[0] as StoredEntry).key, key) <= 0);
  const block = Math.max(0, begun - 1);
  const entries = blocks[block] ?? [];
  const index = countBefore(entries, (entry) => compareKeys(entry.key, key) < 0);
  const entry = entries[index];
  return { found: entry !== undefined && compareKeys(entry.key, key) === 0, block, index };
}

/** The block to change: a copy of `entries`, or `entries` itself where the change goes `inPlace`. That is for
 * recovery alone: nobody has seen its blocks yet, and a copy for each record of the log would cost time and leave
 * its garbage with the process. */
function toChange(entries: readonly StoredEntry[] = [], inPlace: boolean): StoredEntry[] {
  return inPlace ? (entries as StoredEntry[]) : entries.slice();
}

/** Set `key` to `value`, keeping the order. Shared by live transaction writes and by
 * log replay during recovery, so "what a set means" has exactly one definition. */
function applySet(blocks: Blocks, key: Key, value: Value, inPlace = false): void {
  const { found, block, index } = locate(blocks, key);
  const entries = toChange(blocks[block], inPlace);
  entries.splice(index, found ? 1 : 0, { key, value });
  if (entries.length <= BLOCK_SIZE) blocks[block] = entries;
  else blocks.splice(block, 1, entries.slice(0, BLOCK_SIZE / 2), entries.slice(BLOCK_SIZE / 2));
}

/** Remove `key`. A no-op if it is absent. Shared like {@link applySet}. An array that
 * shrinks keeps its room, so one entry that recovery leaves of a block would take the
 * memory of 128. That is why a block is copied at 64 entries, at 32, and so on to 1. */
function applyDelete(blocks: Blocks, key: Key, inPlace = false): void {
  const { found, block, index } = locate(blocks, key);
  if (!found) return;
  const entries = toChange(blocks[block], inPlace);
  entries.splice(index, 1);
  if (entries.length > 0) blocks[block] = (entries.length & (entries.length - 1)) === 0 ? entries.slice() : entries;
  else blocks.splice(block, 1);
}

/**
 * One mutation recorded by a transaction: the redo record the write-ahead log
 * persists on commit and replays on recovery. Reads are not journaled — only
 * the changes that must outlive a crash.
 */
type Op =
  { readonly kind: "set"; readonly key: Key; readonly value: Value } | { readonly kind: "delete"; readonly key: Key };

/** Is `value` a thenable — the duck-typed shape `await` would latch onto?
 * Used to reject async transaction bodies (see {@link Database.transact}). */
function isThenable(value: unknown): boolean {
  return typeof (value as { then?: unknown } | null | undefined)?.then === "function";
}

/** A plain copy of what a caller hands over. Not `bytes.slice()`, which on a Buffer
 * is a view of the same memory, and not `new Uint8Array(bytes)` alone, which takes a
 * number for so many zeros and undefined for none. Only an array has findIndex(), so
 * those throw here, and so does a view that no longer fits its buffer. */
function ownCopy(bytes: Uint8Array): Uint8Array {
  bytes.findIndex(() => true);
  return new Uint8Array(bytes);
}

/**
 * A transaction backed by `working`, a mutable snapshot of the committed store.
 * Reads and writes hit the snapshot directly, which is what gives
 * read-your-writes; the caller commits or discards the snapshot as a whole.
 * Every mutation is also appended to `journal`, the redo record a durable
 * database writes to its log on commit (and ignores when purely in-memory). The
 * stack can run out half way, and a body may catch that and go on: then the write
 * must be in neither of the two. So its operation is made first, because that can
 * take Node more stack than the change, and only push() comes after the change.
 * `assertOpen` throws once the transaction has committed.
 *
 * Every buffer is copied at this boundary — caller buffers on the way in,
 * kernel buffers on the way out — so no caller mutation can ever reach the
 * committed store or desynchronize memory from disk. What is stored is always a
 * plain Uint8Array, so on the way out slice() is a copy.
 */
function makeTransaction(working: Blocks, journal: Op[], assertOpen: () => void): Transaction {
  return {
    get(key) {
      const { found, block, index } = locate(working, key);
      return found ? ((working[block] as readonly StoredEntry[])[index] as StoredEntry).value.slice() : undefined;
    },
    set(key, value) {
      assertOpen();
      // One copy each, shared by the store and the journal: both treat entries
      // as immutable, so sharing the copy is safe and halves the allocations.
      const op = { kind: "set", key: ownCopy(key), value: ownCopy(value) } as const;
      applySet(working, op.key, op.value);
      journal.push(op);
    },
    delete(key) {
      assertOpen();
      const op = { kind: "delete", key: ownCopy(key) } as const;
      applyDelete(working, op.key);
      journal.push(op);
    },
    *getRange(start, end) {
      // Snapshot REFERENCES to the matching entries when iteration starts (a
      // generator body runs at the first next()). Walking the live blocks by
      // index instead would let a delete-during-scan shift entries under the
      // cursor and silently skip them — the classic delete-while-scanning bug.
      // Entries are immutable once stored, so holding references is safe.
      // Cost, precisely: the reference walk is O(matching range) and runs
      // up-front at the first next(); only the BYTE COPIES are per-yield, so
      // an early-exited scan skips the copies (usually the dominant cost) but
      // not the walk.
      // locate() returns the first place whose key is >= start (the insertion
      // point), so the scan is naturally inclusive of start. It stops at the
      // first key that is not < end, making the range half-open [start, end).
      const snapshot: StoredEntry[] = [];
      let { block, index } = locate(working, start);
      for (; block < working.length; block++, index = 0) {
        const entries = working[block] as readonly StoredEntry[];
        const upTo = countBefore(entries, (entry) => compareKeys(entry.key, end) < 0);
        for (; index < upTo; index++) snapshot.push(entries[index] as StoredEntry);
        if (upTo < entries.length) break;
      }
      for (const entry of snapshot) {
        yield { key: entry.key.slice(), value: entry.value.slice() };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Durability: a write-ahead log
//
// Without a path the kernel is purely in-memory. With one, durability is a
// write-ahead log (a redo log): every committed transaction is appended to the
// file as a single record and fsync'd BEFORE the commit becomes visible, so a
// returned transact() is durable. Recovery replays the records in order to
// rebuild the store. This is the same mechanism real databases use, written
// plainly so the file still teaches how durability works.
//
// On-disk layout = an 8-byte file header followed by records:
//   header: [4-byte magic "LRDB"][u16 formatVersion][u16 reserved]
//   record: [u32 payloadLength][u32 crc32(payloadLength bytes)][u32 crc32(payload)][payload]
// The magic is what lets open() refuse a file that is NOT a LibreDB database
// instead of misparsing arbitrary bytes (and destroying them); the version is
// what lets the format evolve without ambushing older readers. The record
// header carries a checksum OF ITSELF (the length field): a torn append loses
// bytes at the end, where the file then stops or reads as zeros, so a header
// that fails its own checksum in front of anything else is taken for damage,
// not for a crash, and recovery can refuse it instead of trusting a corrupted
// length that would misclassify the damage as a torn tail. Files written by
// v0.1.x predate the file header and use 8-byte record headers with no header
// checksum; recovery still reads them (see recover()).
//
// The top bit of the version is taken: adapter/opfs.ts sets it in a file in which
// it has a compacted log to put in the old one's place.
//
// The payload is the transaction's mutations back to back. Each op is:
//   set:    [u8 1][u32 keyLength][key][u32 valueLength][value]
//   delete: [u8 0][u32 keyLength][key]
// Integers are big-endian. Because the log is append-only and fsync'd, a crash
// can only ever damage the LAST record, so recovery trusts every record up to
// the end of the file, truncates a torn tail away — and treats a bad record
// with intact records AFTER it as what it really is: corruption, which refuses
// the open rather than silently truncating committed data.
//
// The log grows with every commit, so compact() replaces it with one that sets
// each live key once. That one ends in an empty record: damage to the last
// record reads as a torn append and is dropped, so it must not hold data.
// ---------------------------------------------------------------------------

const OP_SET = 1;
const OP_DELETE = 0;
/** Bytes in a v1 record header: payload length, header checksum, payload
 * checksum — three u32s. */
const RECORD_HEADER = 12;
/** Bytes in a headerless v0.1.x record header: payload length and payload
 * checksum only (no header checksum — the legacy format cannot distinguish a
 * corrupted length field from a torn tail; v1 exists to fix that). */
const LEGACY_RECORD_HEADER = 8;
/** The file magic: "LRDB" in ASCII. A file that does not start with it (and
 * does not parse as a headerless v0.1.x log) is refused, untouched. */
export const MAGIC: Uint8Array = Uint8Array.of(0x4c, 0x52, 0x44, 0x42);
/** The on-disk format version this kernel writes and the newest it reads. */
const FORMAT_VERSION = 1;
/** Bytes in the file header: magic, u16 version, u16 reserved. */
const FILE_HEADER = 8;
/** How much of the log recovery reads at a time. Only a longer record is read in
 * one piece whatever its length, because it counts as a whole or not at all. */
const READ_SIZE = 2 ** 22;

/** Write `value` as a big-endian u32 at `offset`. */
function writeU32(out: Uint8Array, offset: number, value: number): void {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
}

/** Read a big-endian u32 from `offset`. The top byte is multiplied, not
 * shifted: `<< 24` would land on the sign bit and yield a negative int. */
function readU32(buffer: Uint8Array, offset: number): number {
  return (
    ((buffer[offset] as number) * 0x1000000 +
      ((buffer[offset + 1] as number) << 16) +
      ((buffer[offset + 2] as number) << 8) +
      (buffer[offset + 3] as number)) >>>
    0
  );
}

/**
 * CRC-32 (IEEE 802.3 polynomial), computed without a lookup table to keep the
 * mechanism in plain sight. It lets recovery tell a fully-written record from
 * one a crash left half-flushed.
 */
function crc32(data: Uint8Array): number {
  let crc = -1; // 0xffffffff as a signed 32-bit integer; with the number itself the loop takes half as long again
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] as number;
    for (let bit = 0; bit < 8; bit++) {
      // 0 minus it and not -(crc & 1): that is -0 for every even value, which no integer can hold, and the loop is
      // then four to six times slower, in Firefox always and in V8 once its middle compiler (Maglev) has it.
      crc = (crc >>> 1) ^ (0xedb88320 & (0 - (crc & 1)));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Encode the 8-byte file header a new database starts with. */
function encodeFileHeader(): Uint8Array {
  const header = new Uint8Array(FILE_HEADER);
  header.set(MAGIC, 0);
  header[4] = (FORMAT_VERSION >>> 8) & 0xff;
  header[5] = FORMAT_VERSION & 0xff;
  // Bytes 6-7 are reserved and stay zero.
  return header;
}

/** Encode one committed transaction's ops as a length-framed, checksummed
 * record ready to append to the log. `legacy` selects the framing: a database
 * that opened as a headerless v0.1.x file keeps appending v0.1.x records (a
 * format cannot change mid-file), while headered v1 files get the v1 record
 * header with its self-checksum. */
function encodeRecord(ops: readonly Op[], legacy: boolean): Uint8Array {
  let size = 0;
  for (const op of ops) {
    size += 1 + 4 + op.key.length;
    if (op.kind === "set") size += 4 + op.value.length;
  }

  const header = legacy ? LEGACY_RECORD_HEADER : RECORD_HEADER;
  if (FILE_HEADER + RECORD_HEADER + size >= 2 ** 31) {
    // The header can count up to 4 GiB, and recovery reads a record that long. But Node
    // and Bun write less than 2 GiB in one call, Bun needs minutes for the checksum of a
    // longer array, and a 32-bit browser has none. Both headers count, needed or not: a
    // first commit, a later one, a v0.1.x file and compact() have the same limit.
    throw new LibreDbError("INVALID_ARGUMENT", `a transaction of ${size} bytes is over the limit of 2 GiB; split it`);
  }

  const record = new Uint8Array(header + size);
  const payload = record.subarray(header);
  let off = 0;
  for (const op of ops) {
    payload[off++] = op.kind === "set" ? OP_SET : OP_DELETE;
    writeU32(payload, off, op.key.length);
    off += 4;
    payload.set(op.key, off);
    off += op.key.length;
    if (op.kind === "set") {
      writeU32(payload, off, op.value.length);
      off += 4;
      payload.set(op.value, off);
      off += op.value.length;
    }
  }

  writeU32(record, 0, size);
  if (legacy) {
    writeU32(record, 4, crc32(payload));
  } else {
    // The header checksum covers the length field, so recovery can tell a
    // trustworthy length (torn tail: truncate) from a damaged one (corruption:
    // refuse) — see replayLog.
    writeU32(record, 4, crc32(record.subarray(0, 4)));
    writeU32(record, 8, crc32(payload));
  }
  return record;
}

/**
 * Replay one record's payload onto `blocks`, in order, reconstructing the
 * committed state the transaction produced. Every length is validated against
 * the payload's actual size first: a payload that passed its CRC but promises
 * bytes it does not hold was never produced by this kernel, so it is corruption
 * — not something to silently misread as ops.
 */
function replayPayload(blocks: Blocks, payload: Uint8Array): void {
  const corrupt = (): never => {
    throw new LibreDbError("CORRUPT_WAL", "corrupt WAL record: malformed payload");
  };
  let off = 0;
  while (off < payload.length) {
    const tag = payload[off++] as number;
    if (tag !== OP_SET && tag !== OP_DELETE) corrupt();
    if (off + 4 > payload.length) corrupt();
    const keyLength = readU32(payload, off);
    off += 4;
    if (off + keyLength > payload.length) corrupt();
    const key = payload.slice(off, off + keyLength);
    off += keyLength;
    if (tag === OP_SET) {
      if (off + 4 > payload.length) corrupt();
      const valueLength = readU32(payload, off);
      off += 4;
      if (off + valueLength > payload.length) corrupt();
      const value = payload.slice(off, off + valueLength);
      off += valueLength;
      applySet(blocks, key, value, true); // in place: nobody has seen these blocks yet
    } else {
      applyDelete(blocks, key, true);
    }
  }
}

/** The log as recovery reads it, a piece at a time. */
interface LogReader {
  /** The bytes the file held when recovery began. */
  readonly size: number;
  /** The `length` bytes at `offset`, which must lie within `size`. They are good
   * until the next call: whatever outlives it has to be copied. */
  bytes(offset: number, length: number): Uint8Array;
  /** Whether there is nothing but zeros from `offset` to the end. */
  onlyZerosFrom(offset: number): boolean;
}

/** Read the log behind `file` through a window of `readSize` bytes that moves along
 * with the replay, so that opening takes memory for the live data, not for the log. */
function readLog(file: WalFile, readSize: number): LogReader {
  const size = file.size();
  let start = 0;
  let window: Uint8Array = new Uint8Array();
  const bytes = (offset: number, length: number): Uint8Array => {
    if (offset < start || offset + length > start + window.length) {
      const wanted = Math.min(Math.max(length, readSize), size - offset);
      // A plain view of what came back, because a replay keeps what it slices out of
      // it: a Buffer's slice() shares the memory where a Uint8Array's copies it.
      const read = file.read(offset, wanted);
      window = new Uint8Array(read.buffer, read.byteOffset, read.length);
      start = offset;
      if (window.length !== wanted) {
        // The file held these bytes a moment ago. Treating the cut as a torn tail
        // would truncate committed data over a transient IO fault, so it is an
        // error, never a recovery. So is a read of too many, which would pass for
        // the log that follows.
        throw new LibreDbError(
          "INCOMPLETE_READ",
          `WAL read returned ${window.length} of ${wanted} bytes at offset ${offset}`,
        );
      }
    }
    return window.subarray(offset - start, offset - start + length);
  };
  const onlyZerosFrom = (offset: number): boolean => {
    for (let at = offset; at < size; at += readSize) {
      if (bytes(at, Math.min(readSize, size - at)).some((byte) => byte !== 0)) return false;
    }
    return true;
  };
  return { size, bytes, onlyZerosFrom };
}

/** What {@link recover} learned about the log. */
interface Recovery {
  blocks: Blocks;
  /** True for an empty file: the first append must write the file header. */
  needsHeader: boolean;
  /** True for a headerless v0.1.x file: every future append must keep the
   * v0.1.x record framing — a file's format cannot change mid-file. */
  legacy: boolean;
  /** Torn-tail bytes discarded, reported via {@link OpenOptions.onRecovery}. */
  truncatedBytes: number;
}

/**
 * Replay every record of `log` from `base` onto a fresh store. `legacy`
 * selects the record framing: v1 (12-byte header with a header checksum) or
 * headerless v0.1.x (8-byte header without one).
 *
 * Failure classification is the heart of recovery:
 *
 *   - A record whose promised end lies BEYOND the file, or a trailing fragment
 *     shorter than a record header, is a TORN TAIL: the append a crash
 *     interrupted. Only the tail can tear (the log is append-only and every
 *     earlier record was fsync'd), so it is truncated away.
 *   - A v1 header that fails its OWN checksum with nothing but zeros after it
 *     is a TORN TAIL too. The disk may hold the file's new size before it holds
 *     the bytes, and what is missing when the power goes reads as zeros.
 *   - With anything else after it that header is taken for damage: a tear does
 *     not rewrite bytes it already wrote. Trusting the corrupted length would
 *     misclassify the damage as a torn tail and silently truncate every
 *     committed record after it, so recovery THROWS. (The legacy format has no
 *     header checksum; a damaged legacy length field still reads as a torn tail,
 *     a documented v0.1.x limitation the v1 format exists to close.)
 *   - A record whose payload fails its checksum but ends exactly at the file's
 *     end is a DAMAGED TAIL — a half-flushed final block — and truncates.
 *   - A payload-checksum failure with more data AFTER it cannot be a crash
 *     artifact: bytes after it mean a later append succeeded, which means this
 *     record was once durable and has since been damaged (bit rot, a partial
 *     copy, a second writer). That is corruption; recovery THROWS and leaves
 *     the file untouched rather than destroy the committed records behind the
 *     damage.
 */
function replayLog(log: LogReader, base: number, legacy: boolean): { blocks: Blocks; tail: number } {
  const headerLength = legacy ? LEGACY_RECORD_HEADER : RECORD_HEADER;
  const blocks: Blocks = [];
  let offset = base;
  while (offset + headerLength <= log.size) {
    const header = log.bytes(offset, headerLength);
    const size = readU32(header, 0);
    const checksum = readU32(header, legacy ? 4 : 8);
    const start = offset + headerLength;
    if (!legacy && crc32(header.subarray(0, 4)) !== readU32(header, 4)) {
      if (!log.onlyZerosFrom(start)) {
        throw new LibreDbError("CORRUPT_WAL", `corrupt WAL record header at offset ${offset}; refusing to open`);
      }
      break; // torn tail: the size got there, the bytes did not
    }
    const end = start + size;
    if (end > log.size) break; // torn tail: fewer bytes than the header promised
    const payload = log.bytes(start, size);
    if (crc32(payload) !== checksum) {
      if (end < log.size) {
        throw new LibreDbError(
          "CORRUPT_WAL",
          `corrupt WAL record at offset ${offset} with intact data after it; refusing to open`,
        );
      }
      break; // damaged tail: the final record half-flushed
    }
    replayPayload(blocks, payload);
    offset = end;
  }
  return { blocks, tail: offset };
}

/**
 * Rebuild the committed store from the log behind `file`.
 *
 * The file is recognized before it is touched:
 *
 *   - An empty file is a new database; the header is written with the first
 *     commit (never at open, so a read-only open writes nothing).
 *   - A file starting with the magic is ours: records replay after the header.
 *   - A file that instead replays as headerless v0.1.x records (at least one
 *     valid record) is a legacy database and keeps working.
 *   - Anything else is NOT a LibreDB database: open() throws and the file is
 *     left byte-for-byte untouched. This is what makes a typo'd path an error
 *     instead of a destroyed file.
 *
 * Exported, like the read size, for the tests: neither entry point passes it on.
 */
export function recover(file: WalFile, readSize: number = READ_SIZE): Recovery {
  const log = readLog(file, readSize);
  if (log.size === 0) return { blocks: [], needsHeader: true, legacy: false, truncatedBytes: 0 };

  // A file shorter than the 8-byte header cannot be identified: it might be
  // the prefix a torn first-ever append left ("LR..."), or it might be a tiny
  // foreign file that happens to share those bytes. When identity is
  // ambiguous, destroying is never the answer — refuse, untouched. (The cost
  // is that a crash inside the first 8 bytes of a database's first-ever
  // commit, or one that left zeros in their place (see isLegacyLog), needs the
  // user to delete the file by hand; nothing in it was ever acknowledged.)
  if (log.size < FILE_HEADER) {
    throw new LibreDbError("NOT_A_DATABASE", "file is too short to be a libredb database; refusing to touch it");
  }
  // The 4-byte magic selects the v1 path. The version bytes then gate it
  // further: a foreign file that begins with "LRDB" but carries junk where
  // the version belongs is refused as UNSUPPORTED_VERSION — also untouched.
  // (A foreign file matching the ENTIRE 8-byte header is byte-for-byte
  // indistinguishable from a real empty database; no recognizer can separate
  // identical bytes.)
  const header = log.bytes(0, FILE_HEADER);
  const hasMagic = MAGIC.every((byte, i) => byte === header[i]);
  if (hasMagic) {
    const fileVersion = ((header[4] as number) << 8) | (header[5] as number);
    if (fileVersion !== FORMAT_VERSION) {
      throw new LibreDbError(
        "UNSUPPORTED_VERSION",
        `database format version ${fileVersion} is newer than this library supports (${FORMAT_VERSION})`,
      );
    }
    return { ...finishReplay(file, log, FILE_HEADER, false), needsHeader: false, legacy: false };
  }

  // No magic: either a headerless v0.1.x database or a foreign file. Probe the
  // FIRST record without side effects — if it does not replay cleanly, this is
  // not a database we recognize, and the file must be left exactly as found.
  // (Only the first record decides: once it proves the file is ours, a bad
  // LATER record is judged by the normal torn-tail/corruption rules.)
  if (!isLegacyLog(log)) {
    throw new LibreDbError("NOT_A_DATABASE", "file is not a libredb database; refusing to touch it");
  }
  return { ...finishReplay(file, log, 0, true), needsHeader: false, legacy: true };
}

/** Does `log` begin with one complete, checksummed, well-formed, NON-EMPTY
 * v0.1.x record? That is the recognition test for a headerless legacy
 * database: real bytes from this kernel always start with one (every commit
 * journals at least one op — an empty transaction is never appended), foreign
 * bytes essentially never do. The non-empty requirement is load-bearing: an
 * all-zeros file would otherwise parse as an "empty record" (size 0 and
 * crc32("") is 0), and a zero-filled foreign file — a preallocated image, a
 * zeroed-out disk region — would be adopted and written into. */
function isLegacyLog(log: LogReader): boolean {
  const header = log.bytes(0, LEGACY_RECORD_HEADER);
  const size = readU32(header, 0);
  const checksum = readU32(header, 4);
  if (size === 0) return false; // v0.1.x never wrote an empty record
  if (LEGACY_RECORD_HEADER + size > log.size) return false;
  const payload = log.bytes(LEGACY_RECORD_HEADER, size);
  if (crc32(payload) !== checksum) return false;
  try {
    replayPayload([], payload); // throwaway replay: structural validation only
  } catch {
    return false;
  }
  return true;
}

/** Run the replay and apply its torn-tail truncation (fsync'd, so the clean
 * boundary itself survives a crash) — shared by the headered and legacy paths. */
function finishReplay(
  file: WalFile,
  log: LogReader,
  base: number,
  legacy: boolean,
): { blocks: Blocks; truncatedBytes: number } {
  const { blocks, tail } = replayLog(log, base, legacy);
  const truncatedBytes = log.size - tail;
  if (truncatedBytes > 0) {
    // A tail that a crash tore holds still. One that does not is being written, by
    // something that heeds no lock (a backup being copied back), and is not ours to cut.
    const size = file.size();
    if (size !== log.size) {
      throw new LibreDbError("INCOMPLETE_READ", `the file went from ${log.size} to ${size} bytes while it was read`);
    }
    file.truncate(tail);
    file.fsync();
  }
  return { blocks, truncatedBytes };
}

/** A durable backing store: append committed records, then release the file. */
interface Log {
  /** One transaction's ops as the bytes to append. Fails without having touched
   * the file. */
  encode(ops: readonly Op[]): Uint8Array;
  /** Append what {@link encode} made and fsync before returning, so a successful
   * call means the commit is on disk. */
  append(record: Uint8Array): void;
  /** Write a second log that sets just `entries`, whole and on disk. This one is
   * untouched, so failing here costs nothing. */
  rewrite(entries: readonly StoredEntry[]): RewriteFile;
  /** Put `fresh` in this log's place and go on with it. Failing here leaves
   * unknown which of the two the path names. */
  replaceWith(fresh: RewriteFile): void;
  /** Close the underlying file. */
  close(): void;
}

/** Open the log file at `path` on `fs`, recover the store from it, and return
 * the recovered blocks together with a {@link Log} that appends future commits
 * to the same file. */
function openLog(
  path: string,
  fs: FileSystem,
  onRecovery: ((info: RecoveryInfo) => void) | undefined,
): { blocks: Blocks; log: Log } {
  let file = fs.open(path);
  let recovery: Recovery;
  try {
    recovery = recover(file);
    // Inside the same guard as recover(): the callback is user code, and a
    // throw from it must not leak the file handle either.
    if (recovery.truncatedBytes > 0) onRecovery?.({ truncatedBytes: recovery.truncatedBytes });
  } catch (error) {
    // A refused open (foreign file, corruption, unsupported version, short
    // read, a throwing onRecovery) must not leak the file handle.
    cleanUp(() => file.close());
    throw error;
  }
  let { needsHeader, legacy } = recovery;
  return {
    blocks: recovery.blocks,
    log: {
      encode(ops) {
        const record = encodeRecord(ops, legacy);
        if (!needsHeader) return record;
        // First commit of a new database: header and record go down in ONE
        // append, so a crash can only ever leave a recognizable prefix
        // (handled by recover()) — never a headerless fragment.
        const first = new Uint8Array(FILE_HEADER + record.length);
        first.set(encodeFileHeader(), 0);
        first.set(record, FILE_HEADER);
        return first;
      },
      append(record) {
        const end = file.size();
        try {
          file.append(record);
          file.fsync(); // the durability point: bytes are on disk before we return
        } catch (error) {
          // The caller will hear that this commit failed, so the next open must
          // not find it. Nor may it build on it: a record whose fsync failed can
          // read back whole and never reach the disk, a hole in front of every
          // later commit once the power goes.
          cleanUp(() => {
            file.truncate(end);
            file.fsync();
          });
          throw error;
        }
        needsHeader = false;
      },
      rewrite(entries) {
        const fresh = file.rewrite?.();
        if (fresh === undefined) {
          throw new LibreDbError("INVALID_ARGUMENT", "compact() requires a filesystem that can replace a file");
        }
        try {
          fresh.append(encodeFileHeader());
          for (const { key, value } of entries) fresh.append(encodeRecord([{ kind: "set", key, value }], false));
          fresh.append(encodeRecord([], false)); // so that no data is in the last record
          fresh.fsync();
          return fresh;
        } catch (error) {
          cleanUp(() => fresh.close()); // not committed, so this discards it
          throw error;
        }
      },
      replaceWith(fresh) {
        const old = file;
        file = fresh;
        needsHeader = false;
        legacy = false;
        old.close(); // first, because some platforms cannot replace an open file
        fresh.commit();
      },
      close() {
        file.close();
      },
    },
  };
}

/** Take `step` because of an error already on its way to the caller, which a
 * step that fails as well must not hide. */
function cleanUp(step: () => void): void {
  try {
    step();
  } catch {
    // The first error is the one to surface.
  }
}

/**
 * Open a kernel instance. See {@link Open} and {@link OpenOptions}.
 *
 * With a `path` the store is recovered from its write-ahead log and future
 * commits are appended to it durably. Without one the store is purely
 * in-memory.
 */
export const open: Open = (options) => {
  // The committed store. Each transaction works on a copy and replaces this
  // reference on success, so a commit is one atomic assignment and an abort is
  // simply never reaching that assignment. With a path, the initial contents
  // are recovered from the log and `log` persists every later commit.
  let committed: Blocks;
  let log: Log | null;
  let releaseLock: (() => void) | null = null;
  // From JavaScript, open("app.libredb") would be a database in memory, gone with the process.
  if (typeof options === "string") {
    throw new LibreDbError("INVALID_ARGUMENT", "open() takes an object: { path }");
  }
  if (options?.path !== undefined) {
    // A path must actually name a file: reject the degenerate empty string here
    // with a clear error, rather than letting it reach the filesystem and
    // surface a raw, adapter-specific failure (e.g. node's ENOENT for "").
    if (options.path === "") {
      throw new LibreDbError("INVALID_ARGUMENT", "open({ path }) requires a non-empty path");
    }
    // The kernel is runtime-agnostic: it carries no default filesystem, so a
    // path-backed open MUST be given one. The default node:fs adapter lives at
    // the package edge (index.ts wires it in); the browser entry has none. A
    // pathless, in-memory open never reaches here and needs no filesystem.
    if (options.fs === undefined) {
      throw new LibreDbError("INVALID_ARGUMENT", "open({ path }) requires a filesystem; none was provided");
    }
    // Exclusive access first: a second writer on the same file would recover an
    // independent store and interleave appends — silent divergence. Filesystems
    // that implement the lock make that a loud LOCKED error instead.
    if (options.fs.lock !== undefined) releaseLock = options.fs.lock(options.path);
    try {
      const opened = openLog(options.path, options.fs, options.onRecovery);
      committed = opened.blocks;
      log = opened.log;
    } catch (error) {
      releaseLock?.(); // recovery refused the file; do not hold its lock
      throw error;
    }
  } else {
    committed = [];
    log = null;
  }

  let closed = false;
  // Set by the first commit that fails to reach the disk, to what the disk (or its
  // adapter) threw: from then on the database is latched. The commit is taken back
  // off the log, but on a disk that has just failed that can fail as well and
  // leave a torn record at the tail; appending MORE records after it would let
  // the next recovery truncate them away even though their transact() returned
  // success. Refusing all further writes until reopen (which cuts that one off)
  // is what keeps an acknowledged commit durable. Compaction latches for the
  // same reason when the new log fails to take the old one's place: the next
  // commit could go to the one the path does not name. Reads need no disk, and
  // `committed` holds what was acknowledged and nothing else, so they go on.
  let failed: { cause: unknown } | undefined;
  // Guards against re-entrancy. The API is synchronous and single-threaded, so
  // a transaction body runs to completion before the next one begins — making
  // the schedule serial (hence serializable) by construction. The only way to
  // overlap two transactions is to call transact() from inside another, which
  // we forbid: the inner snapshot would miss the outer's pending writes and the
  // outer's later commit would clobber the inner's, a silent lost update. With
  // this guard the serializable guarantee is a fact, not an assumption.
  let inTransaction = false;

  /** Refuse to start on a database that is closed or in a transaction. */
  const assertReady = (): void => {
    if (closed) throw new LibreDbError("CLOSED", "database is closed");
    if (inTransaction) {
      throw new LibreDbError("NESTED_TRANSACTION", "nested transactions are not supported");
    }
  };

  /** Take the step that makes `what` durable, and latch if it fails. The error
   * is typed like every other kernel failure, so callers branch on the stable
   * FAILED code; the adapter's own rides along as `cause` (and in the message,
   * for logs that only capture text). */
  const persist = (what: string, step: () => void): void => {
    try {
      step();
    } catch (error) {
      // Before anything that can fail as well: an adapter can throw what has no text,
      // and the message below then throws in place of its error.
      failed = { cause: error };
      throw new LibreDbError(
        "FAILED",
        `${what} failed to reach the disk (${error as Error}); reads go on, close and reopen to write`,
        failed,
      );
    }
  };

  /** Refuse to write on a latched database. The error is a new one, whose stack names
   * the write that was refused, with the `cause` of the write that failed. */
  const assertNotFailed = (): void => {
    if (failed) {
      throw new LibreDbError(
        "FAILED",
        "a previous write failed to reach the disk; reads go on, close and reopen to write",
        failed,
      );
    }
  };

  return {
    transact(run) {
      assertReady();
      inTransaction = true;
      try {
        const working = committed.slice();
        const journal: Op[] = [];
        let over = false;
        const result = run(
          makeTransaction(working, journal, () => {
            if (over) {
              throw new LibreDbError(
                "ASYNC_TRANSACTION",
                "transact() body must be synchronous; an async callback cannot commit correctly",
              );
            }
          }),
        );
        // An async body returns a pending Promise: any write after its first
        // await would miss the commit below. Refuse before committing.
        if (isThenable(result)) {
          throw new LibreDbError(
            "ASYNC_TRANSACTION",
            "transact() body must be synchronous; an async callback cannot commit correctly",
          );
        }
        // Reached only if run() did not throw. Make the commit DURABLE before
        // exposing it in memory. If the append or fsync fails, the log is cut
        // back to where it was, memory keeps the prior state, and the database
        // latches (see `failed`). Failing to make the record (it is too long, or
        // there is no memory for it) only aborts: the disk had no part in it.
        // On a latched database a write is refused here and not in tx.set(), where
        // the body could catch the error and return as if it had written.
        if (log !== null && journal.length > 0) {
          assertNotFailed();
          const record = log.encode(journal);
          persist("commit", () => log.append(record));
        }
        // From here on the copy is the store, so a late write to it is refused. Not
        // earlier: a transaction that did not commit has given its error, and its
        // copy is thrown away. A second error, in a callback that went on, would be
        // a rejection nobody can catch.
        over = true;
        committed = working;
        return result;
      } finally {
        // Always clear the guard, even on abort, so a thrown body does not wedge
        // the database against all future transactions.
        inTransaction = false;
      }
    },
    compact() {
      assertReady();
      assertNotFailed();
      if (log === null) return; // in memory: there is no log to shrink
      const fresh = log.rewrite(committed.flat());
      persist("compaction", () => log.replaceWith(fresh));
    },
    close() {
      if (closed) return; // idempotent: never double-close the underlying file
      if (inTransaction) {
        // Closing mid-transaction would rip the file out from under the commit
        // path and surface a raw adapter error; name the misuse instead.
        throw new LibreDbError("CLOSE_IN_TRANSACTION", "cannot close the database inside a transaction");
      }
      closed = true;
      try {
        if (log !== null) log.close();
      } finally {
        // The lock must not outlive the instance even if the underlying file
        // close throws — a leaked lock would wedge every future open.
        releaseLock?.();
        committed = [];
      }
    },
  };
};
