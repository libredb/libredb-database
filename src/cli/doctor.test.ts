/**
 * doctor.test.ts: what `libredb doctor` says of a file and its lock.
 *
 * The texts are the product here, so they are compared whole. The sizes in them are
 * worked out by hand: a v1 file is a header of 8 bytes and records of 12 bytes, 9 more
 * for a set, and its key and value; compact() ends the file with an empty record.
 *
 * What looks wrong is looked at again after a pause. Here nobody waits: the pause is a
 * step of the test, in which a writer gets on, or nothing does.
 */
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";

import { afterEach, expect, test } from "bun:test";

import { containerOf, LOCK_SENTINEL, startOf } from "../adapter/node-fs.ts";
import { type Database, doc, type FileSystem, kv, open, table } from "../index.ts";
import { diagnose as diagnoseWith, type Diagnosis } from "./doctor.ts";
import { readonlyFileSystem } from "./readonly-fs.ts";

const dirs: string[] = [];

/** A path in a new directory, by its real name, which is how a leftover beside it is reported. */
const tempPath = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "libredb-doctor-")));
  dirs.push(dir);
  return join(dir, "db");
};
const fileOf = (contents: string | Uint8Array): string => {
  const path = tempPath();
  writeFileSync(path, contents);
  return path;
};

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

/** Diagnose while nobody writes. */
const diagnose = (path: string, fs?: FileSystem): Diagnosis => diagnoseWith(path, fs, () => {});

/** Diagnose with `step`, given its number from 1, in place of each pause. */
const during = (path: string, step: (nth: number) => void): Diagnosis & { looks: number; pauses: number } => {
  let [looks, pauses] = [0, 0];
  const fs: FileSystem = {
    open(name) {
      looks++;
      return readonlyFileSystem().open(name);
    },
  };
  const said = diagnoseWith(path, fs, () => step(++pauses));
  return { ...said, looks, pauses };
};

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Commit each of `sets`, "key=value", in a transaction of its own. */
const commit = (path: string, ...sets: string[]): void => {
  const db = open({ path });
  for (const set of sets) {
    const [key = "", value = ""] = set.split("=");
    db.transact((tx) => tx.set(bytes(key), bytes(value)));
  }
  db.close();
};

/** 125 bytes with two keys: a header (8), user:1 twice (30 and 32), user:2 (32) and an entry of the catalog (23), whose key
 * is not the user's. Compacted 107: the first record goes, and an empty one (12) comes. */
const healthy = (): string => {
  const path = tempPath();
  commit(path, "user:1=Ada", "user:1=Grace", "user:2=Linus", "\u0000x=");
  return path;
};
const HEALTHY = [
  "  integrity:  ok, 2 keys",
  "  torn tail:  none",
  "  indexes:    none",
  "  dead bytes: 18, which db.compact() frees",
  "  lock:       not held",
] as const;

/** One commit as v0.1.x wrote it: the length and the checksum of its payload, which sets a key. */
const legacyRecord = (key: string, value: string): Buffer => {
  const payload = Buffer.concat([Buffer.of(1), u32(key.length), bytes(key), u32(value.length), bytes(value)]);
  return Buffer.concat([u32(payload.length), u32(crc32(payload)), payload]);
};
const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
};
/** 148 bytes: one key, set twice to 56 bytes (74 each). Compacted 98. The length of a payload, 66, is the last byte of the
 * magic in its place: some of the magic is there, and it is no v1 file. */
const legacy = (): string =>
  fileOf(Buffer.concat([legacyRecord("k", "a".repeat(56)), legacyRecord("k", "b".repeat(56))]));

const DEAD_PID = 4194304; // above every default Linux pid_max
const lockOf = (pid: number, host = hostname(), ...more: string[]): string =>
  `${[LOCK_SENTINEL, pid, host, "nonce", ...more].join("\n")}\n`;
const held = (): string => lockOf(process.pid);
const IS_HELD = `  lock:       held by pid ${process.pid}, which is running`;
/** The same when something is wrong with the file. */
const IS_NEEDED =
  `${IS_HELD}: if it had the file open before this happened, what the file held then is still in its memory, ` +
  "so do not stop it; copy the file and any leftover elsewhere, then let it call db.compact(), " +
  "which writes a whole file or says why it cannot";

/** The same of a holder that cannot be asked. */
const MAY_BE_NEEDED =
  "  lock:       held by pid 7 on another host (some-other-host), which cannot be checked from here: " +
  "copy the file and any leftover elsewhere first; if it is gone, a write command with --force then removes the lock; " +
  "if it runs and had the file open before this happened, what the file held then is still in its memory, " +
  "so do not stop it, but let it then call db.compact(), which writes a whole file or says why it cannot";

/** What follows is about pids, boots and containers as Linux has them. */
const onLinux = test.if(startOf(process.pid) !== "");
// Windows lets no file take the place of an open one.
const onPosix = test.skipIf(process.platform === "win32");

// --- the file ---

test("a healthy v1 database", () => {
  const path = healthy();
  expect(diagnose(path)).toEqual({ lines: [`${path}  125 bytes  format v1`, ...HEALTHY], code: 0 });
});

