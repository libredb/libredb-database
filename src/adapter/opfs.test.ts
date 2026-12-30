/**
 * opfs.test.ts — the OPFS filesystem adapter for the browser.
 *
 * OPFS sync access handles expose synchronous read/write/getSize/truncate/flush/
 * close, which map exactly onto the kernel's synchronous FileSystem seam — so a
 * LibreDB database can be durable in a browser (inside a Worker, where sync
 * handles live) with no async core. The handle is injected, so these tests drive
 * the adapter against an in-memory fake that mimics a FileSystemSyncAccessHandle,
 * proving the mapping and full crash/reopen durability without a real browser.
 */
import { expect, spyOn, test } from "bun:test";

import { type Database, LibreDbError, open, type RewriteFile } from "../core.ts";
import { opfsFileSystem, type SyncAccessHandle } from "./opfs.ts";

/** Backing bytes shared across handles opened on the "same file", so a reopen
 * sees what a prior handle committed (close does not erase). */
const makeBacking = (): { bytes: Uint8Array } => ({ bytes: new Uint8Array(0) });

/** An in-memory stand-in for a FileSystemSyncAccessHandle over `backing`. */
const fakeHandle = (backing: { bytes: Uint8Array }): SyncAccessHandle => ({
  getSize() {
    return backing.bytes.length;
  },
  read(buffer, options) {
    const at = options?.at ?? 0;
    const slice = backing.bytes.subarray(at, at + buffer.length);
    buffer.set(slice);
    return slice.length;
  },
  write(buffer, options) {
    const at = options?.at ?? 0;
    if (at + buffer.length > backing.bytes.length) {
      const grown = new Uint8Array(at + buffer.length);
      grown.set(backing.bytes);
      backing.bytes = grown;
    }
    backing.bytes.set(buffer, at);
    return buffer.length;
  },
  truncate(newSize) {
    backing.bytes = backing.bytes.slice(0, newSize);
  },
  flush() {
    // no durability model in the fake; the kernel calls this as its commit point
  },
  close() {
    // a handle close does not erase the backing bytes
  },
});

const bytes = (...b: number[]): Uint8Array => new Uint8Array(b);

test("a database runs durably on an OPFS sync access handle", () => {
  const backing = makeBacking();
  const db = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  db.close();

  // The commit landed in the handle's backing store.
  expect(backing.bytes.length).toBeGreaterThan(0);
});

