/**
 * core.pieces.test.ts: recovery reads the log a piece at a time.
 *
 * Where one piece ends must not decide anything. So every state a log can be found
 * in is recovered here with every read size, from a single byte to more than the
 * whole file: a border falls between every two bytes of it, and the outcome is the
 * one written down in the table.
 *
 * The file these tests read from overwrites the array it returned last before it
 * returns another. What passes therefore needs one piece at a time, and has copied
 * everything it keeps out of the piece it came in: that is the proof that opening a
 * file does not take its length in memory.
 */
import { expect, test } from "bun:test";

import { LibreDbError, open, recover, type ErrorCode, type FileSystem, type WalFile } from "./core.ts";

/** A file in memory that hands out one good array at a time. The hooks are for what
 * another program, or the disk, does to it in the meantime. What it hands out is a
 * Buffer, as a file system written for Node may: its slice() does not copy, and it
 * can start anywhere in the memory behind it, as those from Node's pool do. */
class PiecesFile implements WalFile {
  data: Uint8Array;
  /** The lengths asked for, one per read. */
  readonly reads: number[] = [];
  sizeCalls = 0;
  /** Called in front of the read with this number, counted from 0. */
  beforeRead: (read: number) => void = () => {};
  /** Called in front of the size() with this number, counted from 0. */
  beforeSize: (call: number) => void = () => {};
  /** The read with this number returns `by` bytes more than it was asked for. */
  wrongRead = { read: -1, by: 0 };
  /** What the file held at the last fsync(). */
  synced: number[] | undefined;
  private last = Buffer.alloc(0);

  constructor(data: Iterable<number> = []) {
    this.data = Uint8Array.from(data);
  }

  size(): number {
    this.beforeSize(this.sizeCalls++);
    return this.data.length;
  }

  read(offset: number, length: number): Uint8Array {
    const read = this.reads.length;
    this.beforeRead(read);
    this.reads.push(length);
    this.spoilLast();
    const wrongBy = read === this.wrongRead.read ? this.wrongRead.by : 0;
    const held = this.data.subarray(offset, offset + length + Math.min(wrongBy, 0));
    this.last = Buffer.concat([new Uint8Array(3), held, new Uint8Array(Math.max(wrongBy, 0))]).subarray(3);
    return this.last;
  }

  /** Overwrite the array that was returned last. */
  spoilLast(): void {
    this.last.fill(0xa5);
  }

  append(bytes: Uint8Array): void {
    const longer = new Uint8Array(this.data.length + bytes.length);
    longer.set(this.data);
    longer.set(bytes, this.data.length);
    this.data = longer;
  }

  /** As ftruncate does it: a length past the end fills the file up with zeros. */
  truncate(length: number): void {
    const cut = new Uint8Array(length);
    cut.set(this.data.subarray(0, length));
    this.data = cut;
  }

  fsync(): void {
    this.synced = [...this.data];
  }

  close(): void {}
}

// --- logs, built without the kernel that is judged by them ---

/** CRC-32 (IEEE), duplicated here so that the kernel's own does not vouch for itself. */
function crc32(data: readonly number[]): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const set = (key: number[], value: number[]): number[] => [
  1,
  ...u32(key.length),
  ...key,
  ...u32(value.length),
  ...value,
];
const del = (key: number[]): number[] => [0, ...u32(key.length), ...key];
const record = (payload: number[]): number[] => {
  const size = u32(payload.length);
  return [...size, ...u32(crc32(size)), ...u32(crc32(payload)), ...payload];
};
const legacyRecord = (payload: number[]): number[] => [...u32(payload.length), ...u32(crc32(payload)), ...payload];
const zeros = (length: number): number[] => Array<number>(length).fill(0);
/** `log` with the byte at `offset` damaged. */
const damaged = (log: number[], offset: number): number[] => log.map((byte, i) => (i === offset ? byte ^ 0xff : byte));

const HEADER = [0x4c, 0x52, 0x44, 0x42, 0, 1, 0, 0];
const LONG = Array.from({ length: 100 }, (_, i) => i + 1);

// Three commits. The second is longer than most of the read sizes, and the third takes back a part of both others.
const FIRST = set([1], [10]);
const SECOND = [...set([2], LONG), ...set([3], [30])];
const THIRD = [...del([3]), ...set([1], [11])];
const LOG = [...HEADER, ...record(FIRST), ...record(SECOND), ...record(THIRD)];
const LEGACY = [...legacyRecord(FIRST), ...legacyRecord(SECOND), ...legacyRecord(THIRD)];
const STATE = [
  [[1], [11]],
  [[2], LONG],
];
const TORN = record(set([4], [40, 41, 42])); // 25 bytes: a header of 12 and 13 of payload
/** The first byte of the second record, and of the third. */
const AT_SECOND = 8 + 23;
const AT_THIRD = AT_SECOND + 133;

interface Row {
  readonly name: string;
  readonly file: number[];
  /** The code of the refusal, or what is recovered and how much is cut off the end. */
  readonly want: ErrorCode | { entries: number[][][]; truncatedBytes: number; legacy: boolean };
}

