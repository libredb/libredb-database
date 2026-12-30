/**
 * opfs.test.ts: compaction on OPFS under power loss and failing calls.
 *
 * A browser cannot put a finished file in another one's place, so the OPFS
 * adapter writes the new log into the same file and then copies it over the old
 * one. Nothing else in LibreDB writes over committed data, and compact.test.ts
 * cannot see it, because SimFS takes the adapter's place. Here the adapter
 * itself runs, and the power goes in the middle of EVERY call a compaction makes
 * and again in the middle of every call of the open that comes next. Nothing was
 * being committed, so what comes back must be all that was, every time.
 *
 * Seed-driven like dst.test.ts, whose LIBREDB_DST_SEEDS soaks this one as well:
 * a failure names the run that replays it.
 */
import { expect, test } from "bun:test";

import { opfsFileSystem } from "../adapter/opfs.ts";
import { type Database, LibreDbError, open } from "../core.ts";
import { type LogToCompact, logToCompact, mapEqual, runOpfsCompaction } from "./dst.ts";
import { mulberry32 } from "./prng.ts";
import { SimFS } from "./simfs.ts";
import { SimHandle } from "./simhandle.ts";
import { dump, generateWorkload, modelAfter, runWorkload, type WorkloadStep } from "./workload.ts";

const SEED_BASE = Number(process.env.LIBREDB_DST_BASE ?? 0) || 0;
const SEED_COUNT = Number(process.env.LIBREDB_DST_SEEDS ?? 50) || 50;
const WAL = "wal";

const openOn = (handle: SimHandle): Database => open({ path: WAL, fs: opfsFileSystem(handle) });

/** Do `run`, and have an error say which one it was. */
function named<T>(name: string, run: () => T): T {
  try {
    return run();
  } catch (cause) {
    throw new Error(name, { cause });
  }
}

/** What a version that knows nothing of all this makes of `file`: what it holds,
 * or the code it refuses it with. */
function toAnOlderVersion(file: Uint8Array): Map<string, string> | string {
  const fs = new SimFS(0);
  const wal = fs.open(WAL);
  wal.append(file);
  wal.fsync();
  try {
    return dump(open({ path: WAL, fs }));
  } catch (error) {
    expect(fs.durableBytes(WAL)).toEqual(file); // refused, and left alone
    return error instanceof LibreDbError ? error.code : String(error);
  }
}

test(
  `losing power at any call of an OPFS compaction and of the next open loses nothing (${SEED_COUNT} seeds)`,
  () => {
    const seen = new Set<string>();
    for (let seed = SEED_BASE; seed < SEED_BASE + SEED_COUNT; seed++) {
      const from = logToCompact(seed);
      for (let cutAfter = 0, finished = false; !finished; cutAfter++) {
        for (let cutAgainAfter = 0, reopened = false; !reopened; cutAgainAfter++) {
          const run = `runOpfsCompaction(${seed}, ${cutAfter}, ${cutAgainAfter})`;
          const result = named(run, () => runOpfsCompaction(seed, cutAfter, cutAgainAfter, from));
          expect(mapEqual(result.recovered, result.expected), run).toBe(true);
          ({ finished, reopened } = result);
          if (cutAgainAfter > 0) continue;
          const older = toAnOlderVersion(result.crashed);
          if (older !== "UNSUPPORTED_VERSION") expect(older, run).toEqual(result.expected);
          seen.add(finished ? "finished" : typeof older === "string" ? "cut, new log" : "cut, old log");
        }
      }
    }
    // The runs are only worth something if they reached every way it can end.
    expect([...seen].sort()).toEqual(["cut, new log", "cut, old log", "finished"]);
  },
  Math.max(60_000, SEED_COUNT * 1_200),
);

test("whatever a crash leaves of the first thing an OPFS compaction writes, the old log is whole", () => {
  // The fence has to hold back all that comes behind it, so it is the one thing written behind the old log with
  // nothing to protect it. A random tear seldom hits it, so here is every one there is.
  for (const seed of [0, 1, 2]) {
    const { log, holds } = logToCompact(seed);
    let handle: SimHandle;
    let calls = 0;
    do {
      handle = new SimHandle(seed, log);
      const db = openOn(handle);
      handle.cutPowerAfter(calls++);
      expect(() => db.compact()).toThrow("the power went");
    } while (handle.getSize() === log.length);
    const fence = handle.bytes().subarray(log.length); // whole, as long as no crash settled what is left of it
    for (let to = 0; to <= fence.length; to++) {
      for (let from = 0; from <= to; from++) {
        for (let length = to; length <= fence.length; length++) {
          const torn = new Uint8Array(log.length + length);
          torn.set(log);
          torn.set(fence.subarray(from, to), log.length + from);
          const run = `seed ${seed}, bytes ${from} to ${to} of ${length}`;
          expect(
            mapEqual(
              named(run, () => dump(openOn(new SimHandle(0, torn)))),
              holds,
            ),
            run,
          ).toBe(true);
        }
      }
    }
  }
});