test("a healthy headerless v0.1.x database", () => {
  const path = legacy();
  expect(diagnose(path)).toEqual({
    lines: [
      `${path}  148 bytes  format v0.1.x; db.compact() turns it into v1, ` +
        "which libredb 0.1.3 and older cut to nothing when they open it",
      "  integrity:  ok, 1 keys",
      "  torn tail:  none",
      "  indexes:    none",
      "  dead bytes: 50",
      "  lock:       not held",
    ],
    code: 0,
  });
});

// --- the indexes ---

/** A database with an index on a collection and a unique one on a table, after what `change` does to it. */
const indexed = (change: (db: Database) => void = () => {}): string => {
  const path = tempPath();
  const db = open({ path });
  doc(db, "c").put("1", { v: "a" });
  doc(db, "c").createIndex("v");
  const people = table(db, "t", { primaryKey: "id", columns: { id: "string", email: "string" } });
  people.insert({ id: "1", email: "ada@x.io" });
  people.createIndex("email", { unique: true });
  change(db);
  db.close();
  return path;
};
const indexLines = ({ lines, code }: Diagnosis): [string[], number] => [
  lines.filter((line) => line.startsWith("  indexes:    ")).map((line) => line.slice(14)),
  code,
];
const stale = (index: string, call: string): string =>
  `the index on ${index} does not agree with its documents, ` +
  `which kv, transact(), the CLI, an older version or a new column can cause; ${call} builds it again`;
const STALE_C = stale('"v" of "c"', 'createIndex("v")');
const STALE_T = stale('"email" of "t"', 'createIndex("email", { unique: true })');

test("indexes that agree with their documents are counted", () => {
  expect(indexLines(diagnose(indexed()))).toEqual([["2, in step with the documents"], 0]);
});

test("an index that does not agree with its documents, one line for each", () => {
  const one = indexed((db) => kv(db).set("c:1", '{"v":"b"}'));
  expect(indexLines(diagnose(one))).toEqual([[STALE_C], 1]);
  const both = indexed((db) => ["c:1", "t:1"].map((key) => kv(db).delete(key)));
  expect(indexLines(diagnose(both))).toEqual([[STALE_C, STALE_T], 1]);
});

test("an index on a field whose name begins with $, where a predicate has its operators", () => {
  const add = (db: Database): void => void doc(db, "c").createIndex("$id");
  expect(indexLines(diagnose(indexed(add)))).toEqual([["3, in step with the documents"], 0]);
  const behind = indexed((db) => {
    add(db);
    kv(db).set("c:1", '{"v":"a","$id":7}');
  });
  expect(indexLines(diagnose(behind))).toEqual([[stale('"$id" of "c"', 'createIndex("$id")')], 1]);
});

test("a document under an index that cannot be read, and a catalog that cannot", () => {
  const words = (text: string): string => {
    try {
      return JSON.parse(text) as never;
    } catch (error) {
      return (error as Error).message;
    }
  };
  const document = indexed((db) => kv(db).set("c:2", "no JSON"));
  expect(indexLines(diagnose(document))).toEqual([[`"c", which has an index, cannot be read: ${words("no JSON")}`], 1]);
  const registry = indexed((db) => kv(db).set("\u0000libredb:catalog:c", "{"));
  expect(indexLines(diagnose(registry))).toEqual([[`the catalog cannot be read: ${words("{")}`], 1]);
});

test("whoever does what the line of an index says, and nothing else, loses nothing", () => {
  const change = (db: Database): void => void kv(db).set("c:1", '{"v":"b"}');
  const repair = (path: string): void => {
    const db = open({ path });
    doc(db, "c").createIndex("v");
    db.close();
  };

  // A tail is cut off by the first open that can write. So the copy comes first.
  const torn = indexed(change);
  const half = Buffer.of(0, 0, 0, 30, 1, 2, 3);
  appendFileSync(torn, half);
  expect(indexLines(diagnose(torn))).toEqual([[`copy the file first; ${STALE_C}`], 1]);
  copyFileSync(torn, `${torn}-copy`);
  repair(torn);
  expect(readFileSync(`${torn}-copy`).includes(half)).toBe(true);
  expect(readFileSync(torn).includes(half)).toBe(false);
  expect(indexLines(diagnose(torn))).toEqual([["2, in step with the documents"], 0]);

  // Nothing but db.compact() deletes the file of a compaction.
  const beside = indexed(change);
  writeFileSync(`${beside}.libredb-compact`, "half of it");
  expect(indexLines(diagnose(beside))).toEqual([[STALE_C], 1]);
  repair(beside);
  expect(readFileSync(`${beside}.libredb-compact`, "latin1")).toBe("half of it");
  expect(indexLines(diagnose(beside))).toEqual([["2, in step with the documents"], 1]);
});

// --- files that are not whole ---

const EMPTY =
  "  integrity:  empty: a new database that nothing was written to, or one that was emptied; if it held data, " +
  "restore a backup, but only when no running application still has it";

test("an empty file", () => {
  const path = fileOf("");
  expect(diagnose(path)).toEqual({ lines: [`${path}  0 bytes`, EMPTY, "  lock:       not held"], code: 1 });
});

