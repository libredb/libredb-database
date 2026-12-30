/**
 * core.hardening.test.ts — the kernel's failure-mode contract.
 *
 * The crash model (append-only + CRC + fsync-before-visible) is pinned by
 * core.recovery.test.ts and the DST suite. THIS suite pins everything that sits
 * outside that model — the pre-announcement audit findings:
 *
 *   - a foreign file is refused, never truncated (the WAL magic header)
 *   - mid-log corruption refuses to open instead of silently truncating
 *   - an async transact() body is rejected before it can half-commit
 *   - a write to a transaction that has committed is refused
 *   - a failed append/fsync latches the database (fsyncgate): reads go on, writes do not
 *   - keys and values are copied at the API boundary (no aliasing)
 *   - getRange snapshots, so delete-while-scanning visits every entry
 *   - close() during a transaction is a named error, not a raw EBADF
 *   - double-open of one file is a loud LOCKED error
 *
 * Every error carries a stable LibreDbError code — asserted here so the codes
 * are contract, not decoration.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, spyOn, test } from "bun:test";

import { LibreDbError, open, type FileSystem, type Transaction, type WalFile } from "./core.ts";
import { doc, open as openNode, readonlyFileSystem, table } from "./index.ts";

const bytes = (...b: number[]): Uint8Array => new Uint8Array(b);

const dirs: string[] = [];
const tempPath = (name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "libredb-hard-"));
  dirs.push(dir);
  return join(dir, name);
};

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

/** Grab the LibreDbError a thunk throws, asserting it threw at all. */
const errorFrom = (thunk: () => unknown): LibreDbError => {
  try {
    thunk();
  } catch (error) {
    expect(error).toBeInstanceOf(LibreDbError);
    return error as LibreDbError;
  }
  throw new Error("expected the thunk to throw");
};

/** `act` is refused because the write that threw `first` failed: with the same cause, an error of its own, and a text
 * that does not say that this one was tried. */
const expectRefused = (act: () => unknown, first: LibreDbError): void => {
  const error = errorFrom(act);
  expect(error).not.toBe(first);
  expect(error.code).toBe("FAILED");
  expect(error.cause).toBe(first.cause);
  expect(error.message).toBe(
    "libredb: a previous write failed to reach the disk; reads go on, close and reopen to write",
  );
};

// --- a fault-injectable in-memory filesystem for the kernel-level tests ---

interface FaultFile {
  data: number[];
  /** How many calls reached the file, whatever became of them. */
  calls: number;
  /** When set, the next append persists only this many bytes, then throws. */
  failAppendAfter: number | undefined;
  /** What it throws then, if not an Error. */
  thrown?: unknown;
  /** When true, the next fsync throws (the bytes stay in `data`). */
  failNextFsync: boolean | undefined;
  /** When true, every truncate throws. */
  failTruncate: boolean | undefined;
  /** When set, the next read returns this many bytes fewer than asked. */
  shortReadBy: number | undefined;
}

function faultFs(): { fs: FileSystem; file: FaultFile } {
  const file: FaultFile = {
    data: [],
    calls: 0,
    failAppendAfter: undefined,
    failNextFsync: undefined,
    failTruncate: undefined,
    shortReadBy: undefined,
  };
  const fs: FileSystem = {
    open(): WalFile {
      return {
        size() {
          file.calls++;
          return file.data.length;
        },
        read(offset, length) {
          file.calls++;
          let end = Math.min(offset + length, file.data.length);
          if (file.shortReadBy !== undefined) {
            end -= file.shortReadBy;
            file.shortReadBy = undefined;
          }
          return Uint8Array.from(file.data.slice(offset, end));
        },
        append(b) {
          file.calls++;
          if (file.failAppendAfter !== undefined) {
            const kept = file.failAppendAfter;
            file.failAppendAfter = undefined;
            for (const byte of b.subarray(0, kept)) file.data.push(byte);
            if ("thrown" in file) throw file.thrown;
            throw new Error("injected: ENOSPC");
          }
          for (const byte of b) file.data.push(byte);
        },
        fsync() {
          file.calls++;
          if (file.failNextFsync === true) {
            file.failNextFsync = undefined;
            throw new Error("injected: EIO on fsync");
          }
        },
        truncate(length) {
          file.calls++;
          if (file.failTruncate === true) throw new Error("injected: EIO on truncate");
          file.data.length = length;
        },
        close() {
          file.calls++;
        },
        rewrite() {
          file.calls++;
          throw new Error("no test here has a rewrite");
        },
      };
    },
  };
  return { fs, file };
}

/** CRC-32 (IEEE), duplicated here so the tests can hand-craft on-disk records
 * without borrowing the kernel's implementation (which they judge). */
function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] as number;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

/** Encode one legacy (headerless, v0.1.x) record that sets `key` to `value`. */
function legacyRecord(key: number[], value: number[]): number[] {
  const payload = [1, ...u32(key.length), ...key, ...u32(value.length), ...value];
  return [...u32(payload.length), ...u32(crc32(Uint8Array.from(payload))), ...payload];
}

// --- LibreDbError: the typed error contract ---

test("kernel errors are LibreDbError instances with a stable code and libredb: prefix", () => {
  const db = open();
  db.close();
  const error = errorFrom(() => db.transact(() => 0));
  expect(error.name).toBe("LibreDbError");
  expect(error.code).toBe("CLOSED");
  expect(error.message).toMatch(/^libredb: /);
});

test("a nested transact carries the NESTED_TRANSACTION code", () => {
  const db = open();
  expect(errorFrom(() => db.transact(() => db.transact(() => 0))).code).toBe("NESTED_TRANSACTION");
  db.close();
});

test("an empty path and a missing filesystem carry INVALID_ARGUMENT", () => {
  expect(errorFrom(() => open({ path: "" })).code).toBe("INVALID_ARGUMENT");
  expect(errorFrom(() => open({ path: "x" })).code).toBe("INVALID_ARGUMENT");
});

// --- issue #16: async transact() bodies are rejected before commit ---