/** Whether a call that was made to fail is what `error` comes from: the handle threw, or the adapter found it out. */
const isFault = (error: unknown): boolean =>
  [error, (error as Error).cause].some(
    (e) =>
      String(e).includes("injected fault") ||
      (e instanceof LibreDbError && ["INCOMPLETE_READ", "INCOMPLETE_WRITE"].includes(e.code)),
  );
const faultOf = (step: () => void): unknown => {
  try {
    step();
  } catch (error) {
    return error;
  }
  return undefined;
};
const isLatched = (error: unknown): boolean => error instanceof LibreDbError && error.code === "FAILED";
/** `step` is refused because of the write that failed with `first`: with its cause, and an error of its own. */
const expectRefused = (step: () => void, first: unknown): void => {
  const error = faultOf(step);
  expect(isLatched(error) && error !== first).toBe(true);
  expect((error as LibreDbError).cause).toBe((first as LibreDbError).cause);
};

/** How a compaction with failing calls ended, and what came of the commit after
 * it. */
interface FaultResult {
  readonly compaction: "finished" | "failed" | "latched";
  /** False when the power went before the commit was acknowledged. */
  readonly committed: boolean;
  readonly recovered: Map<string, string>;
}

/** Fewer, because each of them has a run for every way to fail. */
const FAULT_SEEDS = Math.ceil(SEED_COUNT / 2);
const NEXT_COMMIT: WorkloadStep[] = [{ ops: [{ kind: "set", key: "k0", value: "the next commit" }], abort: false }];

/**
 * Compact with every call failing that comes after one of `faults` others, and
 * again after a failure if there are `tries` left. When `quiet`, a write that
 * fails throws nothing. Then go on as an application
 * would: if the database asks for it, close it and open it again until that
 * works, which the faults may reach into, and commit. The power goes after
 * `cutAfter` calls of that.
 */
function compactWithFaults(
  seed: number,
  from: LogToCompact,
  { faults, tries, quiet }: { faults: number[]; tries: number; quiet: boolean },
  cutAfter: number,
): FaultResult {
  const handle = new SimHandle(seed + cutAfter, from.log, from.sector);
  handle.quiet = quiet;
  /** What `step` failed with, when that was a fault. */
  const faultIn = (step: () => void): unknown => {
    const before = handle.failures;
    try {
      step();
    } catch (error) {
      if (handle.failures > before && isFault(error)) return error;
      throw error;
    }
    return undefined;
  };

  let db = openOn(handle);
  handle.failAfter(...faults);
  let fault: unknown;
  do fault = faultIn(() => db.compact());
  while (--tries > 0 && fault !== undefined && !isLatched(fault));
  const latched = isLatched(fault);
  // However it ended, and before anything is opened again: the open database has all that it had.
  expect(mapEqual(dump(db), from.holds)).toBe(true);
  if (latched) expectRefused(() => runWorkload(db, NEXT_COMMIT), fault);

  handle.tears = "at the end"; // now for a commit, of which the kernel takes that for granted
  handle.cutPowerAfter(cutAfter);
  let committed = false;
  try {
    if (latched) {
      db.close();
      while (faultIn(() => (db = openOn(handle))) !== undefined);
    }
    handle.failAfter();
    runWorkload(db, NEXT_COMMIT);
    committed = true;
  } catch (error) {
    if (!String(error).includes("power")) throw error;
  }
  handle.crash();
  handle.failAfter();
  const compaction = fault === undefined ? "finished" : latched ? "latched" : "failed";
  return { compaction, committed, recovered: dump(openOn(handle)) };
}

test(
  `calls that fail in an OPFS compaction cost nothing, nor does losing power after that (${FAULT_SEEDS} seeds)`,
  () => {
    const seen = new Set<string>();
    for (let seed = SEED_BASE; seed < SEED_BASE + FAULT_SEEDS; seed++) {
      const from = logToCompact(seed);
      const hows = seed % 2 === 0 ? [false, true] : [false]; // quiet or not, and quiet for half of the seeds
      const withTheCommit = new Map(from.holds).set("k0", "the next commit");
      for (let fault = 0, failed = true; failed; fault++) {
        failed = false;
        for (const how of [
          { faults: [fault], tries: 1 },
          // With one of those behind it, which would clean up after it or finish what it was part of.
          ...[1, 2, 3, 4].map((behind) => ({ faults: [fault, fault + behind], tries: 1 })),
          // The clean-up fails in its flush, and so does the next compaction, before it did anything.
          { faults: [fault, fault + 2, fault + 4], tries: 2 },
        ].flatMap(({ faults, tries }) => hows.map((quiet) => ({ faults, tries, quiet })))) {
          for (let cutAfter = 0, over = false; !over; cutAfter++) {
            const run = `seed ${seed}, ${how.quiet ? "quiet" : "loud"}, ${how.tries} tries, faults after ${how.faults.join(", ")}, power gone after ${cutAfter}`;
            const result = named(run, () => compactWithFaults(seed, from, how, cutAfter));
            const { compaction, committed, recovered } = result;
            const survived = mapEqual(recovered, withTheCommit) || (!committed && mapEqual(recovered, from.holds));
            expect(survived, run).toBe(true);
            seen.add(compaction);
            failed ||= compaction !== "finished";
            over = committed;
          }
        }
      }
    }
    expect([...seen].sort()).toEqual(["failed", "finished", "latched"]);
  },
  Math.max(60_000, SEED_COUNT * 4_800),
);