test("a key counts whatever bytes it has, unless it is the catalog's", () => {
  // A decoder that drops a leading U+FEFF, which is text here, would take the first one for the catalog's.
  const path = tempPath();
  commit(path, "\ufeff\u0000x=", "\u0000x=");
  const db = open({ path });
  db.transact((tx) => tx.set(Uint8Array.of(0xff, 0xfe), bytes("")));
  db.close();
  expect(diagnose(path).lines[1]).toBe("  integrity:  ok, 2 keys");
});

const TAIL =
  "from byte 125 on: everything behind the last commit that can be read, cut short or damaged; " +
  "the next writable open cuts it off, so copy the file first";

test("a torn tail after a crash", () => {
  const path = healthy();
  appendFileSync(path, Uint8Array.of(0, 0, 0, 30, 1, 2, 3));
  expect(diagnose(path)).toEqual({
    lines: [
      `${path}  132 bytes  format v1`,
      HEALTHY[0],
      `  torn tail:  7 bytes ${TAIL}`,
      "  indexes:    none",
      "  dead bytes: 18",
      HEALTHY[4],
    ],
    code: 1,
  });
});

test("zeros at the end of the file", () => {
  // The disk had the new size when the power went, and not the bytes.
  const path = healthy();
  appendFileSync(path, new Uint8Array(100));
  expect(diagnose(path)).toEqual({
    lines: [
      `${path}  225 bytes  format v1`,
      HEALTHY[0],
      `  torn tail:  100 bytes ${TAIL}`,
      "  indexes:    none",
      "  dead bytes: 18",
      HEALTHY[4],
    ],
    code: 1,
  });
});

/** `healthy()` with one byte of the first record's value turned. */
const damaged = (): string => {
  const path = healthy();
  const contents = readFileSync(path);
  contents.writeUInt8(contents.readUInt8(37) ^ 1, 37);
  writeFileSync(path, contents);
  return path;
};
const DAMAGED =
  "  integrity:  damaged; every open refuses it and leaves it as it is, so work on a copy, " +
  "and restore a backup only when no running application still has the data " +
  "(CORRUPT_WAL: corrupt WAL record at offset 8 with intact data after it; refusing to open)";

test("damage in front of intact data", () => {
  const path = damaged();
  expect(diagnose(path)).toEqual({ lines: [`${path}  125 bytes`, DAMAGED, "  lock:       not held"], code: 2 });
});

test("a file that is no database", () => {
  const path = fileOf("a letter to a friend");
  expect(diagnose(path)).toEqual({
    lines: [
      `${path}  20 bytes`,
      "  integrity:  not a libredb database, or one whose beginning is damaged; every open leaves it as it is " +
        "(NOT_A_DATABASE: file is not a libredb database; refusing to touch it)",
      "  lock:       not held",
    ],
    code: 2,
  });
});

test("a newer version", () => {
  const path = fileOf(Uint8Array.of(0x4c, 0x52, 0x44, 0x42, 0, 2, 0, 0));
  expect(diagnose(path)).toEqual({
    lines: [
      `${path}  8 bytes`,
      "  integrity:  written by a newer libredb, damaged at its beginning, or taken out of a browser during a compaction; " +
        "this version does not open it " +
        "(UNSUPPORTED_VERSION: database format version 2 is newer than this library supports (1))",
      "  lock:       not held",
    ],
    code: 2,
  });
});

test("a file shorter than the header", () => {
  const path = fileOf("LRDB");
  expect(diagnose(path)).toEqual({
    lines: [
      `${path}  4 bytes`,
      "  integrity:  not a libredb database, or one whose beginning is damaged; every open leaves it as it is " +
        "(NOT_A_DATABASE: file is too short to be a libredb database; refusing to touch it)",
      "  lock:       not held",
    ],
    code: 2,
  });
});

test("a read that comes back short", () => {
  const path = healthy();
  const fs: FileSystem = {
    open(name) {
      const file = readonlyFileSystem().open(name);
      return { ...file, read: (offset, length) => file.read(offset, Math.min(length, 50)) };
    },
  };
  expect(diagnose(path, fs)).toEqual({
    lines: [
      `${path}  125 bytes`,
      "  integrity:  could not be read to its end, which says nothing about the data; look at the disk and try again, " +
        "but do not stop a running application, which may still have the data " +
        "(INCOMPLETE_READ: WAL read returned 50 of 125 bytes at offset 0)",
      "  lock:       not held",
    ],
    code: 2,
  });
});

test("a disk that fails is no diagnosis, and the application is not to be stopped", () => {
  const path = healthy();
  const failure = Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
  const fs: FileSystem = {
    open: (name) => ({
      ...readonlyFileSystem().open(name),
      read() {
        throw failure;
      },
    }),
  };
  expect(() => diagnose(path, fs)).toThrow(
    `${path} could not be read to its end, which says nothing about the data; look at the disk and try again, ` +
      "but do not stop a running application, which may still have the data (EIO: i/o error, read)",
  );
});

/** A filesystem whose `nth` look at the file, from 1, fails if `fails` says so. */
const failing = (fails: (nth: number) => boolean): FileSystem => {
  let looks = 0;
  return {
    open(path) {
      if (fails(++looks)) throw new Error("ENOENT: no such file or directory, realpath");
      return readonlyFileSystem().open(path);
    },
  };
};

