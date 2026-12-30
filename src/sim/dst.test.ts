/**
 * dst.test.ts — the deterministic-simulation crash/recovery torture suite (plan S4).
 *
 * This IS the test: the DST runner's whole purpose is to be exercised across
 * many seeds. Each seed builds a fresh crash-injecting {@link SimFS}, opens the
 * WAL on it, runs a seeded workload, simulates a power-loss crash, reopens, and
 * checks THE INVARIANT:
 *
 *   the recovered committed state equals the committed state after SOME prefix
 *   of the successfully-committed transactions — never a partial transaction,
 *   never fabricated data.
 *
 * For a clean crash (committed data is already fsync'd-durable, only an
 * un-fsync'd torn tail is lost) that prefix is the FULL workload. The explicit
 * torn-tail, CRC-corruption and short-read cases below damage the log on
 * purpose and prove recovery still lands on a valid committed prefix.
 *
 * Everything is seed-driven, so any failure replays byte-for-byte: re-run
 * `runSeed(seed)` (or set LIBREDB_DST_SEEDS for a longer soak).
 */
import { expect, test } from "bun:test";

import { type Database, type LibreDbError, open } from "../core.ts";
import { SimFS } from "./simfs.ts";
import {
  committedPrefixStates,
  describeFailure,
  injectTornTail,
  isCommittedPrefix,
  mapEqual,
  runSeed,
  type SeedResult,
} from "./dst.ts";
import { dump, generateWorkload, modelAfter, runWorkload, type WorkloadStep } from "./workload.ts";

/** Read a big-endian u32 from a byte array (mirrors the kernel's framing) so a
 * test can find a record boundary to corrupt. */
const readU32 = (b: Uint8Array, at: number): number =>
  (b[at] ?? 0) * 0x1000000 + ((b[at + 1] ?? 0) << 16) + ((b[at + 2] ?? 0) << 8) + (b[at + 3] ?? 0);

const WAL = "wal";

// --- the seeded crash/recovery loop (the heart of the DST suite) ---

const SEED_BASE = Number(process.env.LIBREDB_DST_BASE ?? 0) || 0;
const SEED_COUNT = Number(process.env.LIBREDB_DST_SEEDS ?? 50) || 50;
/** The limit of every test here that runs SEED_COUNT seeds: a floor, and more for
 * each seed of a soak. Bun fails a synchronous test like these after its limit and
 * does not end it, so the limit stops no hang and has to stand far above what a slow
 * runner needs: a test fails on a broken invariant, never on the clock. */
const LIMIT = Math.max(60_000, SEED_COUNT * 30);

test(
  `the crash/recovery invariant holds across ${SEED_COUNT} seeds`,
  () => {
    for (let i = 0; i < SEED_COUNT; i++) {
      const result = runSeed(SEED_BASE + i);
      // A clean crash loses only the un-fsync'd torn tail, so the recovered state
      // must equal the FULL committed model, and must be a valid committed prefix.
      expect(result.passed, describeFailure(result)).toBe(true);
      const states = committedPrefixStates(generateWorkload(result.seed));
      expect(isCommittedPrefix(result.recovered, states)).toBe(true);
    }
  },
  LIMIT,
);

test("runSeed is deterministic: the same seed yields the same recovery", () => {
  const a = runSeed(424242);
  const b = runSeed(424242);
  expect(mapEqual(a.recovered, b.recovered)).toBe(true);
  expect(mapEqual(a.expected, b.expected)).toBe(true);
});

test("a clean crash (no in-flight write) recovers the full committed model", () => {
  const fs = new SimFS(99);
  const steps = generateWorkload(99);
  const db = open({ path: WAL, fs });
  runWorkload(db, steps);
  // Every commit fsync'd, so there is nothing un-fsync'd for the crash to tear.
  fs.crash();
  const recovered = dump(open({ path: WAL, fs }));
  expect(mapEqual(recovered, modelAfter(steps))).toBe(true);
});

// --- explicit torn-tail case ---