test("committed state recovers when a fresh handle reopens the same backing", () => {
  const backing = makeBacking();
  const first = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  first.transact((tx) => {
    tx.set(bytes(1), bytes(10));
    tx.set(bytes(2), bytes(20));
  });
  first.close();

  // A new handle over the same backing is the browser "reopen" path.
  const second = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  expect(second.transact((tx) => tx.get(bytes(2)))).toEqual(bytes(20));
  expect(second.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  second.close();
});

test("append loops until every byte is written, even on a short write", () => {
  const backing = makeBacking();
  const real = fakeHandle(backing);
  let firstWrite = true;
  // A handle whose first write lands only one byte, like a real short write.
  const shortWriter: SyncAccessHandle = {
    ...real,
    write(buffer, options) {
      if (firstWrite && buffer.length > 1) {
        firstWrite = false;
        return real.write(buffer.subarray(0, 1), options);
      }
      return real.write(buffer, options);
    },
  };
  const db = open({ path: "db", fs: opfsFileSystem(shortWriter) });
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  db.close();

  // Despite the short first write, the whole record landed and recovers intact.
  const reopened = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  expect(reopened.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  reopened.close();
});

/** A handle on a file that cannot get longer than `backing.room`. Like Firefox's it throws nothing then: write() takes
 * what fits, and returns how much that was, and a number on top. For a used up quota that number is 0. A caller that
 * goes on asking is stopped, so that its test fails and ends. */
const crampedHandle = (
  backing: { bytes: Uint8Array; room: number },
  onTop: (missing: number) => number = () => 0,
): SyncAccessHandle => {
  const real = fakeHandle(backing);
  let refused = 0;
  return {
    ...real,
    write(buffer, options) {
      const fits = Math.max(0, Math.min(buffer.length, backing.room - (options?.at ?? 0)));
      if (fits === 0 && ++refused === 10) throw new Error("still asked for more");
      if (fits > 0) real.write(buffer.subarray(0, fits), options);
      return fits === buffer.length ? fits : fits + onTop(buffer.length - fits);
    },
  };
};

test("a commit that finds no room fails, though the browser throws nothing, whatever it returns", () => {
  const onTop = { one: () => 1, more: () => 30_698, all: (missing: number) => missing, quota: () => 0 };
  for (const [name, number] of Object.entries(onTop)) {
    for (const size of [1, 100_000]) {
      for (const left of [5, 0]) {
        const run = `${name}, a value of ${size} bytes, room for ${left}`;
        const backing = { ...makeBacking(), room: Infinity };
        const db = open({ path: "db", fs: opfsFileSystem(crampedHandle(backing, number)) });
        db.transact((tx) => tx.set(bytes(1), bytes(10)));
        const before = backing.bytes.slice();
        const record = before.length - 8 - 1 + size; // as the first one, which is all but the file's header
        backing.room = before.length + left;

        let failure: unknown;
        try {
          db.transact((tx) => tx.set(bytes(2), new Uint8Array(size).fill(20)));
        } catch (error) {
          failure = error;
        }
        expect(failure, run).toBeInstanceOf(LibreDbError);
        const { code, cause } = failure as LibreDbError;
        expect(code, run).toBe("FAILED");
        expect(cause, run).toBeInstanceOf(LibreDbError);
        expect(cause, run).toMatchObject({
          code: "INCOMPLETE_WRITE",
          message: `libredb: OPFS write of ${record} bytes at offset ${before.length} is incomplete`,
        });
        expect(() => db.transact((tx) => tx.set(bytes(3), bytes(30)))).toThrow(
          expect.objectContaining({ code: "FAILED", cause }),
        );
        expect(db.transact((tx) => [1, 2, 3].map((n) => tx.get(bytes(n))))).toEqual([bytes(10), undefined, undefined]);
        expect(backing.bytes, run).toEqual(before);
        db.close();

        let recovered = 0;
        const fs = opfsFileSystem(crampedHandle(backing));
        const reopened = open({ path: "db", fs, onRecovery: () => recovered++ });
        expect(reopened.transact((tx) => [tx.get(bytes(1)), tx.get(bytes(2))])).toEqual([bytes(10), undefined]);
        expect(recovered).toBe(0);
        reopened.close();
      }
    }
  }
});

test("a commit whose write returns less than it took fails too", () => {
  for (const claim of [() => 1, (took: number) => took - 1]) {
    const backing = makeBacking();
    const real = fakeHandle(backing);
    let wrong = false;
    const write: SyncAccessHandle["write"] = (buffer, options) => {
      const took = real.write(buffer, options);
      return wrong ? claim(took) : took;
    };
    const db = open({ path: "db", fs: opfsFileSystem({ ...real, write }) });
    db.transact((tx) => tx.set(bytes(1), bytes(10)));
    const before = backing.bytes.slice();
    wrong = true;
    expect(() => db.transact((tx) => tx.set(bytes(2), bytes(20))), `${claim(100)} of 100`).toThrow(
      expect.objectContaining({ code: "FAILED", cause: expect.objectContaining({ code: "INCOMPLETE_WRITE" }) }),
    );
    expect(backing.bytes).toEqual(before);
    db.close();

    const reopened = open({ path: "db", fs: opfsFileSystem(real) });
    expect(reopened.transact((tx) => [tx.get(bytes(1)), tx.get(bytes(2))])).toEqual([bytes(10), undefined]);
    reopened.close();
  }
});

/** A handle on `backing` that can read no byte from `end` on, for the first `times` reads that want one. Like Firefox's
 * it throws nothing then, and returns what `claim` makes of what came and what was asked for. */
const unreadableFrom = (
  backing: { bytes: Uint8Array },
  end: number,
  claim: (came: number, asked: number) => number,
  times = Infinity,
): SyncAccessHandle => {
  const real = fakeHandle(backing);
  return {
    ...real,
    read(buffer, options) {
      const came = Math.max(0, end - (options?.at ?? 0));
      if (came >= buffer.length || times-- <= 0) return real.read(buffer, options);
      if (came > 0) real.read(buffer.subarray(0, came), options);
      return claim(came, buffer.length);
    },
  };
};

const CLAIMS = {
  all: (_came: number, asked: number): number => asked,
  more: (_came: number, asked: number): number => asked + 30_698,
  "one byte more than came": (came: number): number => came + 1,
};

/** The file of a few small commits, to key 0 and up. */
const small = (commits: number): Uint8Array => {
  const backing = makeBacking();
  const db = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  for (let i = 0; i < commits; i++) db.transact((tx) => tx.set(bytes(i), bytes(i, 0)));
  db.close();
  return backing.bytes;
};

test("a read that fails is never the end of the log, though the browser says that all of it came", () => {
  const file = small(5);
  for (const [says, claim] of Object.entries(CLAIMS)) {
    for (let end = 0; end < file.length; end++) {
      const backing: { bytes: Uint8Array } = { bytes: file.slice() };
      const fs = opfsFileSystem(unreadableFrom(backing, end, claim));
      expect(() => open({ path: "db", fs }), `it says ${says}, nothing from ${end} on`).toThrow(
        expect.objectContaining({ code: "INCOMPLETE_READ" }),
      );
      expect(backing.bytes).toEqual(file);
    }
  }
});

test("a read that fails once is made again, and everything is there", () => {
  const file = small(5);
  for (const [says, claim] of Object.entries(CLAIMS)) {
    for (let end = 0; end < file.length; end++) {
      const backing: { bytes: Uint8Array } = { bytes: file.slice() };
      const db = open({ path: "db", fs: opfsFileSystem(unreadableFrom(backing, end, claim, 1)) });
      const found = db.transact((tx) => [0, 1, 2, 3, 4].map((i) => tx.get(bytes(i))));
      expect(found, `it says ${says}, nothing from ${end} on`).toEqual([0, 1, 2, 3, 4].map((i) => bytes(i, 0)));
      expect(backing.bytes).toEqual(file);
      db.close();
    }
  }
});

test("a healthy file is read right whatever it holds, and however little a call brings", () => {
  const values = [() => 0, () => 1, (i: number) => i % 2, (i: number) => (i >> 1) % 2].map((byte) =>
    Uint8Array.from({ length: 50 }, (_, i) => byte(i)),
  );
  const backing = makeBacking();
  const db = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  values.forEach((value, i) => db.transact((tx) => tx.set(bytes(i), value)));
  db.close();
  const real = fakeHandle(backing);
  for (const most of [1, 7, Infinity]) {
    const read: SyncAccessHandle["read"] = (buffer, options) => real.read(buffer.subarray(0, most), options);
    const reopened = open({ path: "db", fs: opfsFileSystem({ ...real, read }) });
    expect(
      reopened.transact((tx) => values.map((_, i) => tx.get(bytes(i)))),
      `${most} at once`,
    ).toEqual(values);
    reopened.close();
  }
});

test("no call reads or writes as much at once as a browser refuses", () => {
  // Chrome refuses 2 GiB - 1 already, Firefox 2 GiB. The arrays cost no memory, since nothing is written to them.
  const large = new Uint8Array(2 ** 31 + 5);
  let size = 0;
  /** A call that does all it is asked for, as `done` shows, and has to go on where the last one ended. */
  const inOrder = (done: (buffer: Uint8Array) => void): SyncAccessHandle["write"] => {
    let next = 0;
    return (buffer, options) => {
      expect(buffer.length).toBeLessThan(2 ** 31 - 1);
      expect(options?.at).toBe(next);
      next += buffer.length;
      done(buffer);
      return buffer.length;
    };
  };
  const log = opfsFileSystem({
    ...fakeHandle(makeBacking()),
    getSize: () => size,
    read: inOrder((buffer) => (buffer[buffer.length - 1] = 1)),
    write: inOrder((buffer) => (size += buffer.length)),
  }).open("db");
  log.append(large);
  expect(log.size()).toBe(large.length);
  expect(log.read(0, large.length).length).toBe(large.length);
});

test("a read that fails is noticed also behind the first piece of a long one", () => {
  const PIECE = 2 ** 30;
  const size = PIECE + 8;
  const log = opfsFileSystem({
    ...fakeHandle(makeBacking()),
    getSize: () => size,
    read(buffer, options) {
      // The first piece is there and ends in a zero, so it is read twice. Of the rest nothing comes.
      if (options?.at === 0) buffer[buffer.length - 1] = 0;
      return buffer.length;
    },
  });
  // To fill all of that would take 1 GiB of memory. Only the last byte of what is filled matters here.
  const lastOnly = spyOn(Uint8Array.prototype, "fill").mockImplementation(function (this: Uint8Array, value) {
    this[this.length - 1] = value;
    return this;
  });
  try {
    const file = log.open("db");
    expect(() => file.read(0, size)).toThrow(`OPFS read returned ${PIECE} of ${size} bytes`);
    expect(lastOnly).toHaveBeenCalledTimes(3); // with the one for the file's header
  } finally {
    lastOnly.mockRestore();
  }
});

test("recovery truncates a torn tail through the handle", () => {
  const backing = makeBacking();
  const first = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  first.transact((tx) => tx.set(bytes(1), bytes(10)));
  first.close();
  const committedSize = backing.bytes.length;

  // Simulate a crash mid-append: tack a partial record onto the backing bytes.
  const torn = new Uint8Array(committedSize + 5);
  torn.set(backing.bytes);
  torn.set([0xff, 0xff, 0xff, 0xff, 1], committedSize);
  backing.bytes = torn;

  // Reopen: recovery drops the torn tail via handle.truncate, restoring the size.
  const second = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  expect(second.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  expect(backing.bytes.length).toBe(committedSize);
  second.close();
});

// --- compaction: what a crash can do to it is in src/sim/opfs.test.ts ---

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const fromUtf8 = (b: Uint8Array): string => new TextDecoder().decode(b);

/** A database on `backing` whose log is nearly all history. */
const worn = (handle: SyncAccessHandle): Database => {
  const db = open({ path: "db", fs: opfsFileSystem(handle) });
  for (let i = 0; i < 100; i++) db.transact((tx) => tx.set(text("counter"), text(`${i}`)));
  db.transact((tx) => tx.set(text("kept"), text("yes")));
  return db;
};

test("compact() shrinks the file to the live data, and the database goes on with it", () => {
  const backing = makeBacking();
  let closed = 0;
  const db = worn({ ...fakeHandle(backing), close: () => closed++ });
  const before = backing.bytes.length;
  db.compact();
  const compacted = backing.bytes.length;
  expect(compacted).toBeLessThan(before / 10);
  db.compact(); // of a log that has nothing to give
  expect(backing.bytes.length).toBe(compacted);

  db.transact((tx) => tx.set(text("later"), text("too")));
  expect(closed).toBe(0);
  db.close();
  expect(closed).toBe(1);

  const reopened = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  const get = (key: string): Uint8Array | undefined => reopened.transact((tx) => tx.get(text(key)));
  expect([get("counter"), get("kept"), get("later")]).toEqual([text("99"), text("yes"), text("too")]);
  reopened.close();
});

test("compact() of a database that was never written to leaves an empty one, and at no time anything else", () => {
  const backing = makeBacking();
  const real = fakeHandle(backing);
  const write: SyncAccessHandle["write"] = (...args) => {
    const written = real.write(...args);
    expect(fromUtf8(backing.bytes.subarray(0, 4))).toBe("LRDB");
    return written;
  };
  const db = open({ path: "db", fs: opfsFileSystem({ ...real, write }) });
  db.compact();
  db.transact((tx) => tx.set(bytes(1), bytes(10)));
  db.close();
  const reopened = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  expect(reopened.transact((tx) => tx.get(bytes(1)))).toEqual(bytes(10));
  reopened.close();
});

test("a new log longer than the old one is compacted too, and in a few calls however many keys it has", () => {
  // Written in one transaction these share one record; compaction gives each its own, so the log grows. It is more
  // than the adapter copies at once, and has to move further back over itself to leave room for its own copy.
  const KEYS = 10_000;
  const backing = makeBacking();
  let calls = 0;
  const real = fakeHandle(backing);
  const counting: SyncAccessHandle = { ...real, write: (...args) => (calls++, real.write(...args)) };
  const db = open({ path: "db", fs: opfsFileSystem(counting) });
  db.transact((tx) => {
    for (let i = 0; i < KEYS; i++) tx.set(text(`${1_000_000 + i}`), text(`${i}`));
  });
  const before = backing.bytes.length;
  calls = 0;
  db.compact();
  expect(calls).toBeLessThan(KEYS / 100);
  expect(backing.bytes.length).toBeGreaterThan(before);
  db.close();

  const reopened = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  const all = reopened.transact((tx) => [...tx.getRange(text("1"), text("2"))]);
  expect(all.length).toBe(KEYS);
  expect(all.every(({ key, value }, i) => `${fromUtf8(key)} ${fromUtf8(value)}` === `${1_000_000 + i} ${i}`)).toBe(
    true,
  );
  reopened.close();
});

test("until it takes the log's place, a new log is a file of its own", () => {
  const backing = makeBacking();
  const log = opfsFileSystem(fakeHandle(backing)).open("db");
  log.append(text("the old log"));
  log.fsync();
  const fresh = log.rewrite?.() as RewriteFile;
  expect(fresh.size()).toBe(0);
  fresh.append(text("the new"));
  expect(fromUtf8(fresh.read(4, 100))).toBe("new");
  fresh.append(text(" log, and more"));
  expect(fresh.size()).toBe(21);
  fresh.truncate(11);
  fresh.fsync();
  expect(fromUtf8(fresh.read(0, 100))).toBe("the new log");
  expect(fresh.read(11, 5).length + fresh.read(30, 5).length).toBe(0);
  fresh.append(text("!"));
  fresh.fsync();
  expect(fromUtf8(fresh.read(0, 100))).toBe("the new log!");
  expect([log.size(), fromUtf8(log.read(0, 11))]).toEqual([11, "the old log"]);
  fresh.close(); // not committed, so this throws it away
  expect(fromUtf8(backing.bytes)).toBe("the old log");
  log.append(text(" goes on"));
  expect(fromUtf8(log.read(0, 100))).toBe("the old log goes on");
});

test("once the new log counts, closing it leaves it alone, also when it could not take its place", () => {
  const backing = makeBacking();
  const handle = fakeHandle(backing);
  let broken = false;
  const log = opfsFileSystem({
    ...handle,
    write(buffer, options) {
      if (broken && buffer.length > 8) throw new Error("the disk is broken"); // more than the header with the mark
      return handle.write(buffer, options);
    },
  }).open("db");
  log.append(text("the old log"));
  const fresh = log.rewrite?.() as RewriteFile;
  fresh.append(live());
  fresh.fsync();
  broken = true;
  expect(() => fresh.commit()).toThrow("the disk is broken");
  fresh.close();
  log.close();
  expect(opfsFileSystem(handle).open("db").read(0, 1000)).toEqual(live());
});

test("running out of quota in a compaction costs nothing but the compaction", () => {
  const backing = makeBacking();
  const real = fakeHandle(backing);
  let quota = Infinity;
  const db = worn({
    ...real,
    write(buffer, options) {
      if ((options?.at ?? 0) + buffer.length > quota) throw new Error("QuotaExceededError");
      return real.write(buffer, options);
    },
  });
  const before = backing.bytes.slice();
  const needed = 8 + 78 + 8; // the fence, the new log, where that starts
  for (const room of [0, 7, 8, 40, 85, 86, needed - 1]) {
    quota = before.length + room;
    expect(() => db.compact(), `${room} bytes of room`).toThrow("QuotaExceededError");
    expect(backing.bytes).toEqual(before);
  }
  quota = before.length + needed;
  db.compact();
  expect(backing.bytes.length).toBeLessThan(before.length / 10);
  db.close();
});

test("a compaction that finds no room fails, and the database goes on", () => {
  const needed = 8 + 78 + 8; // as above
  for (const left of [40, needed - 1]) {
    const backing = { ...makeBacking(), room: Infinity };
    const db = worn(crampedHandle(backing));
    const before = backing.bytes.slice();
    backing.room = before.length + left;
    expect(() => db.compact()).toThrow(expect.objectContaining({ code: "INCOMPLETE_WRITE" }));
    expect(backing.bytes).toEqual(before);

    expect(db.transact((tx) => tx.get(text("kept")))).toEqual(text("yes"));
    db.transact((tx) => tx.set(text("later"), text("too")));
    db.close();

    const reopened = open({ path: "db", fs: opfsFileSystem(crampedHandle(backing)) });
    const all = reopened.transact((tx) => ["counter", "kept", "later"].map((key) => tx.get(text(key))));
    expect(all).toEqual([text("99"), text("yes"), text("too")]);
    reopened.close();
  }
});

/** A handle on a file of `size` bytes, however many, that keeps only what is written to it. The rest reads as zeros. */
const sparseHandle = (size: number): SyncAccessHandle => {
  const written = new Map<number, number>();
  return {
    ...fakeHandle(makeBacking()),
    getSize: () => size,
    read(buffer, options) {
      const at = options?.at ?? 0;
      const count = Math.max(0, Math.min(buffer.length, size - at));
      for (let i = 0; i < count; i++) buffer[i] = written.get(at + i) ?? 0;
      return count;
    },
    write(buffer, options) {
      const at = options?.at ?? 0;
      buffer.forEach((byte, i) => written.set(at + i, byte));
      size = Math.max(size, at + buffer.length);
      return buffer.length;
    },
    truncate(newSize) {
      size = newSize;
      for (const at of written.keys()) if (at >= newSize) written.delete(at);
    },
  };
};

test("an old log longer than any record is no danger to the new one, wherever the compaction stops", () => {
  // Recovery drops what is left behind a log as a commit that a crash cut short. A record cannot promise more than
  // 4 GiB, so of more than that it would be damage, and the file refused.
  const OLD = 5 * 2 ** 30;
  const log = live();
  let found = 0;
  for (let stopAt = 0, stopped = true; stopped; stopAt++) {
    const file = sparseHandle(OLD);
    let calls = 0;
    const step = (): void => {
      if (calls++ >= stopAt) throw new Error("stopped");
    };
    const old = opfsFileSystem({
      ...file,
      write: (...args) => (step(), file.write(...args)),
      truncate: (newSize) => (step(), file.truncate(newSize)),
      flush: () => step(),
    }).open("db");
    try {
      const fresh = old.rewrite?.() as RewriteFile;
      fresh.append(log);
      fresh.fsync();
      old.close();
      fresh.commit();
      stopped = false;
    } catch (error) {
      expect(String(error)).toContain("stopped");
    }
    const next = opfsFileSystem(file).open("db");
    const isNew = Buffer.compare(next.read(0, log.length), log) === 0;
    if (isNew) found++;
    expect(next.size() - (isNew ? log.length : OLD), `stopped at call ${stopAt}`).toBeLessThan(2 ** 32);
  }
  expect(found).toBeGreaterThan(5);
});

test("a new log too long to be dropped if a crash comes is refused, and the old one goes on", () => {
  // The rest of the file behind the old log would have to fit into one record: the new log, or if that is the longer
  // one, all that it takes to make room for its copy in front.
  const PIECE = 2 ** 24;
  for (const [old, pieces] of [
    [6 * 2 ** 30, 2 ** 8 - 1],
    [100, 2 ** 7],
  ] as const) {
    let size: number = old;
    const nothingKept: SyncAccessHandle = {
      ...fakeHandle(makeBacking()),
      getSize: () => size,
      read: (buffer) => buffer.fill(1).length, // of the header only
      write: (buffer, options) => ((size = Math.max(size, (options?.at ?? 0) + buffer.length)), buffer.length),
      truncate: (newSize) => (size = newSize),
    };
    const log = opfsFileSystem(nothingKept).open("db");
    const fresh = log.rewrite?.() as RewriteFile;
    const piece = new Uint8Array(PIECE);
    for (let i = 0; i < pieces; i++) fresh.append(piece);
    expect(() => fresh.append(piece)).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    expect(fresh.size()).toBe(pieces * PIECE);
    fresh.close();
    expect([size, log.size()]).toEqual([old, old]);
  }
});

/** A file whose compaction was interrupted when its new log, `log`, counted already, byte for byte. What a version
 * leaves behind like this the next one has to finish, so the layout is as fixed as that of the log. */
const interrupted = (log: Uint8Array, start = log.length + 8): Uint8Array => {
  const file = new Uint8Array(start + log.length + 8);
  file.set([0x4c, 0x52, 0x44, 0x42, 0x80, 1, 0, 0]); // the header, its version with the top bit set
  file.fill(0xee, 8, start); // some of the old log, some of the new one's copy
  file.set(log, start);
  new DataView(file.buffer).setBigUint64(start + log.length, BigInt(start));
  return file;
};

/** The same later on, when the new log was in its place, with a fence behind it and with or without the mark. */
const inPlace = (log: Uint8Array, mark: 0x80 | 0): Uint8Array => {
  const file = new Uint8Array(log.length + 8).fill(0xff);
  file.set(log);
  file[4] = mark;
  return file;
};

/** The log of the {@link worn} database, compacted. */
const live = (): Uint8Array => {
  const backing = makeBacking();
  const db = worn(fakeHandle(backing));
  db.compact();
  db.close();
  return backing.bytes;
};

test("an open finishes the compaction that a crash interrupted, before anything reads the log", () => {
  const log = live();
  const marked = [
    ...[log.length + 8, log.length + 9, 5000].map((start) => interrupted(log, start)),
    inPlace(log, 0x80),
  ];
  for (const file of [...marked, inPlace(log, 0)]) {
    const backing = { bytes: file };
    let dropped = 0;
    const onRecovery = (info: { truncatedBytes: number }): void => void (dropped = info.truncatedBytes);
    const db = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)), onRecovery });
    expect(db.transact((tx) => tx.get(text("counter")))).toEqual(text("99"));
    expect(backing.bytes).toEqual(log);
    expect(dropped).toBe(marked.includes(file) ? 0 : 8); // without the mark the fence is the kernel's to drop
    db.close();
  }
});