test("an error that is gone at the next look leaves no trace, and one that stays is no diagnosis", () => {
  const path = healthy();
  expect(
    diagnose(
      path,
      failing((nth) => nth === 1),
    ),
  ).toEqual({
    lines: [`${path}  125 bytes  format v1`, ...HEALTHY],
    code: 0,
  });
  expect(() =>
    diagnose(
      path,
      failing(() => true),
    ),
  ).toThrow(/^ENOENT/);
});

test("two errors are the same doubt only when they say the same", () => {
  const path = healthy();
  let looks = 0;
  const fs: FileSystem = {
    open(name) {
      if (++looks > 2) return readonlyFileSystem().open(name);
      throw new Error(`error ${looks}`);
    },
  };
  expect(diagnose(path, fs).code).toBe(0);
  expect(looks).toBe(3);
});

test("an error beside the file is looked at again as well", () => {
  // A folder in the lock's place cannot be read, and is gone by the next look.
  const path = healthy();
  mkdirSync(`${path}.lock`);
  expect(during(path, () => rmdirSync(`${path}.lock`))).toEqual({
    lines: [`${path}  125 bytes  format v1`, ...HEALTHY],
    code: 0,
    looks: 1,
    pauses: 1,
  });
  mkdirSync(`${path}.lock`);
  expect(() => diagnose(path)).toThrow(/^E[A-Z]+: /);
});

// --- the lock ---

/** What the report on a healthy file with this lock ends in, and its code. */
const withLock = (lock: string | undefined): [text: string | undefined, code: number] => {
  const path = healthy();
  if (lock !== undefined) writeFileSync(`${path}.lock`, lock);
  const { lines, code } = diagnose(path);
  expect(lines.slice(0, -1)).toEqual([`${path}  125 bytes  format v1`, ...HEALTHY.slice(0, 4)]);
  return [lines.at(-1), code];
};

test("each state of the lock has its line and its code", () => {
  expect(withLock(undefined)).toEqual(["  lock:       not held", 0]);
  expect(withLock(held())).toEqual([IS_HELD, 0]);
  expect(withLock(lockOf(DEAD_PID))).toEqual([
    "  lock:       stale: pid 4194304, which held it, is gone; the next writable open removes it",
    1,
  ]);
  expect(withLock(lockOf(7, "some-other-host"))).toEqual([
    "  lock:       held by pid 7 on another host (some-other-host), which cannot be checked from here; " +
      "if it is gone, a write command with --force removes the lock",
    1,
  ]);
  expect(withLock("")).toEqual([
    "  lock:       names no holder; if nothing has the file open, a write command with --force removes it",
    1,
  ]);
  expect(withLock("somebody's own text")).toEqual([
    "  lock:       the file in its place is not a libredb lock, and keeps every writable open out until you move it",
    1,
  ]);
});

onLinux("a holder of another run or another container has its line as well", () => {
  const [machine = ""] = containerOf().split(" ");
  expect(withLock(lockOf(process.pid, hostname(), "an-earlier-boot 1", containerOf()))).toEqual([
    `  lock:       stale: pid ${process.pid}, which held it, is another process by now; the next writable open removes it`,
    1,
  ]);
  expect(withLock(lockOf(7, hostname(), "an-earlier-boot 1", `${machine} pid:[1]`))).toEqual([
    "  lock:       stale: pid 7, which held it, ran before the machine was started again; the next writable open removes it",
    1,
  ]);
  expect(withLock(lockOf(7, hostname(), "", "pods/359048b2-5366/containers/studio"))).toEqual([
    "  lock:       held by pid 7 in another container, which cannot be checked from here; " +
      "if it is gone, a write command with --force removes the lock",
    1,
  ]);
});

test("a torn tail that stays is no commit at work, whatever the lock says", () => {
  for (const lock of [held(), lockOf(7, "some-other-host"), "", lockOf(DEAD_PID), "somebody's own text"]) {
    const path = healthy();
    appendFileSync(path, Uint8Array.of(0, 0, 0, 30, 1, 2, 3));
    writeFileSync(`${path}.lock`, lock);
    const said = diagnose(path);
    expect(said.lines[2]).toBe(`  torn tail:  7 bytes ${TAIL}`);
    expect(said.code).toBe(1);
  }
});

test("the lock of a file with something wrong names the way out that a running holder has", () => {
  const torn = (): string => {
    const path = healthy();
    truncateSync(path, 120);
    return path;
  };
  for (const make of [damaged, () => fileOf(""), torn]) {
    for (const [lock, says] of [
      [held(), IS_NEEDED],
      [lockOf(7, "some-other-host"), MAY_BE_NEEDED],
    ] as const) {
      const path = make();
      writeFileSync(`${path}.lock`, lock);
      expect(diagnose(path).lines.at(-1)).toBe(says);
    }
  }
});

// --- what a compaction left ---