const recovers = (truncatedBytes = 0, legacy = false): Row["want"] => ({ entries: STATE, truncatedBytes, legacy });
const empty: Row["want"] = { entries: [], truncatedBytes: 0, legacy: false };

const ROWS: Row[] = [
  { name: "an empty file", file: [], want: empty },
  ...[1, 4, 7].map((length): Row => ({
    name: `${length} bytes of a header`,
    file: HEADER.slice(0, length),
    want: "NOT_A_DATABASE",
  })),
  { name: "a header and nothing else", file: HEADER, want: empty },
  { name: "a newer version", file: [0x4c, 0x52, 0x44, 0x42, 0, 2, 0, 0, ...LOG.slice(8)], want: "UNSUPPORTED_VERSION" },
  { name: "a text", file: [...new TextEncoder().encode("these are notes, not a database\n")], want: "NOT_A_DATABASE" },
  { name: "40 zeros", file: zeros(40), want: "NOT_A_DATABASE" },
  { name: "a whole log", file: LOG, want: recovers() },

  ...TORN.slice(1).map((_, i): Row => ({
    name: `a last record cut after ${i + 1} bytes`,
    file: [...LOG, ...TORN.slice(0, i + 1)],
    want: recovers(i + 1),
  })),
  ...[0, 3, 4, 8, 11, 12, 20].map((written): Row => ({
    name: `a last record that is zeros after ${written} bytes`,
    file: [...LOG, ...TORN.slice(0, written), ...zeros(25 - written)],
    want: recovers(25),
  })),
  { name: "100 zeros at the end", file: [...LOG, ...zeros(100)], want: recovers(100) },
  { name: "a damaged last payload", file: [...LOG, ...damaged(TORN, 24)], want: recovers(25) },

  { name: "a damaged payload in front", file: damaged(LOG, AT_SECOND + 12 + 50), want: "CORRUPT_WAL" },
  ...[0, 3, 4, 7].map((byte): Row => ({
    name: `a record header in front, damaged at byte ${byte}`,
    file: damaged(LOG, AT_SECOND + byte),
    want: "CORRUPT_WAL",
  })),
  { name: "a header of zeros and then one byte", file: [...LOG, ...zeros(12), 1], want: "CORRUPT_WAL" },
  { name: "100 zeros and then one byte", file: [...LOG, ...zeros(100), 1], want: "CORRUPT_WAL" },
  {
    name: "a malformed payload in the middle",
    file: [...LOG.slice(0, AT_THIRD), ...record([7, ...FIRST]), ...LOG.slice(AT_THIRD)],
    want: "CORRUPT_WAL",
  },
  { name: "a malformed payload at the end", file: [...LOG, ...record(FIRST.slice(0, -1))], want: "CORRUPT_WAL" },

  { name: "v0.1.x, whole", file: LEGACY, want: recovers(0, true) },
  { name: "v0.1.x, cut", file: [...LEGACY, ...legacyRecord(FIRST).slice(0, 15)], want: recovers(15, true) },
  { name: "v0.1.x, its only record cut", file: legacyRecord(SECOND).slice(0, -1), want: "NOT_A_DATABASE" },
  {
    name: "v0.1.x, the first record malformed",
    file: [...legacyRecord([7, ...FIRST]), ...LEGACY],
    want: "NOT_A_DATABASE",
  },
  {
    name: "v0.1.x, a later record malformed",
    file: [...LEGACY, ...legacyRecord([7, ...FIRST])],
    want: "CORRUPT_WAL",
  },
  { name: "v0.1.x, the first record damaged", file: damaged(LEGACY, 10), want: "NOT_A_DATABASE" },
  { name: "v0.1.x, damaged in front", file: damaged(LEGACY, 19 + 8 + 50), want: "CORRUPT_WAL" },
];

/** The code of the error `thunk` throws. */
const codeFrom = (thunk: () => unknown): ErrorCode => {
  try {
    thunk();
  } catch (error) {
    if (error instanceof LibreDbError) return error.code;
    throw error;
  }
  throw new Error("expected the thunk to throw");
};

for (const { name, file: contents, want } of ROWS) {
  test(`${name}: the same with every read size`, () => {
    for (let readSize = 1; readSize <= contents.length + 1; readSize++) {
      const file = new PiecesFile(contents);
      const at = `read size ${readSize}`;
      if (typeof want === "string") {
        expect(
          codeFrom(() => recover(file, readSize)),
          at,
        ).toBe(want);
        expect([...file.data], at).toEqual(contents);
        continue;
      }
      const { blocks, truncatedBytes, legacy } = recover(file, readSize);
      file.spoilLast(); // what was recovered must not lie in the last piece either
      expect(
        { entries: blocks.flat().map(({ key, value }) => [[...key], [...value]]), truncatedBytes, legacy },
        at,
      ).toEqual(want);
      const left = contents.slice(0, contents.length - want.truncatedBytes);
      expect([...file.data], at).toEqual(left);
      if (want.truncatedBytes > 0) expect(file.synced, at).toEqual(left); // the cut itself survives a crash
    }
  });
}