test("an async transact() callback throws ASYNC_TRANSACTION and commits nothing", () => {
  const path = tempPath("async");
  const db = openNode({ path });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));

  // The public signature rejects an async callback at COMPILE time (the
  // PromiseLike -> never intersection), so reaching the runtime guard —
  // what an untyped JS caller would hit — requires casting past the types.
  const asyncBody = async (tx: Parameters<Parameters<typeof db.transact>[0]>[0]): Promise<void> => {
    tx.set(bytes(2), bytes(20));
    await Promise.resolve();
    tx.set(bytes(3), bytes(30));
  };
  const error = errorFrom(() => db.transact(asyncBody as unknown as () => void));
  expect(error.code).toBe("ASYNC_TRANSACTION");

  // Nothing from the async body was committed — not even the pre-await write —
  // in memory or on disk.
  expect(db.transact((tx) => tx.get(bytes(2)))).toBeUndefined();
  db.close();
  const reopened = openNode({ path });
  expect(reopened.transact((tx) => tx.get(bytes(2)))).toBeUndefined();
  expect(reopened.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  reopened.close();
});

test("a thenable (non-Promise) return value is rejected the same way", () => {
  const db = open();
  const thenable = { then: () => {} };
  expect(errorFrom(() => db.transact(() => thenable)).code).toBe("ASYNC_TRANSACTION");
  expect(errorFrom(() => db.transact(() => Object.assign(() => {}, thenable))).code).toBe("ASYNC_TRANSACTION");
  db.close();
});

test("returning a plain object or function from transact() still works", () => {
  const db = open();
  expect(db.transact(() => ({ answer: 42 }))).toEqual({ answer: 42 });
  const fn = (): number => 7;
  expect(db.transact(() => fn)).toBe(fn);
  expect(db.transact(() => null)).toBeNull();
  expect(db.transact(() => ({ then: 1 }))).toEqual({ then: 1 });
  db.close();
});

// --- the same mistake a step later: a write to a transaction that is over ---