test("a torn in-flight append is discarded; committed state survives the crash", () => {
  const fs = new SimFS(7);
  const steps: WorkloadStep[] = [
    { ops: [{ kind: "set", key: "k1", value: "committed" }], abort: false },
    { ops: [{ kind: "set", key: "k2", value: "alsocommitted" }], abort: false },
  ];
  const db = open({ path: WAL, fs });
  runWorkload(db, steps);

  // Simulate power loss partway through appending the next commit: its bytes
  // got NO fsync, so they live in the un-fsync'd tail a crash can tear.
  injectTornTail(fs);
  fs.crash();

  const recovered = dump(open({ path: WAL, fs }));
  // The torn record never lands, no matter where the crash tore it.
  expect(mapEqual(recovered, modelAfter(steps))).toBe(true);
  expect([...recovered.keys()].sort()).toEqual(["k1", "k2"]);
});

// --- explicit corruption cases ---

/** The byte offset where records start: past the 8-byte file header. */
const RECORDS_BASE = 8;

test("a corrupted length field refuses to open instead of masquerading as a torn tail", () => {
  const fs = new SimFS(3);
  const steps: WorkloadStep[] = [{ ops: [{ kind: "set", key: "k0", value: "a" }], abort: false }];
  const db = open({ path: WAL, fs });
  runWorkload(db, steps);

  // Flip a byte in a record's length field. In format v1 the record header
  // carries a checksum of its own length field, precisely so this damage is
  // NOT mistaken for a torn tail (a tear cuts bytes off the end; it cannot
  // rewrite header bytes that were already written). Recovery must refuse the
  // open and leave every byte in place.
  const before = fs.durableBytes(WAL);
  fs.corrupt(WAL, RECORDS_BASE);

  expect(() => open({ path: WAL, fs })).toThrow(/corrupt WAL record header/i);
  expect(fs.durableBytes(WAL).length).toBe(before.length);
});

test("mid-log payload corruption refuses to open instead of truncating committed data", () => {
  const fs = new SimFS(5);
  const steps: WorkloadStep[] = [
    { ops: [{ kind: "set", key: "k0", value: "a" }], abort: false },
    { ops: [{ kind: "set", key: "k1", value: "b" }], abort: false },
    { ops: [{ kind: "set", key: "k2", value: "c" }], abort: false },
  ];
  const db = open({ path: WAL, fs });
  runWorkload(db, steps);

  // Corrupt a byte inside the SECOND record's PAYLOAD. v1 records carry a
  // 12-byte header (length, header checksum, payload checksum), so record 0
  // spans [RECORDS_BASE, RECORDS_BASE+12+len0) and record 1's payload begins
  // 12 header bytes after that. The payload CRC then fails while INTACT data
  // (record 2) sits after it — that is not a crash artifact (only the final
  // append can tear), it is damage to once-durable bytes. Truncating would
  // destroy record 2's committed transaction, so recovery must refuse the
  // open and leave every byte in place.
  const durable = fs.durableBytes(WAL);
  const len0 = readU32(durable, RECORDS_BASE);
  const before = fs.durableBytes(WAL);
  fs.corrupt(WAL, RECORDS_BASE + 12 + len0 + 12);

  expect(() => open({ path: WAL, fs })).toThrow(/corrupt WAL record at offset/i);
  // Refuse means refuse: the file was not truncated or rewritten (only the
  // one deliberately-flipped byte differs).
  const after = fs.durableBytes(WAL);
  expect(after.length).toBe(before.length);
});

// --- explicit short-read case ---

test("a short read during recovery is an IO fault, not license to truncate committed data", () => {
  const fs = new SimFS(11);
  const steps = generateWorkload(11);
  const db = open({ path: WAL, fs });
  runWorkload(db, steps);

  // The next read (recovery's first read) returns a seeded
  // short prefix of bytes the file actually holds. Treating that as a torn
  // tail would truncate fsync'd commits over a transient fault, so recovery
  // must fail loudly instead — and leave the file untouched for a retry.
  const before = fs.durableBytes(WAL);
  fs.armShortRead();
  expect(() => open({ path: WAL, fs })).toThrow(/read returned/i);
  expect(fs.durableBytes(WAL).length).toBe(before.length);

  // The fault was transient: the very next open succeeds with the full model.
  const recovered = dump(open({ path: WAL, fs }));
  expect(mapEqual(recovered, modelAfter(steps))).toBe(true);
});

// --- IO-error fault profiles (audit B3 / issue #25) ---

const utf8 = new TextEncoder();

