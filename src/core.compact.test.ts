/**
 * core.compact.test.ts: compaction, the log rewritten as one that recovers to
 * the same state and holds nothing else.
 *
 * What a crash in the middle of it leaves behind is the simulation's job
 * (src/sim/compact.test.ts). THIS suite pins the contract around it: what is
 * reclaimed, where later commits go, what each failure leaves usable, and that
 * a compacted log detects damage to the data it holds.
 */
import { expect, test } from "bun:test";

import { LibreDbError, open, type Database, type FileSystem, type RewriteFile, type WalFile } from "./core.ts";

const utf8 = new TextEncoder();
const text = new TextDecoder();
const PATH = "db";

const set = (db: Database, key: string, value: string): void =>
  db.transact((tx) => tx.set(utf8.encode(key), utf8.encode(value)));
const remove = (db: Database, key: string): void => db.transact((tx) => tx.delete(utf8.encode(key)));

/** Everything the database holds, as text. */
const dump = (db: Database): Record<string, string> =>
  db.transact((tx) =>
    Object.fromEntries(
      [...tx.getRange(new Uint8Array(), Uint8Array.of(0xff))].map(({ key, value }) => [
        text.decode(key),
        text.decode(value),
      ]),
    ),
  );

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

/** One in-memory file; a handle keeps it whatever name it goes by later. */
interface MemoryFile {
  data: number[];
}
type Fault = "append" | "fsync" | "commit before" | "commit after" | "close";

/** An in-memory filesystem whose rewrites can be made to fail at any one step. */
class MemoryFs implements FileSystem {
  readonly files = new Map<string, MemoryFile>();
  readonly faults = new Set<Fault>();
  /** Handles opened and not closed yet, rewrites included. */
  openHandles = 0;
  /** Rewrites that were closed without ever taking the file's place. */
  discarded = 0;
  /** Calls that reached a file, rewrites included. */
  calls = 0;

  open(path: string): WalFile {
    const file = this.files.get(path) ?? { data: [] };
    this.files.set(path, file);
    return this.handle(path, file, (step) => {
      if (step === "close") this.fail(step); // the rest is to fail in a rewrite alone
    });
  }

  bytes(): number[] {
    return (this.files.get(PATH) as MemoryFile).data;
  }

  private fail(step: Fault): void {
    if (this.faults.has(step)) throw new Error(`injected: ${step}`);
  }

  private rewrite(path: string): RewriteFile {
    this.calls++;
    const file: MemoryFile = { data: [] };
    const fail = (step: Fault): void => this.fail(step);
    const handle = this.handle(path, file, fail);
    let committed = false;
    return {
      ...handle,
      commit: () => {
        this.calls++;
        fail("commit before");
        this.files.set(path, file);
        committed = true;
        fail("commit after");
      },
      close: () => {
        handle.close();
        if (!committed) this.discarded++;
      },
    };
  }

  private handle(path: string, file: MemoryFile, fail: (step: Fault) => void): WalFile {
    this.openHandles++;
    return {
      size: () => {
        this.calls++;
        return file.data.length;
      },
      read: (offset, length) => {
        this.calls++;
        return Uint8Array.from(file.data.slice(offset, offset + length));
      },
      append: (b) => {
        this.calls++;
        fail("append");
        for (const byte of b) file.data.push(byte);
      },
      fsync: () => {
        this.calls++;
        fail("fsync");
      },
      truncate: (length) => {
        this.calls++;
        file.data.length = length;
      },
      close: () => {
        this.calls++;
        this.openHandles--;
        fail("close");
      },
      rewrite: () => this.rewrite(path),
    };
  }
}

/** A database with one live key written many times over, one untouched, and one deleted. */
function worn(): { fs: MemoryFs; db: Database; state: Record<string, string> } {
  const fs = new MemoryFs();
  const db = open({ path: PATH, fs });
  set(db, "keep", "as it is");
  for (let i = 0; i < 50; i++) set(db, "counter", String(i));
  set(db, "gone", "a value nobody can read any more");
  remove(db, "gone");
  return { fs, db, state: { counter: "49", keep: "as it is" } };
}

// --- what it reclaims, and what it keeps ---

test("compact() drops overwritten values and deleted keys, and reopening finds the same state", () => {
  const { fs, db, state } = worn();
  const before = fs.bytes().length;
  db.compact();
  expect(dump(db)).toEqual(state);
  expect(fs.bytes().length).toBeLessThan(before / 10);
  expect(text.decode(Uint8Array.from(fs.bytes()))).not.toContain("nobody can read");
  db.close();
  expect(dump(open({ path: PATH, fs }))).toEqual(state);
});

test("commits made after compact() land in the new log", () => {
  const { fs, db, state } = worn();
  db.compact();
  set(db, "counter", "50");
  set(db, "later", "x");
  db.close();
  expect(dump(open({ path: PATH, fs }))).toEqual({ ...state, counter: "50", later: "x" });
  expect(fs.openHandles).toBe(1); // the reopened one: neither the old log's nor the rewrite's leaked
});

test("compacting a compacted log changes nothing", () => {
  const { fs, db } = worn();
  db.compact();
  const once = [...fs.bytes()];
  db.compact();
  expect(fs.bytes()).toEqual(once);
});