test("an interrupted compaction whose new log is not where the file says is refused, untouched", () => {
  const refused = (damaged: Uint8Array): void => {
    const backing: { bytes: Uint8Array } = { bytes: damaged.slice() };
    let closed = 0;
    const fs = opfsFileSystem({ ...fakeHandle(backing), close: () => closed++ });
    expect(() => open({ path: "db", fs })).toThrow(expect.objectContaining({ code: "CORRUPT_WAL" }));
    expect(backing.bytes).toEqual(damaged);
    expect(closed).toBe(1);
  };
  const log = live();
  const whole = interrupted(log);
  // One of the last eight bytes is damaged, or the file lost its end, or there is no log or none that could be copied.
  for (let i = 1; i <= 8; i++) {
    for (const bits of [0x01, 0x55]) {
      refused(whole.map((byte, at) => (at === whole.length - i ? byte ^ bits : byte)));
    }
  }
  for (const kept of [8, 20, whole.length / 2, whole.length - 1]) refused(whole.slice(0, kept));
  refused(interrupted(log, log.length + 7));
  refused(interrupted(log.map((byte, at) => (at === 4 ? 0x80 : byte))));
});

/** A database that has something to compact, and one whose compaction an open has to finish. */
const movingTheLog = (): { file: Uint8Array; step: (handle: SyncAccessHandle) => void }[] => {
  const backing = makeBacking();
  worn(fakeHandle(backing)).close();
  const opened = (handle: SyncAccessHandle): Database => open({ path: "db", fs: opfsFileSystem(handle) });
  return [
    { file: backing.bytes, step: (handle) => opened(handle).compact() },
    { file: interrupted(live()), step: opened },
    { file: backing.bytes, step: opened },
  ];
};