/** Apply `steps`' committed effects onto `model`, accumulating across cycles
 * (modelAfter starts from empty; multi-cycle runs need the running total). */
function applySteps(model: Map<string, string>, steps: readonly WorkloadStep[]): void {
  for (const step of steps) {
    if (step.abort) continue;
    for (const op of step.ops) {
      if (op.kind === "set") model.set(op.key, op.value);
      else model.delete(op.key);
    }
  }
}

/** What a fault leaves of the open database: exactly the acknowledged state, for as long as it is open, and no way to
 * write. The keys that are refused begin like those of a workload, or {@link dump} would not see them. */
function expectLatched(db: Database, acknowledged: Map<string, string>, failed: unknown, seed: number): void {
  expect(mapEqual(dump(db), acknowledged), `seed ${seed}, after the fault`).toBe(true);
  // Error-then-continue: the database refuses further writes (the latch). Appending after torn bytes would poison
  // every later commit.
  for (const error of [() => commit(db, "k-later"), () => db.compact()].map(errorOf) as LibreDbError[]) {
    expect(error.code, `seed ${seed}: ${String(error)}`).toBe("FAILED");
    expect(error.cause, `seed ${seed}`).toBe((failed as LibreDbError).cause);
  }
  expect(mapEqual(dump(db), acknowledged), `seed ${seed}, after what was refused`).toBe(true);
}

const commit = (db: Database, key: string): void => db.transact((tx) => tx.set(utf8.encode(key), utf8.encode("x")));

const errorOf = (act: () => void): unknown => {
  try {
    act();
  } catch (error) {
    return error;
  }
  throw new Error("nothing was refused");
};

test(
  `a partial-append fault latches the database and never destroys acknowledged commits (${SEED_COUNT} seeds)`,
  () => {
    for (let seed = SEED_BASE; seed < SEED_BASE + SEED_COUNT; seed++) {
      const fs = new SimFS(seed);
      const db = open({ path: WAL, fs });
      const steps = generateWorkload(seed, { steps: 30, abortRate: 0 });
      runWorkload(db, steps);
      const expected = modelAfter(steps);

      // The next commit's append persists only a torn prefix, then throws.
      fs.armAppendError();
      const failed = errorOf(() => commit(db, "k-doomed"));
      expect(String(failed)).toMatch(/ENOSPC/);
      expectLatched(db, expected, failed, seed);

      // Crash, reopen: every acknowledged commit survives; the doomed one never
      // appears (its record is torn by construction).
      fs.crash();
      const recovered = dump(open({ path: WAL, fs }));
      expect(mapEqual(recovered, expected), `seed ${seed}, recovered`).toBe(true);
    }
  },
  LIMIT,
);

test(
  `a failed fsync latches the database, and the commit it failed is not there afterwards (${SEED_COUNT} seeds)`,
  () => {
    for (let seed = SEED_BASE; seed < SEED_BASE + SEED_COUNT; seed++) {
      const fs = new SimFS(seed);
      const db = open({ path: WAL, fs });
      const steps = generateWorkload(seed, { steps: 30, abortRate: 0 });
      runWorkload(db, steps);
      const expected = modelAfter(steps);

      fs.armFsyncError();
      const failed = errorOf(() => commit(db, "k-doomed"));
      expect(String(failed)).toMatch(/EIO/);
      expectLatched(db, expected, failed, seed);

      // Its whole record was in the file, and the caller was told that it failed:
      // the database takes it back before it says so. The power may go or not.
      if (seed % 2 === 0) fs.crash();
      expect(mapEqual(dump(open({ path: WAL, fs })), expected), `seed ${seed}, recovered`).toBe(true);
    }
  },
  LIMIT,
);