test("a write after the commit is refused, and memory and file agree", async () => {
  const path = tempPath("late-set");
  const db = openNode({ path });
  const late: Promise<void>[] = [];
  // The body returns undefined, so nothing about it looks async. Its callbacks go on once it has committed.
  db.transact((tx) => {
    for (const b of [1, 2, 3]) {
      late.push(
        (async () => {
          await Promise.resolve();
          tx.set(bytes(b), bytes(b * 10));
        })(),
      );
    }
  });
  const outcomes = await Promise.allSettled(late);
  expect(outcomes.map((o) => (o.status === "rejected" ? (o.reason as LibreDbError).code : o.status))).toEqual([
    "ASYNC_TRANSACTION",
    "ASYNC_TRANSACTION",
    "ASYNC_TRANSACTION",
  ]);
  expect(db.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual([]);
  db.close();
  const reopened = openNode({ path });
  expect(reopened.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual([]);
  reopened.close();
});

test("a delete after the commit is refused, and the key is still there, in memory and on disk", async () => {
  const path = tempPath("late-delete");
  const db = openNode({ path });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  const late: Promise<void>[] = [];
  db.transact((tx) => {
    late.push(
      (async () => {
        await Promise.resolve();
        tx.delete(bytes(1));
      })(),
    );
  });
  const [outcome] = await Promise.allSettled(late);
  expect(outcome).toMatchObject({ status: "rejected", reason: { code: "ASYNC_TRANSACTION" } });
  expect(db.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  db.close();
  const reopened = openNode({ path });
  expect(reopened.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  reopened.close();
});

test("a tx kept from one transaction is refused inside the next, which commits exactly its own writes", () => {
  const path = tempPath("late-in-next");
  const db = openNode({ path });
  const kept = db.transact((tx) => {
    tx.set(bytes(1), bytes(10));
    return tx;
  });
  db.transact((tx) => {
    tx.set(bytes(2), bytes(20));
    expect(errorFrom(() => kept.set(bytes(3), bytes(30))).code).toBe("ASYNC_TRANSACTION");
    expect(errorFrom(() => kept.delete(bytes(1))).code).toBe("ASYNC_TRANSACTION");
    tx.set(bytes(4), bytes(40));
  });
  const stored = [1, 2, 4].map((b) => ({ key: bytes(b), value: bytes(b * 10) }));
  expect(db.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual(stored);
  db.close();
  const reopened = openNode({ path });
  expect(reopened.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual(stored);
  reopened.close();
});

test("a late write to a transaction that never committed throws nothing and changes nothing", () => {
  // Its caller has had the error. A second one, in callbacks that went on, would be a rejection nobody can catch.
  const { fs, file } = faultFs();
  const db = open({ path: "wal", fs });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  const stored = [{ key: bytes(1), value: bytes(10) }];
  const kept: Transaction[] = [];
  const writeLate = (): void => {
    const tx = kept.pop() as Transaction;
    tx.set(bytes(2), bytes(20));
    tx.delete(bytes(1));
  };

  // The body threw.
  expect(() =>
    db.transact((tx) => {
      kept.push(tx);
      throw new Error("the body gave up");
    }),
  ).toThrow("the body gave up");
  writeLate();
  expect(db.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual(stored);

  // The body was async.
  const asyncBody = async (tx: Transaction): Promise<void> => {
    kept.push(tx);
    await Promise.resolve();
  };
  expect(errorFrom(() => db.transact(asyncBody as unknown as () => void)).code).toBe("ASYNC_TRANSACTION");
  writeLate();
  expect(db.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual(stored);

  // The disk refused the commit. The database is latched now, so only the next open can tell what it holds.
  const before = [...file.data];
  file.failAppendAfter = 0;
  const failed = errorFrom(() =>
    db.transact((tx) => {
      kept.push(tx);
      tx.set(bytes(3), bytes(30));
    }),
  );
  expect(failed.code).toBe("FAILED");
  writeLate();
  expect(file.data).toEqual(before);
  db.close();
  const reopened = open({ path: "wal", fs });
  expect(reopened.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual(stored);
  reopened.close();
});

test("a transaction that is over still reads: getRange() can be returned and walked afterwards", () => {
  const db = open();
  const range = db.transact((tx) => {
    tx.set(bytes(1), bytes(10));
    tx.set(bytes(2), bytes(20));
    return tx.getRange(bytes(0), bytes(255));
  });
  // It answers from the snapshot of its own transaction, whatever has been committed since.
  db.transact((tx) => tx.delete(bytes(1)));
  expect([...range]).toEqual([
    { key: bytes(1), value: bytes(10) },
    { key: bytes(2), value: bytes(20) },
  ]);
  const kept = db.transact((tx) => tx);
  expect(kept.get(bytes(2))).toEqual(bytes(20));
  // A write to it is refused, though there is no file that could miss it.
  expect(errorFrom(() => kept.set(bytes(3), bytes(30))).code).toBe("ASYNC_TRANSACTION");
  db.close();
});

test("a write that fails half way is in neither memory nor the file, when the body goes on without it", () => {
  // The stack can run out inside set() or delete(), and a body may catch that and commit the rest.
  const { fs } = faultFs();
  const db = open({ path: "wal", fs });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  db.transact((tx) => {
    const splice = spyOn(Array.prototype, "splice").mockImplementation(() => {
      throw new RangeError("Maximum call stack size exceeded");
    });
    try {
      expect(() => tx.set(bytes(2), bytes(20))).toThrow(RangeError);
      expect(() => tx.delete(bytes(1))).toThrow(RangeError);
    } finally {
      splice.mockRestore();
    }
    tx.set(bytes(3), bytes(30));
  });
  const stored = [1, 3].map((b) => ({ key: bytes(b), value: bytes(b * 10) }));
  expect(db.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual(stored);
  db.close();
  const reopened = open({ path: "wal", fs });
  expect(reopened.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual(stored);
  reopened.close();
});

// --- issue #31: close() during a transaction is a named error ---

test("close() inside a transaction throws CLOSE_IN_TRANSACTION and the db stays usable", () => {
  const db = open();
  expect(
    errorFrom(() =>
      db.transact(() => {
        db.close();
      }),
    ).code,
  ).toBe("CLOSE_IN_TRANSACTION");
  // The database survived the misuse: it is neither closed nor wedged.
  db.transact((tx) => tx.set(bytes(1), bytes(1)));
  expect(db.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(1));
  db.close();
});

// --- issue #13: foreign files are refused, never truncated ---

test("open() on a non-LibreDB file throws NOT_A_DATABASE and leaves every byte in place", () => {
  const path = tempPath("notes.txt");
  const contents = "these are the user's notes, not a database\n";
  writeFileSync(path, contents);

  expect(errorFrom(() => openNode({ path })).code).toBe("NOT_A_DATABASE");
  expect(readFileSync(path, "utf8")).toBe(contents);
  // The refusal also released the open lock.
  expect(existsSync(`${path}.lock`)).toBe(false);
});

test("an all-zeros file is refused untouched (it must not parse as an empty legacy record)", () => {
  // A zero-filled file — a preallocated image, a zeroed disk region — decodes
  // as a size-0 record whose crc32("") is also 0. This kernel never writes an
  // empty record (every commit journals at least one op), so zeros are foreign
  // bytes; adopting them would truncate and then write into a foreign file.
  for (const length of [8, 1001, 1024]) {
    const path = tempPath(`zeros-${length}`);
    writeFileSync(path, new Uint8Array(length)); // all zeros
    expect(errorFrom(() => openNode({ path })).code).toBe("NOT_A_DATABASE");
    const disk = new Uint8Array(readFileSync(path));
    expect(disk.length).toBe(length);
    expect(disk.every((byte) => byte === 0)).toBe(true);
  }
});

test("a short foreign file that shares only the LRDB magic is refused, not truncated", () => {
  // 'LRDB' followed by NON-header bytes cannot be a torn first append (a torn
  // header is always a prefix of the exact 8 bytes this kernel writes), so it
  // is a foreign file and must be left alone.
  const path = tempPath("lrdb-text");
  writeFileSync(path, "LRDB\n"); // magic + newline: foreign
  expect(errorFrom(() => openNode({ path })).code).toBe("NOT_A_DATABASE");
  expect(readFileSync(path, "utf8")).toBe("LRDB\n");
});

test("a corrupted record length field is corruption (refused), never a torn tail", () => {
  const path = tempPath("length-rot");
  const db = openNode({ path });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  db.transact((tx) => tx.set(bytes(2), bytes(20)));
  db.close();

  // Flip a bit in the FIRST record's length field (offset 8 = right after the
  // file header). The v1 record header checksums its own length field, so this
  // reads as damage — not as a torn tail that would silently truncate the
  // acknowledged second commit.
  const disk = new Uint8Array(readFileSync(path));
  disk[8] = (disk[8] as number) ^ 0x40; // flip one bit of the length field
  writeFileSync(path, disk);

  expect(errorFrom(() => openNode({ path })).code).toBe("CORRUPT_WAL");
  expect(new Uint8Array(readFileSync(path)).length).toBe(disk.length); // untouched
});

test("a new database writes the LRDB file header with its first commit", () => {
  const path = tempPath("fresh");
  const db = openNode({ path });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  db.close();

  const disk = new Uint8Array(readFileSync(path));
  expect([...disk.subarray(0, 4)]).toEqual([0x4c, 0x52, 0x44, 0x42]); // "LRDB"
  expect(((disk[4] as number) << 8) | (disk[5] as number)).toBe(1); // format version
});

test("a headerless v0.1.x database still opens, reads, and accepts writes", () => {
  const path = tempPath("legacy");
  writeFileSync(path, Uint8Array.from([...legacyRecord([1], [10]), ...legacyRecord([2], [20])]));

  const db = openNode({ path });
  expect(db.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  db.transact((tx) => tx.set(bytes(3), bytes(30)));
  db.close();

  // The legacy file stays headerless (a header cannot be inserted mid-file);
  // reopening replays all three records through the legacy read path.
  const reopened = openNode({ path });
  expect(reopened.transact((tx) => tx.get(bytes(2)))).toEqual(bytes(20));
  expect(reopened.transact((tx) => tx.get(bytes(3)))).toEqual(bytes(30));
  reopened.close();
});

test("a file written by a NEWER format version is refused with UNSUPPORTED_VERSION", () => {
  const path = tempPath("future");
  writeFileSync(path, Uint8Array.from([0x4c, 0x52, 0x44, 0x42, 0, 2, 0, 0]));
  expect(errorFrom(() => openNode({ path })).code).toBe("UNSUPPORTED_VERSION");
});

test("a file shorter than the header is refused untouched, even when it shares magic bytes", () => {
  // "LR" might be the prefix a torn first-ever append left, or a 2-byte
  // foreign file. Identity is ambiguous, so recovery refuses instead of
  // adopting (and truncating) the file — the cost is that a crash inside the
  // first 8 bytes of a brand-new database's first commit needs a manual
  // delete, and nothing in that file was ever acknowledged.
  for (const contents of [[0x4c], [0x4c, 0x52], [0x4c, 0x52, 0x44, 0x42], [0x61, 0x62]]) {
    const path = tempPath(`short-${contents.length}-${contents[0]}`);
    writeFileSync(path, Uint8Array.from(contents));
    expect(errorFrom(() => openNode({ path })).code).toBe("NOT_A_DATABASE");
    expect([...new Uint8Array(readFileSync(path))]).toEqual(contents); // untouched
  }
});

// --- issue #22: corruption classification ---

test("mid-log corruption refuses to open with CORRUPT_WAL and truncates nothing", () => {
  const { fs, file } = faultFs();
  const db = open({ path: "wal", fs });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  db.transact((tx) => tx.set(bytes(2), bytes(20)));
  db.close();

  // Flip a byte inside the FIRST record's PAYLOAD: 8 file-header bytes plus
  // the 12-byte v1 record header (length, header checksum, payload checksum)
  // put the payload at offset 20. Its checksum then fails while intact
  // record 2 sits after it — damage to once-durable bytes, not a crash
  // artifact.
  file.data[20] = (file.data[20] as number) ^ 0xff;
  const sizeBefore = file.data.length;

  expect(errorFrom(() => open({ path: "wal", fs })).code).toBe("CORRUPT_WAL");
  expect(file.data.length).toBe(sizeBefore); // refuse means refuse: no truncate
});

test("a CRC-valid record with a malformed payload is corruption, not ops", () => {
  const path = tempPath("malformed");
  // A legacy-framed record whose payload has a valid checksum but a bogus op
  // tag (7): structurally impossible output of this kernel, so it must refuse
  // rather than misread garbage into the store. Probed at offset 0 with no
  // valid record before it, the file is simply not a database we recognize.
  const payload = [7, 0, 0, 0, 1, 0];
  const record = [...u32(payload.length), ...u32(crc32(Uint8Array.from(payload))), ...payload];
  writeFileSync(path, Uint8Array.from(record));
  expect(errorFrom(() => openNode({ path })).code).toBe("NOT_A_DATABASE");

  // The same malformed record BEHIND a valid one (a recognized database) is
  // named for what it is: a corrupt WAL.
  const path2 = tempPath("malformed-2");
  writeFileSync(path2, Uint8Array.from([...legacyRecord([1], [10]), ...record]));
  expect(errorFrom(() => openNode({ path: path2 })).code).toBe("CORRUPT_WAL");
});

test("a throwing onRecovery callback does not leak the WAL file handle", () => {
  const { fs, file } = faultFs();
  let closed = 0;
  const countingFs: FileSystem = {
    open(path) {
      const inner = fs.open(path);
      return {
        ...inner,
        close() {
          closed++;
          inner.close();
        },
      };
    },
  };
  // A database with a torn tail, so reopening will fire onRecovery.
  const db = open({ path: "wal", fs: countingFs });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  db.close();
  file.data.push(0xff, 0xff, 0xff); // torn fragment shorter than a record header
  expect(closed).toBe(1);

  expect(() =>
    open({
      path: "wal",
      fs: countingFs,
      onRecovery: () => {
        throw new Error("user callback exploded");
      },
    }),
  ).toThrow(/user callback exploded/);
  // The refused open still closed its file handle (and the truncation it
  // performed before the callback fired remains applied — it was fsync'd).
  expect(closed).toBe(2);
});

test("a close() that fails while an open is refused does not mask the original error", () => {
  const { fs, file } = faultFs();
  file.data.push(...new TextEncoder().encode("not a database"));
  const closeFails: FileSystem = {
    open(path) {
      return {
        ...fs.open(path),
        close() {
          throw new Error("injected: EIO on close");
        },
      };
    },
  };
  expect(errorFrom(() => open({ path: "wal", fs: closeFails })).code).toBe("NOT_A_DATABASE");
});

test("recovery reports a torn tail through onRecovery instead of dropping it silently", () => {
  const path = tempPath("reported");
  const db = openNode({ path });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  db.close();
  // A crash mid-append: the header promises more bytes than follow.
  const torn = Uint8Array.from([...u32(0xffff), ...u32(0), 1, 2, 3]);
  writeFileSync(path, Uint8Array.from([...readFileSync(path), ...torn]));

  const truncations: number[] = [];
  const reopened = openNode({ path, onRecovery: (info) => truncations.push(info.truncatedBytes) });
  expect(truncations).toEqual([torn.length]);
  expect(reopened.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  reopened.close();
});

test("a last append whose bytes, or the later ones of them, read as zeros is a torn tail", () => {
  // When the power goes, the disk can hold the file's new size and not yet the bytes. ext4 does so with a commit that
  // fits into the file's last block, whenever anything else on the machine makes it write its journal just then.
  const { fs, file } = faultFs();
  const db = open({ path: "wal", fs });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  const durable = [...file.data];
  db.transact((tx) => tx.set(bytes(2), bytes(20)));
  const whole = [...file.data];

  for (let written = durable.length; written < whole.length; written++) {
    for (let size = written; size <= whole.length; size++) {
      file.data = [...whole.slice(0, written), ...Array<number>(size - written).fill(0)];
      let truncated = 0;
      const reopened = open({ path: "wal", fs, onRecovery: ({ truncatedBytes }) => (truncated = truncatedBytes) });
      expect(reopened.transact((tx) => [tx.get(bytes(1)), tx.get(bytes(2))])).toEqual([bytes(10), undefined]);
      expect({ left: file.data, truncated }).toEqual({ left: durable, truncated: size - durable.length });
    }
  }
});

test("zeros in front of an intact record are corruption, not a torn tail", () => {
  const { fs, file } = faultFs();
  const db = open({ path: "wal", fs });
  const ends = [1, 2, 3].map((n) => {
    db.transact((tx) => tx.set(bytes(n), bytes(n)));
    return file.data.length;
  });
  const damaged = file.data.map((byte, at) => (at >= (ends[0] as number) && at < (ends[1] as number) ? 0 : byte));
  file.data = [...damaged];
  expect(errorFrom(() => open({ path: "wal", fs })).code).toBe("CORRUPT_WAL");
  expect(file.data).toEqual(damaged); // untouched: the third commit is still in there
});

// --- issue #23/#10: a short read is an IO fault, never a truncation ---

test("a read that returns fewer bytes than the file holds throws INCOMPLETE_READ", () => {
  const { fs, file } = faultFs();
  const db = open({ path: "wal", fs });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  db.close();

  file.shortReadBy = 3;
  expect(errorFrom(() => open({ path: "wal", fs })).code).toBe("INCOMPLETE_READ");
  // Transient fault: the next open (full read) succeeds.
  const reopened = open({ path: "wal", fs });
  expect(reopened.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  reopened.close();
});

// --- issue #19: a failed append/fsync latches the database (fsyncgate) ---

test("a partially-written append latches the database; the torn tail cannot poison later commits", () => {
  const { fs, file } = faultFs();
  const db = open({ path: "wal", fs });
  db.transact((tx) => tx.set(bytes(1), bytes(10))); // commit A: durable

  file.failAppendAfter = 5; // commit B tears after 5 bytes, then ENOSPC
  const commitError = errorFrom(() => db.transact((tx) => tx.set(bytes(2), bytes(20))));
  expect(commitError.code).toBe("FAILED"); // typed, with the adapter error as cause
  expect(commitError.message).toMatch(/ENOSPC/);
  expect((commitError.cause as Error).message).toMatch(/ENOSPC/);

  // The database is latched: it refuses commit C outright instead of appending
  // it after the torn bytes (where the next recovery would destroy it).
  expectRefused(() => db.transact((tx) => tx.set(bytes(3), bytes(30))), commitError);
  // What was acknowledged is whole in memory, and can be read.
  expect(db.transact((tx) => [1, 2, 3].map((n) => tx.get(bytes(n))))).toEqual([bytes(10), undefined, undefined]);
  db.close();

  // Reopen repairs the tail: commit A survives, B and C never happened.
  const reopened = open({ path: "wal", fs });
  expect(reopened.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  expect(reopened.transact((tx) => tx.get(bytes(2)))).toBeUndefined();
  reopened.close();
});

test("after a failed fsync the database refuses further writes until reopened", () => {
  const { fs, file } = faultFs();
  const db = open({ path: "wal", fs });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));

  file.failNextFsync = true;
  expect(() => db.transact((tx) => tx.set(bytes(2), bytes(20)))).toThrow(/EIO/);
  expect(errorFrom(() => db.transact((tx) => tx.set(bytes(3), bytes(30)))).code).toBe("FAILED");
  db.close();

  // Commit A returned success and is there. Commit B was reported as failed and
  // is not, although every byte of it was in the file when the fsync failed.
  const reopened = open({ path: "wal", fs });
  expect(reopened.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  expect(reopened.transact((tx) => tx.get(bytes(2)))).toBeUndefined();
  reopened.close();
});

test("a first commit that fails leaves an empty file, which is a new database", () => {
  const { fs, file } = faultFs();
  const db = open({ path: "wal", fs });
  file.failNextFsync = true;
  expect(() => db.transact((tx) => tx.set(bytes(1), bytes(10)))).toThrow(/EIO/);
  db.close();
  expect(file.data).toEqual([]);

  const reopened = open({ path: "wal", fs });
  reopened.transact((tx) => tx.set(bytes(2), bytes(20)));
  reopened.close();
  expect(open({ path: "wal", fs }).transact((tx) => tx.get(bytes(2)))).toEqual(bytes(20));
});

test("a failed commit that cannot be taken back either is reported with the error that came first", () => {
  const { fs, file } = faultFs();
  const db = open({ path: "wal", fs });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));

  file.failNextFsync = true;
  file.failTruncate = true;
  const commitError = errorFrom(() => db.transact((tx) => tx.set(bytes(2), bytes(20))));
  expect(commitError.code).toBe("FAILED");
  expect((commitError.cause as Error).message).toMatch(/EIO on fsync/);
  expect(db.transact((tx) => [tx.get(bytes(1)), tx.get(bytes(2))])).toEqual([bytes(10), undefined]);
});

test("a commit fails with something that has no text, and the database is latched all the same", () => {
  // An adapter can throw anything. What cannot be made into a message must not keep the latch from closing: the next
  // record would go behind the torn one, and no open would read the file again.
  const noText = [
    undefined,
    Symbol("EIO"),
    Object.create(null),
    Object.assign(new Error(), { message: Symbol("EIO") }),
  ] as unknown[];
  for (const thrown of noText) {
    const { fs, file } = faultFs();
    const db = open({ path: "wal", fs });
    db.transact((tx) => tx.set(bytes(1), bytes(10)));
    Object.assign(file, { failAppendAfter: 5, failTruncate: true, thrown });
    expect(() => db.transact((tx) => tx.set(bytes(2), bytes(20)))).toThrow();
    for (const write of [() => db.transact((tx) => tx.set(bytes(3), bytes(30))), () => db.compact()]) {
      const error = errorFrom(write);
      expect(error.code).toBe("FAILED");
      expect(error.cause).toBe(thrown);
    }
    expect(db.transact((tx) => [1, 2, 3].map((n) => tx.get(bytes(n))))).toEqual([bytes(10), undefined, undefined]);
    file.failTruncate = undefined;
    db.close();
    const reopened = open({ path: "wal", fs });
    expect(reopened.transact((tx) => [1, 2, 3].map((n) => tx.get(bytes(n))))).toEqual([
      bytes(10),
      undefined,
      undefined,
    ]);
  }
});

/** The ways a commit can fail, by what the file does. */
const COMMIT_FAULTS: readonly [string, RegExp, Partial<FaultFile>][] = [
  ["an append that wrote nothing", /ENOSPC/, { failAppendAfter: 0 }],
  ["an append that stopped half way", /ENOSPC/, { failAppendAfter: 5 }],
  ["an fsync", /EIO on fsync/, { failNextFsync: true }],
  ["an append that cannot be taken back", /ENOSPC/, { failAppendAfter: 5, failTruncate: true }],
  ["an fsync that cannot be taken back", /EIO on fsync/, { failNextFsync: true, failTruncate: true }],
];

for (const [name, reason, fault] of COMMIT_FAULTS) {
  test(`after ${name} reads give the acknowledged state, and nothing reaches the file until close()`, () => {
    const { fs, file } = faultFs();
    const db = open({ path: "wal", fs });
    db.transact((tx) => {
      for (const n of [1, 2, 3]) tx.set(bytes(n), bytes(n * 10));
    });
    db.transact((tx) => tx.delete(bytes(3)));
    const acknowledged = [
      { key: bytes(1), value: bytes(10) },
      { key: bytes(2), value: bytes(20) },
    ];
    const everything = (tx: Transaction) => [...tx.getRange(bytes(0), bytes(255))];

    Object.assign(file, fault);
    const first = errorFrom(() =>
      db.transact((tx) => {
        tx.set(bytes(1), bytes(99)); // over a value,
        tx.delete(bytes(2)); // over a key,
        tx.set(bytes(4), bytes(40)); // and one that is new
      }),
    );
    expect(first.code).toBe("FAILED");
    expect((first.cause as Error).message).toMatch(reason);

    const { calls } = file;
    const onDisk = [...file.data];
    /** Refused, and without a trace. */
    const refused = (act: () => unknown): void => {
      expectRefused(act, first);
      expect(db.transact(everything)).toEqual(acknowledged);
    };
    expect(db.transact(everything)).toEqual(acknowledged);
    expect(db.transact((tx) => [1, 2, 3, 4].map((n) => tx.get(bytes(n))))).toEqual([
      bytes(10),
      bytes(20),
      undefined,
      undefined,
    ]);
    refused(() => db.transact((tx) => tx.set(bytes(5), bytes(50))));
    refused(() => db.transact((tx) => tx.delete(bytes(1))));
    refused(() => db.compact());

    // The refusal comes where the body cannot catch it and go on as if it had written.
    let ended = false;
    refused(() =>
      db.transact((tx) => {
        try {
          tx.set(bytes(1), bytes(11));
          tx.delete(bytes(2));
        } catch {
          // nothing to catch
        }
        expect(everything(tx)).toEqual([{ key: bytes(1), value: bytes(11) }]); // it reads its own writes, as ever
        ended = true;
        return "written";
      }),
    );
    expect(ended).toBe(true);

    // The other refusals are what they were, and none of them ends the reading.
    const own = new Error("the body's own");
    const throws = (): never =>
      db.transact((tx) => {
        tx.set(bytes(1), bytes(11));
        throw own;
      });
    expect(throws).toThrow(own);
    expect(errorFrom(() => db.transact(() => db.transact(everything))).code).toBe("NESTED_TRANSACTION");
    expect(errorFrom(() => db.transact((() => Promise.resolve()) as () => unknown as () => void)).code).toBe(
      "ASYNC_TRANSACTION",
    );
    expect(db.transact(everything)).toEqual(acknowledged);
    expect(file.calls).toBe(calls);
    expect(file.data).toEqual(onDisk);

    file.failTruncate = undefined; // the disk is well again
    db.close();
    expect(errorFrom(() => db.transact(everything)).code).toBe("CLOSED");
    expect(errorFrom(() => db.compact()).code).toBe("CLOSED");
    const reopened = open({ path: "wal", fs });
    // What no reopen can see: a record that neither the fsync nor the truncate got off the log reads back whole.
    const back = fault.failNextFsync === true && fault.failTruncate === true;
    expect(reopened.transact(everything)).toEqual(
      back
        ? [
            { key: bytes(1), value: bytes(99) },
            { key: bytes(4), value: bytes(40) },
          ]
        : acknowledged,
    );
    reopened.transact((tx) => tx.set(bytes(5), bytes(50)));
    reopened.close();
    expect(open({ path: "wal", fs }).transact((tx) => tx.get(bytes(5)))).toEqual(bytes(50));
  });
}

// --- a commit whose record cannot be made never gets near the disk ---

/** Put `make` in the place of the constructor Uint8Array while `body` runs. */
function withArraysFrom(make: (from: Uint8Array | number) => unknown, body: () => void): void {
  const real = globalThis.Uint8Array;
  // A constructor that returns an object gives that one to its caller.
  globalThis.Uint8Array = function (from: Uint8Array | number) {
    return make(from);
  } as unknown as Uint8ArrayConstructor;
  try {
    body();
  } finally {
    globalThis.Uint8Array = real;
  }
}

const noMemory = new RangeError("no memory for that array");

test("a transaction too long for one record is refused, and the database goes on", () => {
  const { fs, file } = faultFs();
  let db = open({ path: "wal", fs });

  /** Commit one key for each of `lengths`, with a value that claims to be that long. It takes no memory, and an array
   * that would is not made: whatever the kernel does, nothing here allocates gigabytes. */
  const commit = (...lengths: number[]): void => {
    const real = Uint8Array;
    const entries = lengths.map((_, i) => ({ key: bytes(i + 1), value: new Uint8Array(100 + i) }));
    withArraysFrom(
      (from) => {
        if (typeof from !== "number")
          return from.length < 100 ? new real(from) : { length: lengths[from.length - 100] };
        if (from > 2 ** 20) throw noMemory;
        return new real(from);
      },
      () =>
        db.transact((tx) => {
          for (const { key, value } of entries) tx.set(key, value);
        }),
    );
  };

  // Beside its value a set takes ten bytes (a tag, two lengths, the key), its record twelve more for the header, and the
  // file's own header eight. The file has that one from its first commit on, but the limit is the same before and after.
  for (const next of [8, 9]) {
    const before = [...file.data];
    // The last length is one that the record's header cannot count.
    for (const lengths of [[2 ** 30, 2 ** 30], [2 ** 31 - 30], [2 ** 32]]) {
      const error = errorFrom(() => commit(...lengths));
      expect(error.code).toBe("INVALID_ARGUMENT");
      expect(error.message).toMatch(/limit of 2 GiB/);
      if (lengths.length === 2) expect(error.message).toContain("2147483668 bytes");
      expect(file.data).toEqual(before);
      expect(db.transact((tx) => tx.get(bytes(1)))).toBeUndefined();
    }
    expect(() => commit(2 ** 31 - 31)).toThrow(noMemory); // a byte less fits, if there is memory for it
    db.transact((tx) => tx.set(bytes(next), bytes(next * 10)));
  }
  db.close();
  const reopened = open({ path: "wal", fs });
  expect(reopened.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual([
    { key: bytes(8), value: bytes(80) },
    { key: bytes(9), value: bytes(90) },
  ]);
  reopened.close();

  // A v0.1.x file has shorter headers and the same limit.
  file.data = legacyRecord([7], [70]);
  db = open({ path: "wal", fs });
  expect(errorFrom(() => commit(2 ** 31 - 30)).code).toBe("INVALID_ARGUMENT");
  expect(() => commit(2 ** 31 - 31)).toThrow(noMemory);
  db.close();
});

test("a commit whose record cannot be made leaves the database as it was", () => {
  const { fs, file } = faultFs();
  const db = open({ path: "wal", fs });
  const real = Uint8Array;
  // Once for the first commit, which makes the file's header as well, and once for a later one.
  for (const key of [1, 2]) {
    const before = [...file.data];
    const [ownKey, ownValue] = [bytes(key), bytes(10)];
    let error: unknown;
    try {
      withArraysFrom(
        (from) => {
          if (typeof from === "number") throw noMemory; // the kernel's own arrays; the copies of what is set are made
          return new real(from);
        },
        () => db.transact((tx) => tx.set(ownKey, ownValue)),
      );
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBe(noMemory); // as it is: nothing has failed on the disk
    expect(file.data).toEqual(before);
    expect(db.transact((tx) => tx.get(bytes(key)))).toBeUndefined();
    db.transact((tx) => tx.set(bytes(key), bytes(20)));
  }
  db.close();
  const reopened = open({ path: "wal", fs });
  expect(reopened.transact((tx) => [...tx.getRange(bytes(0), bytes(255))].map((entry) => entry.value))).toEqual([
    bytes(20),
    bytes(20),
  ]);
  reopened.close();
});

// --- issue #14: keys and values are copied at the API boundary ---

// A Buffer is a Uint8Array too, and the usual one under Node, but its slice() is a view of the same memory.
for (const [kind, array] of [
  ["Uint8Array", bytes],
  ["Buffer", (...b: number[]): Uint8Array => Buffer.from(b)],
] as const) {
  test(`mutating a caller's ${kind} after set() cannot corrupt the committed store`, () => {
    const path = tempPath("aliasing");
    const db = openNode({ path });
    const key = array(1);
    const value = array(10);
    db.transact((tx) => tx.set(key, value));

    key[0] = 99; // the scratch-buffer-reuse pattern
    value[0] = 88;

    expect(db.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
    expect(db.transact((tx) => tx.get(bytes(99)))).toBeUndefined();
    db.close();
    // Disk agrees with memory: the journal held copies too.
    const reopened = openNode({ path });
    expect(reopened.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
    reopened.close();
  });

  test(`mutating a value returned by get() cannot corrupt the committed store (${kind})`, () => {
    const db = open();
    db.transact((tx) => tx.set(array(1), array(10)));
    const returned = db.transact((tx) => tx.get(array(1))) as Uint8Array;
    returned[0] = 77;
    expect(db.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
    db.close();
  });

  test(`mutating entries yielded by getRange() cannot corrupt the committed store (${kind})`, () => {
    const db = open();
    db.transact((tx) => tx.set(array(1), array(10)));
    db.transact((tx) => {
      for (const entry of tx.getRange(array(0), array(255))) {
        (entry.key as Uint8Array)[0] = 66;
        (entry.value as Uint8Array)[0] = 66;
      }
    });
    expect(db.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
    db.close();
  });

  test(`a ${kind} reused across a whole loop leaves every key and value intact, sorted, and on disk`, () => {
    const path = tempPath("reused-set");
    const db = openNode({ path });
    const key = array(0);
    const value = array(0);
    db.transact((tx) => {
      for (const b of [5, 3, 9, 1]) {
        key[0] = b;
        value[0] = b * 10;
        tx.set(key, value);
      }
    });
    const stored = [1, 3, 5, 9].map((b) => ({ key: bytes(b), value: bytes(b * 10) }));
    expect(db.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual(stored);
    db.close();
    const reopened = openNode({ path });
    expect(reopened.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual(stored);
    reopened.close();
  });

  test(`keys deleted through one reused ${kind} are gone, they alone, in memory and on disk`, () => {
    const path = tempPath("reused-delete");
    const db = openNode({ path });
    db.transact((tx) => {
      for (const b of [1, 2, 3, 4]) tx.set(bytes(b), bytes(b));
    });
    const key = array(0);
    db.transact((tx) => {
      for (const b of [1, 3]) {
        key[0] = b;
        tx.delete(key);
      }
    });
    const left = [2, 4].map((b) => ({ key: bytes(b), value: bytes(b) }));
    expect(db.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual(left);
    db.close();
    const reopened = openNode({ path });
    expect(reopened.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual(left);
    reopened.close();
  });

  test(`what comes out is a plain Uint8Array when a ${kind} went in`, () => {
    const db = open();
    db.transact((tx) => tx.set(array(1), array(10)));
    const out = db.transact((tx) =>
      [tx.get(array(1)), ...tx.getRange(array(0), array(255))].flatMap((found) =>
        found === undefined || found instanceof Uint8Array ? [found] : [found.key, found.value],
      ),
    );
    expect(out.map((found) => found?.constructor)).toEqual([Uint8Array, Uint8Array, Uint8Array]);
    db.close();
  });
}

test("a view that no longer fits its buffer is refused, not taken for an empty one", () => {
  const db = open();
  db.transact((tx) => {
    tx.set(bytes(), bytes(1)); // what an empty key would overwrite or delete
    tx.set(bytes(1), bytes(10));
  });
  const all = () => db.transact((tx) => [...tx.getRange(bytes(), bytes(255))]);
  const before = all();
  const buffer = new ArrayBuffer(4, { maxByteLength: 4 });
  const view = new Uint8Array(buffer, 0, 4);
  buffer.resize(2);
  expect(() => db.transact((tx) => tx.set(bytes(1), view))).toThrow(TypeError);
  expect(() => db.transact((tx) => tx.set(view, bytes(2)))).toThrow(TypeError);
  expect(() => db.transact((tx) => tx.delete(view))).toThrow(TypeError);
  expect(all()).toEqual(before);
  db.close();
});

test("a key or value that is no array of bytes is refused, stores nothing, and the database goes on", () => {
  // What an untyped caller can hand over. Taken for a length or for nothing, it would be stored as zeros or as empty.
  const db = open();
  for (const wrong of [undefined, null, 5, "text", new Map([[1, 2]]), [1].values()] as unknown as Uint8Array[]) {
    expect(() => db.transact((tx) => tx.set(bytes(1), wrong))).toThrow(TypeError);
    expect(() => db.transact((tx) => tx.set(wrong, bytes(1)))).toThrow(TypeError);
    expect(() => db.transact((tx) => tx.delete(wrong))).toThrow(TypeError);
  }
  expect(db.transact((tx) => [...tx.getRange(bytes(), bytes(255))])).toEqual([]);
  // A plain array of numbers is one, whatever its type says, and is stored as the bytes it lists.
  db.transact((tx) => tx.set([1, 2] as unknown as Uint8Array, [10, 20] as unknown as Uint8Array));
  expect(db.transact((tx) => tx.get(bytes(1, 2)))).toEqual(bytes(10, 20));
  db.close();
});

// --- issue #17: getRange snapshots, so scans and writes compose ---

test("delete-while-scanning visits and deletes every entry in the range", () => {
  const db = open();
  db.transact((tx) => {
    for (const b of [1, 2, 3, 4, 5]) tx.set(bytes(b), bytes(b));
  });
  const visited: number[] = [];
  db.transact((tx) => {
    for (const entry of tx.getRange(bytes(0), bytes(255))) {
      visited.push(entry.key[0] as number);
      tx.delete(entry.key);
    }
  });
  expect(visited).toEqual([1, 2, 3, 4, 5]); // no skips
  expect(db.transact((tx) => [...tx.getRange(bytes(0), bytes(255))])).toEqual([]);
  db.close();
});

test("insert-while-scanning does not duplicate or surprise the running scan", () => {
  const db = open();
  db.transact((tx) => {
    tx.set(bytes(1), bytes(1));
    tx.set(bytes(3), bytes(3));
  });
  const visited: number[] = [];
  db.transact((tx) => {
    for (const entry of tx.getRange(bytes(0), bytes(255))) {
      visited.push(entry.key[0] as number);
      tx.set(bytes(2), bytes(2)); // lands between the two — invisible to THIS scan
    }
  });
  expect(visited).toEqual([1, 3]);
  // ...but visible to the next scan, as documented.
  const after = db.transact((tx) => [...tx.getRange(bytes(0), bytes(255))].map((e) => e.key[0]));
  expect(after).toEqual([1, 2, 3]);
  db.close();
});

// --- issue #21: exclusive open lock ---

test("a second open() of the same live path throws LOCKED; close() releases it", () => {
  const path = tempPath("locked");
  const first = openNode({ path });
  expect(errorFrom(() => openNode({ path })).code).toBe("LOCKED");
  first.close();
  const second = openNode({ path }); // released: reopen succeeds
  second.close();
});

test("a stale lock from a dead process is reclaimed automatically", () => {
  const path = tempPath("stale");
  // Pid 2^22 is above every default Linux pid_max, so it cannot be alive.
  writeFileSync(`${path}.lock`, `libredb-lock\n4194304\n${hostname()}\nnonce\n`);
  const db = openNode({ path });
  db.transact((tx) => tx.set(bytes(1), bytes(1)));
  db.close();
  expect(existsSync(`${path}.lock`)).toBe(false);
});

test("constructing doc() and table() handles inside a transaction works (no nested transact)", () => {
  // Handle construction must not need a transaction of its own: the doc()
  // relational-kind guard runs lazily inside each operation's transaction.
  const path = tempPath("handles-in-tx");
  const db = openNode({ path });
  const built = db.transact(() => {
    return typeof doc(db, "logs").put === "function";
  });
  expect(built).toBe(true);
  // The lazy guard still fires on the first OPERATION.
  table(db, "accounts", { primaryKey: "id", columns: { id: "string" } }).insert({ id: "a1" });
  const handle = doc(db, "accounts"); // construction alone is fine...
  expect(errorFrom(() => handle.get("a1")).code).toBe("INVALID_ARGUMENT"); // ...operations refuse
  expect(errorFrom(() => handle.put("a2", {})).code).toBe("INVALID_ARGUMENT");
  db.close();
});

test("readonlyFileSystem opens a database a live writer holds locked", () => {
  const path = tempPath("inspect-live");
  const writer = openNode({ path });
  writer.transact((tx) => tx.set(bytes(1), bytes(10)));
  // A concurrent inspector: no lock, no writes — reads the committed state.
  const inspector = openNode({ path, fs: readonlyFileSystem() });
  expect(inspector.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  inspector.close();
  writer.transact((tx) => tx.set(bytes(2), bytes(20))); // writer unaffected
  writer.close();
});