/** What the report says of a file of 10 bytes beside the database, and its code. */
const withLeftover = (path: string, lock?: string): [text: string | undefined, code: number] => {
  writeFileSync(`${path}.libredb-compact`, "half of it");
  if (lock !== undefined) writeFileSync(`${path}.lock`, lock);
  const { lines, code } = diagnose(path);
  return [lines.at(-1)?.replace(`${path}.libredb-compact`, "<beside>"), code];
};

test("the file of a compaction beside a whole database", () => {
  // An open that cut a damaged end off leaves a whole file too, with fewer commits.
  const keep =
    "if something is missing from the database it may be in there, " +
    "so copy it elsewhere before the next db.compact(), which deletes it, and run doctor on the copy";
  const deletable =
    "  leftover:   <beside>, 10 bytes, of a compaction that a crash cut short; " +
    `${keep}; if nothing is missing, you can delete it`;
  const underWay =
    "  leftover:   <beside>, 10 bytes, of a compaction that is under way, or that a crash cut short; " +
    `leave it while the lock is held; ${keep}`;
  expect(withLeftover(healthy())).toEqual([deletable, 1]);
  expect(withLeftover(healthy(), lockOf(DEAD_PID))).toEqual([deletable, 1]);
  expect(withLeftover(healthy(), "somebody's own text")).toEqual([deletable, 1]);
  expect(withLeftover(healthy(), held())).toEqual([underWay, 0]);
  expect(withLeftover(healthy(), "")).toEqual([underWay, 1]); // by the lock
  expect(withLeftover(healthy(), lockOf(7, "some-other-host"))).toEqual([underWay, 1]);
});

test("the file of a compaction may be the last whole copy when something is wrong with the database", () => {
  const keep =
    "  leftover:   <beside>, 10 bytes, of a compaction; " +
    "it may hold what the database has lost, and db.compact() deletes it, so copy it elsewhere first, " +
    "and run doctor on the copy";
  const torn = (): string => {
    const path = healthy();
    truncateSync(path, 120);
    return path;
  };
  for (const lock of [undefined, lockOf(DEAD_PID), held()]) {
    expect(withLeftover(damaged(), lock)).toEqual([keep, 2]);
    expect(withLeftover(fileOf(""), lock)).toEqual([keep, 1]);
    expect(withLeftover(torn(), lock)).toEqual([keep, 1]);
  }
});

test("dead bytes are what a real compact() frees", () => {
  const thousand = tempPath();
  const db = open({ path: thousand });
  db.transact((tx) => {
    for (let i = 0; i < 1000; i++) tx.set(bytes(`k${i}`), bytes("v"));
  });
  db.close();
  const none = "  dead bytes: none that db.compact() could free";
  const old = legacy();
  for (const path of [healthy(), old, thousand]) {
    const said = diagnose(path).lines[4];
    const before = statSync(path).size;
    const real = open({ path });
    real.compact();
    real.close();
    const freed = before - statSync(path).size;
    // In one transaction the thousand share a header. compact() gives each its own, so the file grows.
    expect(freed > 0).toBe(path !== thousand);
    expect(said).toBe(freed > 0 ? `  dead bytes: ${freed}${path === old ? "" : ", which db.compact() frees"}` : none);
    expect(diagnose(path).lines[4]).toBe(none);
  }
});

// --- beside a writer at work ---

/** `healthy()` before its last commit, and that commit, of 24 bytes, in two halves. */
const halfWritten = (): { path: string; half: Uint8Array; rest: Uint8Array } => {
  const path = healthy();
  commit(path, "new=");
  const contents = readFileSync(path);
  writeFileSync(path, contents.subarray(0, 125));
  return { path, half: contents.subarray(125, 140), rest: contents.subarray(140) };
};

test("a healthy database is read once and without a pause", () => {
  const path = healthy();
  const still = (): never => {
    throw new Error("a pause");
  };
  const whole = { lines: [`${path}  125 bytes  format v1`, ...HEALTHY], code: 0 as const, looks: 1, pauses: 0 };
  expect(during(path, still)).toEqual(whole);
  writeFileSync(`${path}.lock`, held());
  writeFileSync(`${path}.libredb-compact`, "half of it"); // being written, by whoever has the lock
  expect(during(path, still)).toMatchObject({ code: 0, looks: 1, pauses: 0 });
});

test("only what looks wrong is looked at again", () => {
  const lock = healthy();
  writeFileSync(`${lock}.lock`, lockOf(DEAD_PID));
  expect(during(lock, () => {})).toMatchObject({ code: 1, looks: 1, pauses: 1 });
  const leftover = healthy();
  writeFileSync(`${leftover}.libredb-compact`, "half of it");
  expect(during(leftover, () => {})).toMatchObject({ code: 1, looks: 1, pauses: 1 });
  for (const wrong of [damaged(), fileOf("")]) {
    expect(during(wrong, () => {})).toMatchObject({ looks: 2, pauses: 1 });
  }
});

const WHOLE_BY_NOW = ["  integrity:  ok, 3 keys", ...HEALTHY.slice(1, 4)];

test("a commit that is finished in the pause is no damage", () => {
  const { path, half, rest } = halfWritten();
  appendFileSync(path, half);
  writeFileSync(`${path}.lock`, held());
  expect(during(path, () => appendFileSync(path, rest))).toEqual({
    lines: [`${path}  149 bytes  format v1`, ...WHOLE_BY_NOW, IS_HELD],
    code: 0,
    looks: 2,
    pauses: 1,
  });
});