const expectAllOfWorn = (backing: { bytes: Uint8Array }, run: string): void => {
  const db = open({ path: "db", fs: opfsFileSystem(fakeHandle(backing)) });
  const found = db.transact((tx) => [tx.get(text("counter")), tx.get(text("kept"))]);
  expect(found, run).toEqual([text("99"), text("yes")]);
  db.close();
};

test("a read that ends early is an error, never the end of the log that is being moved", () => {
  /** Run `step` on `file` once for each read it makes, which then brings half and claims the rest, as do the next ones
   * unless it fails `once`. What it left must still open. Returns how many reads there are. */
  const everyRead = ({ file, step }: ReturnType<typeof movingTheLog>[number], once: boolean): number => {
    for (let failing = 0; ; failing++) {
      const run = `read ${failing}${once ? "" : " and all after it"}`;
      const backing = { bytes: file.slice() };
      const real = fakeHandle(backing);
      let reads = 0;
      const read: SyncAccessHandle["read"] = (buffer, options) => {
        const nth = reads++;
        if (once ? nth !== failing : nth < failing) return real.read(buffer, options);
        real.read(buffer.subarray(0, buffer.length / 2), options);
        return buffer.length;
      };
      let failure: unknown;
      try {
        step({ ...real, read });
      } catch (error) {
        failure = error;
        expect(String(error), run).toMatch(/OPFS read returned \d+ of \d+ bytes/);
      }
      expectAllOfWorn(backing, run);
      if (reads <= failing) return reads;
      if (!once) expect(failure, run).toBeDefined();
    }
  };
  const [compacting, finishing, opening] = movingTheLog().map((what) => {
    const reads = everyRead(what, true);
    expect(everyRead(what, false)).toBe(reads);
    return reads;
  }) as [number, number, number];
  // What ends in a zero is read twice, as every header is. Both read the header in front before it is written once more
  // as it is, and what was written over it all three times: 8. Where the new log starts: 1, its header to check it and
  // again: 4, the rest of it and that in its place: 4, the fence behind it: 1. The live log itself ends in a zero too.
  expect([compacting - opening, finishing - opening]).toEqual([18, 18 + 1]);
});