// --- faults, and files that do not hold still ---

const TORN_LOG = [...LOG, ...TORN.slice(0, 20)];

/** Run `check` for every read size and, for each, every read that a recovery of
 * `log` makes with it. */
function forEachRead(log: number[], check: (readSize: number, read: number, at: string) => void): void {
  for (let readSize = 1; readSize <= log.length + 1; readSize++) {
    const undisturbed = new PiecesFile(log);
    recover(undisturbed, readSize);
    for (let read = 0; read < undisturbed.reads.length; read++) check(readSize, read, `size ${readSize}, read ${read}`);
  }
}

for (const [what, by] of [
  ["short", -1],
  ["a byte too long", 1],
] as const) {
  test(`a read that comes back ${what}, whichever it is, is an IO fault and cuts nothing`, () => {
    let tried = 0;
    forEachRead(TORN_LOG, (readSize, read, at) => {
      const file = new PiecesFile(TORN_LOG);
      file.wrongRead = { read, by };
      expect(
        codeFrom(() => recover(file, readSize)),
        at,
      ).toBe("INCOMPLETE_READ");
      expect([...file.data], at).toEqual(TORN_LOG);
      tried++;
    });
    expect(tried).toBeGreaterThan(TORN_LOG.length + 1); // more than the one read of a recovery in one piece
  });
}

test("a file that another program grows or cuts while it is read is not cut", () => {
  const grown = [...LOG, ...TORN];
  const shrunk = TORN_LOG.slice(0, 60);
  for (const left of [grown, shrunk]) {
    forEachRead(TORN_LOG, (readSize, read, at) => {
      const file = new PiecesFile(TORN_LOG);
      file.beforeRead = (now) => {
        if (now === read) file.data = Uint8Array.from(left);
      };
      expect(
        codeFrom(() => recover(file, readSize)),
        at,
      ).toBe("INCOMPLETE_READ");
      expect([...file.data], at).toEqual(left);
    });

    // And after the last read, when only the length can still tell.
    const file = new PiecesFile(TORN_LOG);
    file.beforeSize = (call) => {
      if (call === 1) file.data = Uint8Array.from(left);
    };
    expect(codeFrom(() => recover(file))).toBe("INCOMPLETE_READ");
    expect([...file.data]).toEqual(left);
  }
});

test("a file without a torn tail opens with what it held at first, whatever another program appends", () => {
  const grown = [...LOG, ...TORN.slice(0, 20)];
  forEachRead(LOG, (readSize, read, at) => {
    const file = new PiecesFile(LOG);
    file.beforeRead = (now) => {
      if (now === read) file.data = Uint8Array.from(grown);
    };
    const { blocks, truncatedBytes } = recover(file, readSize);
    file.spoilLast();
    expect(
      blocks.flat().map(({ key, value }) => [[...key], [...value]]),
      at,
    ).toEqual(STATE);
    expect(truncatedBytes, at).toBe(0);
    expect([...file.data], at).toEqual(grown);
  });
});

// --- the read size of open() ---

test("open() reads at most 4 MiB at a time, except for a longer record", () => {
  let file = new PiecesFile();
  const fs: FileSystem = { open: () => file };
  /** Reopen the same bytes with nothing read yet. */
  const reopen = (): ReturnType<typeof open> => {
    const { data } = file;
    file = new PiecesFile();
    file.data = data;
    return open({ path: "wal", fs });
  };
  const value = (length: number, commit: number): Uint8Array => new Uint8Array(length).fill(commit + 1);
  const holds = (db: ReturnType<typeof open>, key: number, expected: Uint8Array): boolean =>
    Buffer.from(db.transact((tx) => tx.get(Uint8Array.of(key))) ?? []).equals(expected);

  const writer = open({ path: "wal", fs });
  for (let commit = 0; commit < 14; commit++) {
    writer.transact((tx) => tx.set(Uint8Array.of(commit % 4), value(3_000_000, commit)));
  }
  expect(file.data.length).toBeGreaterThan(2.5 * 2 ** 22);

  const reopened = reopen();
  expect(Math.max(...file.reads)).toBe(2 ** 22);
  file.spoilLast();
  // The last commits to the keys 0, 1, 2 and 3 were those with the numbers 12, 13, 10 and 11.
  for (const [key, commit] of [12, 13, 10, 11].entries()) {
    expect(holds(reopened, key, value(3_000_000, commit))).toBe(true);
  }

  reopened.transact((tx) => tx.set(Uint8Array.of(9), value(6_000_000, 14)));
  const again = reopen();
  expect(Math.max(...file.reads)).toBe(1 + 4 + 1 + 4 + 6_000_000); // the payload: a tag, two lengths, a key, the value
  file.spoilLast();
  expect(holds(again, 9, value(6_000_000, 14))).toBe(true);
}, 120_000);