/** Diagnose a file that ends in half a commit at each look, each time another one, under this lock. */
const alwaysHalf = (lock: string | undefined): ReturnType<typeof during> & { path: string } => {
  const { path, half, rest } = halfWritten();
  appendFileSync(path, half);
  if (lock !== undefined) writeFileSync(`${path}.lock`, lock);
  return { path, ...during(path, (nth) => void (nth < 5 && appendFileSync(path, Buffer.concat([rest, half])))) };
};

test("another half commit at each look is being written by whoever may have the lock", () => {
  // Four whole ones of 24 bytes by the last look, behind the 125.
  const tail = "  torn tail:  15 bytes from byte 221 on, a commit that is being written";
  const { path, ...said } = alwaysHalf(held());
  expect(said).toEqual({
    lines: [
      `${path}  236 bytes  format v1`,
      "  integrity:  ok, 3 keys",
      tail,
      "  indexes:    none",
      "  dead bytes: 90, which db.compact() frees", // 72 more: three of the four are overwritten
      IS_HELD,
    ],
    code: 0,
    looks: 5,
    pauses: 4,
  });
  for (const lock of ["", lockOf(7, "some-other-host")]) {
    const other = alwaysHalf(lock);
    expect(other.lines[2]).toBe(tail);
    expect(other.code).toBe(1); // by the lock
  }
});

/** The verdict on a tail of `bytes` that began at byte `from` at every look. */
const changing = (bytes: number, from: number): string =>
  `  torn tail:  ${bytes} bytes from byte ${from} on, and changing: a commit that is very large or fails again and ` +
  "again, or damage with later commits behind it; copy the file before the next writable open, and ask again when nothing is being written";

test("a tail that begins at the same byte at every look is reported: damage behind which commits land looks so", () => {
  // A large commit does as well, piece by piece. Nothing but its end tells the two apart.
  for (const [lock, holder] of [
    [held(), IS_NEEDED],
    [lockOf(7, "some-other-host"), MAY_BE_NEEDED],
    [
      "",
      "  lock:       names no holder; copy the file and any leftover elsewhere first; if nothing has the file open, " +
        "a write command with --force then removes it",
    ],
  ] as const) {
    const { path, half } = halfWritten();
    appendFileSync(path, half.subarray(0, 5));
    writeFileSync(`${path}.lock`, lock);
    expect(during(path, (nth) => appendFileSync(path, half.subarray(4 + nth, 5 + nth)))).toEqual({
      lines: [
        `${path}  134 bytes  format v1`,
        HEALTHY[0],
        changing(9, 125),
        "  indexes:    none",
        "  dead bytes: 18",
        holder,
      ],
      code: 1,
      looks: 5,
      pauses: expect.any(Number),
    });
  }
});

test("--force, db.compact() and a backup are named with the copy, or with when not to", () => {
  const { path: torn, half } = halfWritten();
  const old = Buffer.concat([legacyRecord("k", "a"), legacyRecord("k", "b").subarray(0, 9)]); // nothing dead
  const files: [what: string, contents: Uint8Array, step: (path: string, nth: number) => void][] = [
    ["healthy", readFileSync(healthy()), () => {}],
    ["healthy, v0.1.x", readFileSync(legacy()), () => {}],
    ["refusal", readFileSync(damaged()), () => {}],
    ["empty", new Uint8Array(), () => {}],
    ["settled tail", Buffer.concat([readFileSync(torn), half]), () => {}],
    ["settled tail, v0.1.x", old, () => {}],
    [
      "changing tail",
      Buffer.concat([readFileSync(torn), half.subarray(0, 5)]),
      (path, nth) => appendFileSync(path, half.subarray(4 + nth, 5 + nth)),
    ],
  ];
  const locks = [undefined, held(), lockOf(DEAD_PID), lockOf(7, "some-other-host"), "", "somebody's own text"];
  const unsafe = new Set<string>();
  for (const [what, contents, step] of files) {
    const isHealthy = what.startsWith("healthy");
    for (const lock of locks) {
      for (const leftover of [false, true]) {
        if (what === "healthy" && !leftover) continue; // nothing to copy, so the hints are said
        const path = tempPath();
        writeFileSync(path, contents);
        if (lock !== undefined) writeFileSync(`${path}.lock`, lock);
        if (leftover) writeFileSync(`${path}.libredb-compact`, "half of it");
        for (const line of during(path, (nth) => step(path, nth)).lines) {
          const copy = line.search(/copy (the file and any leftover|it) elsewhere/);
          // On a healthy file --force costs nothing: there is no tail to cut off.
          const asks = line.search(isHealthy ? /call db\.compact\(\)/ : /--force|call db\.compact\(\)/);
          const isSafe =
            (asks === -1 || (copy !== -1 && copy < asks)) &&
            (!line.includes("backup") || line.includes("only when no running application still has")) &&
            (!line.includes("db.compact()") ||
              asks !== -1 ||
              /^ {2}leftover: .*copy it elsewhere/.test(line) ||
              (isHealthy && !leftover && line.includes("which libredb 0.1.3 and older cut to nothing")));
          if (!isSafe) unsafe.add(`${what}: ${line.replaceAll(path, "<path>")}`);
        }
      }
    }
  }
  expect([...unsafe]).toEqual([]);
});