test("a write that takes nothing is an error, also where it goes over the log and its count is right", () => {
  const claims = { "all of it": 0, more: 30_698, less: -1 };
  for (const { file, step } of movingTheLog().slice(0, 2)) {
    for (const [claim, onTop] of Object.entries(claims)) {
      let writes = 0;
      for (let failing = 0; failing <= writes; failing++) {
        const run = `write ${failing} claims ${claim}`;
        const backing = { bytes: file.slice() };
        const real = fakeHandle(backing);
        let noticeable = 0;
        writes = 0;
        const write: SyncAccessHandle["write"] = (buffer, options) => {
          if (writes++ !== failing) return real.write(buffer, options);
          const at = options?.at ?? 0;
          // The header is written once more as it is. If that takes nothing and says all, nothing is missing.
          if (onTop !== 0 || Buffer.compare(backing.bytes.subarray(at, at + buffer.length), buffer) !== 0) noticeable++;
          return buffer.length + onTop;
        };
        let failure: unknown;
        try {
          step({ ...real, write });
        } catch (error) {
          failure = error;
        }
        if (noticeable > 0) expect(String(failure), run).toMatch(/OPFS write of \d+ bytes at offset \d+ is incomplete/);
        else expect(failure, run).toBeUndefined();
        expectAllOfWorn(backing, run);
      }
      expect(writes).toBeGreaterThan(4);
    }
  }
});