test("an empty database compacts to one that opens empty and takes commits", () => {
  for (const emptied of [false, true]) {
    const fs = new MemoryFs();
    const db = open({ path: PATH, fs });
    if (emptied) {
      set(db, "k", "v");
      remove(db, "k");
    }
    db.compact();
    expect(dump(db)).toEqual({});
    set(db, "first", "1");
    expect(dump(open({ path: PATH, fs }))).toEqual({ first: "1" });
  }
});

test("a headerless v0.1.x database comes out in the current format", () => {
  // One v0.1.x record, spelled out: [length][crc32 of the payload][payload], the payload setting "k" to "v".
  const legacy = [0, 0, 0, 11, 0xce, 0x30, 0x7f, 0x49, 1, 0, 0, 0, 1, 0x6b, 0, 0, 0, 1, 0x76];
  const fs = new MemoryFs();
  fs.files.set(PATH, { data: [...legacy] });
  const db = open({ path: PATH, fs });
  expect(dump(db)).toEqual({ k: "v" });
  db.compact();
  expect(text.decode(Uint8Array.from(fs.bytes().slice(0, 4)))).toBe("LRDB");
  set(db, "after", "1"); // framed like the rest of the new file, not like the old one
  expect(dump(open({ path: PATH, fs }))).toEqual({ k: "v", after: "1" });
});

// --- damage to a compacted log ---

test("no damaged byte in a compacted log ever loses data without a word", () => {
  // Damage to the last record reads as a torn append and is dropped. That is right for a log's last commit, which a
  // crash can cut short, but no crash can cut a compacted log: what it holds was whole before the path named it.
  const { fs, db, state } = worn();
  db.compact();
  db.close();
  const intact = [...fs.bytes()];
  for (let at = 0; at < intact.length; at++) {
    fs.files.set(PATH, { data: intact.map((byte, i) => (i === at ? byte ^ 0xff : byte)) });
    let opened: Database | undefined;
    try {
      opened = open({ path: PATH, fs });
    } catch (error) {
      expect(error).toBeInstanceOf(LibreDbError); // refused, which names the damage and leaves the file alone
    }
    if (opened !== undefined) expect(dump(opened)).toEqual(state);
  }
});

// --- where there is nothing to compact, or no way to ---

test("an in-memory database has no log to rewrite: compact() is a no-op", () => {
  const db = open();
  set(db, "k", "v");
  db.compact();
  expect(dump(db)).toEqual({ k: "v" });
});

test("compact() on a filesystem that cannot replace a file is INVALID_ARGUMENT and the database goes on", () => {
  const files = new MemoryFs();
  const fs: FileSystem = {
    open(path) {
      const { rewrite: _, ...file } = files.open(path);
      return file;
    },
  };
  const db = open({ path: PATH, fs });
  set(db, "k", "v");
  expect(errorFrom(() => db.compact()).code).toBe("INVALID_ARGUMENT");
  set(db, "k", "w");
  expect(dump(open({ path: PATH, fs }))).toEqual({ k: "w" });
});

test("compact() is refused on a closed database and inside a transaction", () => {
  const { db, state } = worn();
  expect(errorFrom(() => db.transact(() => db.compact())).code).toBe("NESTED_TRANSACTION");
  expect(dump(db)).toEqual(state); // the refusal aborted that transaction and nothing else
  db.close();
  expect(errorFrom(() => db.compact()).code).toBe("CLOSED");
});

// --- failures ---

test("failing to write the new log surfaces the error, and the database goes on with the old one", () => {
  for (const fault of ["append", "fsync"] as const) {
    const { fs, db, state } = worn();
    const before = [...fs.bytes()];
    fs.faults.add(fault);
    expect(() => db.compact()).toThrow(`injected: ${fault}`);
    fs.faults.add("close"); // a rewrite that cannot be discarded either still surfaces why it failed
    expect(() => db.compact()).toThrow(`injected: ${fault}`);
    expect(fs.bytes()).toEqual(before);
    expect(fs.openHandles).toBe(1);

    fs.faults.clear();
    expect(dump(db)).toEqual(state); // not latched
    set(db, "later", "x");
    db.compact(); // the cause is gone: it works now
    db.close();
    expect(dump(open({ path: PATH, fs }))).toEqual({ ...state, later: "x" });
  }
});

test("failing to put the new log in place latches the database, and reopening finds every commit", () => {
  // Whether the path names the old log or the new one is unknown at that point. Both hold every commit so far, but a
  // further one could go to the log the path does not name, so there is none until reopening settles which it is. What
  // they hold is in memory as well, so it can be read.
  for (const fault of ["close", "commit before", "commit after"] as const) {
    const { fs, db, state } = worn();
    fs.faults.add(fault);
    const error = errorFrom(() => db.compact());
    expect(error.code).toBe("FAILED");
    expect((error.cause as Error).message).toBe(`injected: ${fault}`);
    fs.faults.clear();
    const { calls } = fs;
    expect(dump(db)).toEqual(state);
    expectRefused(() => set(db, "k", "v"), error);
    expectRefused(() => remove(db, "keep"), error);
    expectRefused(() => db.compact(), error);
    expect(dump(db)).toEqual(state);
    expect(fs.calls).toBe(calls);
    db.close();
    expect(fs.openHandles).toBe(0);
    expect(fs.discarded).toBe(fault === "commit after" ? 0 : 1); // never the file the path names

    const reopened = open({ path: PATH, fs });
    expect(dump(reopened)).toEqual(state);
    set(reopened, "k", "v");
    expect(dump(open({ path: PATH, fs }))).toEqual({ ...state, k: "v" });
  }
});