test("one move is enough: behind damage the first byte of the tail never moves", () => {
  // A small commit that is finished in the first pause, and a large one after it.
  const { path, half, rest } = halfWritten();
  appendFileSync(path, half);
  writeFileSync(`${path}.lock`, held());
  const large = (nth: number): Uint8Array => half.subarray(3 + nth, 4 + nth);
  const said = during(path, (nth) =>
    appendFileSync(path, nth === 1 ? Buffer.concat([rest, half.subarray(0, 5)]) : large(nth)),
  );
  expect(said).toMatchObject({ code: 0, looks: 5 });
  expect(said.lines[2]).toBe("  torn tail:  8 bytes from byte 149 on, a commit that is being written");
});

test("even a move at the last look is one", () => {
  const { path, half, rest } = halfWritten();
  appendFileSync(path, half.subarray(0, 5));
  writeFileSync(`${path}.lock`, held());
  const more = (nth: number): Uint8Array =>
    nth < 4 ? half.subarray(4 + nth, 5 + nth) : Buffer.concat([half.subarray(8), rest, half]);
  const said = during(path, (nth) => appendFileSync(path, more(nth)));
  expect(said).toMatchObject({ code: 0, looks: 5 });
  expect(said.lines[2]).toBe("  torn tail:  15 bytes from byte 149 on, a commit that is being written");
});

test("a v0.1.x file with a damaged length, behind which the application goes on, is not fine", () => {
  // The length has no checksum there. It promises more than the file holds, now and after any commit to come.
  const records = ["a", "b", "c", "d"].map((key) => legacyRecord(key, "v".repeat(56)));
  records[1]?.writeUInt8(1, 0);
  const path = fileOf(Buffer.concat(records)); // of 74 bytes each
  writeFileSync(`${path}.lock`, held());
  const said = during(path, (nth) => appendFileSync(path, legacyRecord(`later ${nth}`, "v")));
  expect(said).toMatchObject({ code: 1, looks: 5 });
  // Three of the first four records, and four later ones of 8 + 9 + 7 + 1.
  expect(said.lines.slice(1, 3)).toEqual(["  integrity:  ok, 1 keys", changing(3 * 74 + 4 * 25, 74)]);
  expect(said.lines.at(-1)).toBe(IS_NEEDED);
});

test("nor is a v1 file that was cut inside a large commit", () => {
  const path = healthy();
  commit(path, `large=${"v".repeat(1000)}`);
  truncateSync(path, 625);
  writeFileSync(`${path}.lock`, held());
  const { rest, half } = halfWritten(); // one commit of 24 bytes
  const said = during(path, () => appendFileSync(path, Buffer.concat([half, rest])));
  expect(said).toMatchObject({ code: 1, looks: 5 });
  expect(said.lines[2]).toBe(changing(500 + 4 * 24, 125));
});

test("a tail whose length also shrinks at the same place is reported as well", () => {
  // A writer whose commit fails is cut off again, and tries it once more.
  const { path, half } = halfWritten();
  const torn = Buffer.concat([readFileSync(path), half]);
  writeFileSync(path, torn);
  writeFileSync(`${path}.lock`, held());
  const said = during(path, (nth) => writeFileSync(path, torn.subarray(0, nth % 2 === 1 ? 134 : 140)));
  expect(said).toMatchObject({ code: 1, looks: 5 });
  expect(said.lines[2]).toBe(changing(15, 125));
});

test("a look that finds no tail does not make two places of one", () => {
  // Cut to nothing for a moment, as by a copy that begins again.
  const { path, half } = halfWritten();
  const torn = Buffer.concat([readFileSync(path), half]);
  writeFileSync(path, torn.subarray(0, 130));
  writeFileSync(`${path}.lock`, held());
  const again = (nth: number): void => writeFileSync(path, nth % 2 === 1 ? "" : torn.subarray(0, 130 + nth));
  expect(during(path, again)).toMatchObject({
    lines: { 2: changing(9, 125) },
    code: 1,
    looks: 5,
  });
});

const NO_VERDICT = "kept changing while it was read, so there is nothing to say; ask again";

test("a file that never holds still gets no verdict when nobody may have the lock", () => {
  for (const lock of [undefined, lockOf(DEAD_PID), "somebody's own text"]) {
    const { path, lines, code, looks } = alwaysHalf(lock);
    expect({ lines, code, looks }).toEqual({ lines: [`${path}  ${NO_VERDICT}`], code: 2, looks: 5 });
  }
});

test("nor does one that is refused each time for another reason, whoever has the lock", () => {
  const path = fileOf("a letter to a friend");
  writeFileSync(`${path}.lock`, held());
  const version = (nth: number): void => writeFileSync(path, Uint8Array.of(0x4c, 0x52, 0x44, 0x42, 0, nth + 1, 0, 0));
  expect(during(path, version)).toEqual({ lines: [`${path}  ${NO_VERDICT}`], code: 2, looks: 5, pauses: 4 });
});