test(
  `commits made after a failed fsync, by the reopened database, survive a crash (${SEED_COUNT} seeds)`,
  () => {
    // Fsyncgate: the failed record still reads back whole, so a database that went by what it reads would go on behind
    // it. No later fsync writes it, and after the crash there would be a hole in front of the acknowledged commits.
    for (let seed = SEED_BASE; seed < SEED_BASE + SEED_COUNT; seed++) {
      const fs = new SimFS(seed);
      const before = generateWorkload(seed, { steps: 10, abortRate: 0 });
      const db = open({ path: WAL, fs });
      runWorkload(db, before);
      fs.armFsyncError();
      const failed = errorOf(() => commit(db, "k-doomed"));
      expect(String(failed)).toMatch(/EIO/);
      expectLatched(db, modelAfter(before), failed, seed);
      db.close();

      const after = generateWorkload(seed + 1000, { steps: 10, abortRate: 0 });
      runWorkload(open({ path: WAL, fs }), after);
      fs.crash();

      const expected = new Map<string, string>();
      applySteps(expected, before);
      applySteps(expected, after);
      expect(mapEqual(dump(open({ path: WAL, fs })), expected), `seed ${seed}, recovered`).toBe(true);
    }
  },
  LIMIT,
);

test("crash-recover-write cycles preserve every acknowledged commit across generations", () => {
  for (let seed = 100; seed < 105; seed++) {
    const fs = new SimFS(seed);
    const cumulative = new Map<string, string>();
    for (let cycle = 0; cycle < 5; cycle++) {
      const db = open({ path: WAL, fs });
      // The durability lower bound: everything committed in EVERY earlier
      // cycle is still here, exactly.
      expect(mapEqual(dump(db), cumulative)).toBe(true);
      const steps = generateWorkload(seed * 31 + cycle, { steps: 20 });
      runWorkload(db, steps);
      applySteps(cumulative, steps);
      // Crash without closing, sometimes with a torn in-flight append first.
      if (cycle % 2 === 0) injectTornTail(fs);
      fs.crash();
    }
    const recovered = dump(open({ path: WAL, fs }));
    expect(mapEqual(recovered, cumulative)).toBe(true);
  }
});

// --- the oracle helpers themselves ---

test("committedPrefixStates enumerates the per-commit prefixes, skipping aborts", () => {
  const steps: WorkloadStep[] = [
    { ops: [{ kind: "set", key: "k1", value: "a" }], abort: false },
    { ops: [{ kind: "set", key: "k9", value: "ghost" }], abort: true }, // skipped
    { ops: [{ kind: "set", key: "k2", value: "b" }], abort: false },
    { ops: [{ kind: "delete", key: "k1" }], abort: false },
  ];
  const states = committedPrefixStates(steps);
  // One state per committed transaction, plus the empty starting state.
  expect(states.length).toBe(4);
  expect(states[0]?.size).toBe(0);
  expect(mapEqual(states[1] as Map<string, string>, new Map([["k1", "a"]]))).toBe(true);
  expect(
    mapEqual(
      states[2] as Map<string, string>,
      new Map([
        ["k1", "a"],
        ["k2", "b"],
      ]),
    ),
  ).toBe(true);
  expect(mapEqual(states[3] as Map<string, string>, new Map([["k2", "b"]]))).toBe(true);
  // The last prefix state is the full model.
  expect(mapEqual(states[states.length - 1] as Map<string, string>, modelAfter(steps))).toBe(true);
});

test("isCommittedPrefix rejects a state that is not any committed prefix", () => {
  const states = committedPrefixStates([{ ops: [{ kind: "set", key: "k1", value: "a" }], abort: false }]);
  expect(isCommittedPrefix(new Map([["k1", "a"]]), states)).toBe(true);
  expect(isCommittedPrefix(new Map([["k1", "WRONG"]]), states)).toBe(false);
  expect(isCommittedPrefix(new Map([["kX", "a"]]), states)).toBe(false);
});

test("mapEqual distinguishes size, keys, and values", () => {
  expect(mapEqual(new Map(), new Map())).toBe(true);
  expect(mapEqual(new Map([["a", "1"]]), new Map([["a", "1"]]))).toBe(true);
  expect(mapEqual(new Map([["a", "1"]]), new Map())).toBe(false); // size
  expect(mapEqual(new Map([["a", "1"]]), new Map([["b", "1"]]))).toBe(false); // key
  expect(mapEqual(new Map([["a", "1"]]), new Map([["a", "2"]]))).toBe(false); // value
});

test("describeFailure names the seed and is a runnable replay hint", () => {
  const result: SeedResult = {
    seed: 1234,
    recovered: new Map([["k1", "x"]]),
    expected: new Map([["k1", "y"]]),
    passed: false,
  };
  const message = describeFailure(result);
  expect(message).toContain("seed 1234");
  expect(message).toContain("runSeed(1234)");
});