/** How often a run in any order came to what it is there for. */
type Encounters = Record<"compacted" | "fault" | "read" | "refused" | "latched" | "power", number>;

/**
 * Commit, compact, close and open in a random order, with calls failing and the
 * power going at random, also several times before the database is open again.
 * Every open must find what was acknowledged. When `quiet`, a write that fails
 * throws nothing and returns any count, and reads fail too. Then one call of a
 * commit may fail as well, and if that refuses the commit, it must be gone: what is
 * left if the disk also refuses to take it back is the kernel's affair.
 */
function anyOrder(seed: number, quiet: boolean, seen: Encounters): void {
  const random = mulberry32(seed);
  const upTo = (n: number): number => Math.floor(random() * n);
  const { log, holds, sector } = logToCompact(seed);
  const handle = new SimHandle(seed, log, sector);
  handle.quiet = quiet;
  const steps = generateWorkload(seed, { steps: 20 });
  let state = holds;
  let committing: Map<string, string> | undefined; // what a commit that the power cut short may have made of it
  let db: Database | undefined;
  let powerToGo = false; // whether a call is set up for it

  const goOn = (): void => {
    if (db === undefined) {
      db = openOn(handle);
      const found = dump(db);
      if (committing !== undefined && mapEqual(found, committing)) {
        state = committing;
        steps.shift();
      }
      committing = undefined;
      expect(mapEqual(found, state)).toBe(true);
    } else if (upTo(3) === 0) {
      db.compact();
      seen.compacted++;
    } else if (upTo(8) === 0) {
      db.close();
      db = undefined;
    } else {
      handle.failAfter(...(quiet && !powerToGo && upTo(4) === 0 ? [upTo(3)] : []));
      handle.failReadsAfter(0, 0);
      handle.tears = "at the end";
      committing = modelAfter(steps.slice(0, 1), state);
      runWorkload(db, steps.slice(0, 1));
      state = committing;
      committing = undefined;
      steps.shift();
    }
  };

  while (steps.length > 0) {
    handle.tears = "anywhere";
    if (upTo(6) === 0) {
      handle.cutPowerAfter(upTo(30));
      powerToGo = true;
    }
    if (upTo(6) === 0) handle.failAfter(upTo(20), upTo(20));
    if (quiet && upTo(6) === 0) handle.failReadsAfter(upTo(10), 1 + upTo(3));
    const before = handle.failures;
    try {
      goOn();
    } catch (error) {
      // Until it is closed or the process is gone with the power, a latched database answers with what was acknowledged.
      if (isLatched(error)) {
        expect(mapEqual(dump(db as Database), state)).toBe(true);
        expectRefused(() => (db as Database).compact(), error);
      }
      if (String(error).includes("power")) {
        seen.power++;
        handle.crash();
        powerToGo = false;
        db = undefined;
        continue;
      }
      if (handle.failures === before || !isFault(error)) throw error;
      if (String(error).includes("OPFS read")) seen.read++;
      if (isLatched(error)) {
        seen.latched++;
        if (committing !== undefined) seen.refused++;
        committing = undefined; // the next open must find nothing of it
        db?.close();
        db = undefined;
      } else {
        seen.fault++; // in an open, which is then repeated, or in a compaction that cost nothing
      }
    }
  }
}

test(
  `commits, OPFS compactions, faults and crashes in any order lose no acknowledged commit (${SEED_COUNT * 8} seeds)`,
  () => {
    const seen: Encounters = { compacted: 0, fault: 0, read: 0, refused: 0, latched: 0, power: 0 };
    for (let seed = SEED_BASE; seed < SEED_BASE + SEED_COUNT * 8; seed++)
      for (const quiet of [false, true]) named(`seed ${seed}, quiet: ${quiet}`, () => anyOrder(seed, quiet, seen));
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(SEED_COUNT);
  },
  Math.max(60_000, SEED_COUNT * 2_400),
);

test("a finished OPFS compaction leaves the file that every other platform gets, whole and on the disk", () => {
  for (let seed = 0; seed < 30; seed++) {
    const { log } = logToCompact(seed);
    const fs = new SimFS(seed);
    fs.open(WAL).append(log);
    open({ path: WAL, fs }).compact();
    const handle = new SimHandle(seed, log);
    openOn(handle).compact();
    handle.crash();
    expect(handle.bytes()).toEqual(fs.durableBytes(WAL));
  }
});