test("a file cut under the read is looked at again", () => {
  // A writer whose commit failed takes it back off the file.
  const path = healthy();
  const contents = readFileSync(path);
  const fs: FileSystem = {
    open(name) {
      const file = readonlyFileSystem().open(name);
      truncateSync(name, 100);
      return file;
    },
  };
  let looks = 0;
  const once: FileSystem = { open: (name) => (++looks === 1 ? fs : readonlyFileSystem()).open(name) };
  expect(diagnoseWith(path, once, () => writeFileSync(path, contents))).toEqual({
    lines: [`${path}  125 bytes  format v1`, ...HEALTHY],
    code: 0,
  });
  expect(looks).toBe(2);
});

test("a lock and a database that were only just created get their contents in the pause", () => {
  const lock = healthy();
  writeFileSync(`${lock}.lock`, "");
  expect(during(lock, () => writeFileSync(`${lock}.lock`, held()))).toEqual({
    lines: [`${lock}  125 bytes  format v1`, ...HEALTHY.slice(0, 4), IS_HELD],
    code: 0,
    looks: 1,
    pauses: 1,
  });
  const database = fileOf("");
  expect(during(database, () => commit(database, "user:1=Ada"))).toMatchObject({ code: 0, looks: 2, pauses: 1 });
});

test("a compaction that ends in the pause has left nothing", () => {
  const path = healthy();
  const beside = `${path}.libredb-compact`;
  writeFileSync(beside, "half of it");
  expect(during(path, () => rmSync(beside))).toMatchObject({ code: 0, lines: { length: 6 } });
  // Nor is one a leftover that grows, by whoever has taken the lock since.
  writeFileSync(beside, "half of it");
  const goesOn = (): void => {
    appendFileSync(beside, "more");
    writeFileSync(`${path}.lock`, held());
  };
  expect(during(path, goesOn)).toMatchObject({ code: 0, pauses: 1 });
});

test("what lies beside the file is in doubt until it is the same twice", () => {
  const lock = healthy();
  writeFileSync(`${lock}.lock`, "");
  const said = during(lock, (nth) => void (nth === 1 && writeFileSync(`${lock}.lock`, lockOf(DEAD_PID))));
  expect(said).toMatchObject({ code: 1, pauses: 2 });
  expect(said.lines.at(-1)).toContain("stale: pid 4194304");
  // Nor are two dead holders, one after the other.
  writeFileSync(`${lock}.lock`, lockOf(DEAD_PID));
  const next = during(lock, (nth) => void (nth === 1 && writeFileSync(`${lock}.lock`, lockOf(DEAD_PID + 1))));
  expect(next).toMatchObject({ code: 1, pauses: 2 });
  expect(next.lines.at(-1)).toContain("stale: pid 4194305");
  const leftover = healthy();
  writeFileSync(`${leftover}.libredb-compact`, "half");
  const grown = during(leftover, (nth) => void (nth === 1 && appendFileSync(`${leftover}.libredb-compact`, " of it")));
  expect(grown).toMatchObject({ code: 1, pauses: 2 });
  expect(grown.lines.at(-1)).toContain(", 10 bytes, ");
});

onPosix("a compaction that takes the place of the file goes unnoticed", () => {
  const path = healthy();
  const compacted = `${path}.new`;
  copyFileSync(path, compacted);
  commit(compacted, "one=", "more=");
  const fs: FileSystem = {
    open(name) {
      const file = readonlyFileSystem().open(name);
      renameSync(compacted, path);
      return file;
    },
  };
  expect(diagnose(path, fs)).toEqual({ lines: [`${path}  125 bytes  format v1`, ...HEALTHY], code: 0 });
});

test("damage behind which a writer goes on is damage", () => {
  const path = damaged();
  expect(during(path, () => appendFileSync(path, "x"))).toEqual({
    lines: [`${path}  126 bytes`, DAMAGED, "  lock:       not held"],
    code: 2,
    looks: 2,
    pauses: 1,
  });
});

// --- nothing is changed ---

test("nothing is written, whatever is wrong", () => {
  const path = healthy();
  appendFileSync(path, "torn");
  writeFileSync(`${path}.lock`, lockOf(DEAD_PID));
  writeFileSync(`${path}.libredb-compact`, "half of it");
  const dir = join(path, "..");
  const everything = (): unknown[] =>
    readdirSync(dir).map((name) => {
      const { mtimeNs, ctimeNs } = statSync(join(dir, name), { bigint: true });
      return [name, readFileSync(join(dir, name), "latin1"), mtimeNs, ctimeNs];
    });
  const before = everything();
  expect(before).toHaveLength(3);
  expect(diagnose(path).code).toBe(1);
  expect(everything()).toEqual(before);
});

test("the file is closed again, whether the kernel opens or refuses it", () => {
  for (const path of [healthy(), damaged()]) {
    let [opened, closed] = [0, 0];
    diagnose(path, {
      open(name) {
        const file = readonlyFileSystem().open(name);
        opened++;
        return {
          ...file,
          close() {
            closed++;
            file.close();
          },
        };
      },
    });
    expect(closed).toBe(opened);
    expect(opened).toBeGreaterThan(0);
  }
});
