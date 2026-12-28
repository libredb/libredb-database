/**
 * dst.ts — the deterministic-simulation crash/recovery runner (plan S4).
 *
 * This is the reliability bar promised in DESIGN.md section 6.4: torture the
 * WAL's crash/recovery path under a seeded simulated filesystem and assert the
 * recovered state is always a valid committed prefix — never a partial
 * transaction, never fabricated data. It composes the three S1-S3 pieces:
 *
 *   - the injectable FS seam (core.ts {@link open} accepts an `fs`);
 *   - the crash-injecting {@link SimFS} (S2);
 *   - the seeded workload + committed-map model oracle (S3).
 *
 * Everything is driven by one integer seed, so any failing run replays
 * byte-for-byte from {@link runSeed} — the deterministic replay entry point the
 * suite reports on failure.
 *
 * Like the rest of `src/sim/`, this is TEST HARNESS code: it is excluded from
 * the package build (tsconfig.build.json) and never ships on npm.
 */
import { opfsFileSystem } from "../adapter/opfs.ts";
import { open } from "../core.ts";
import { SimFS } from "./simfs.ts";
import { SimHandle } from "./simhandle.ts";
import {
  dump,
  generateWorkload,
  modelAfter,
  runWorkload,
  type WorkloadOptions,
  type WorkloadStep,
} from "./workload.ts";

/** The single WAL path every simulated run opens. The SimFS keeps one file per
 * path, so the workload, the crash, and the reopen all address the same log. */
const WAL_PATH = "wal";

/** True when two string maps hold exactly the same keys and values. The DST
 * comparison reduces to this: recovered store vs. model oracle. */
export function mapEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}

/**
 * The committed states reachable after each PREFIX of the successfully-committed
 * transactions in `steps`. `states[0]` is the empty starting state; `states[i]`
 * is the state after the first `i` committed (non-aborted) transactions; the
 * last entry is the full model. Aborted transactions contribute nothing, so
 * they are not prefix boundaries.
 *
 * This is the full crash-recovery invariant made checkable: after any crash,
 * torn tail, corruption or short read, the recovered store must equal ONE of
 * these — a complete committed prefix, never a torn half-transaction. The test
 * suite asserts exactly this (via {@link isCommittedPrefix}) for the corruption
 * and short-read cases, where dropping a mid-log record makes a SHORTER prefix
 * the legal outcome. {@link runSeed}'s own `passed` check is the stricter special
 * case — full-model equality — because its workload fsyncs every commit, so the
 * only un-fsync'd (tearable) bytes are the injected tail and the only legal
 * recovered state is the whole model.
 */
export function committedPrefixStates(steps: readonly WorkloadStep[]): Map<string, string>[] {
  const states: Map<string, string>[] = [new Map()];
  const current = new Map<string, string>();
  for (const step of steps) {
    if (step.abort) continue; // aborted: never a durable record, never a prefix
    for (const op of step.ops) {
      if (op.kind === "set") current.set(op.key, op.value);
      else current.delete(op.key);
    }
    states.push(new Map(current)); // snapshot this prefix
  }
  return states;
}

/** True when `state` equals one of the acceptable committed prefixes. */
export function isCommittedPrefix(state: Map<string, string>, acceptable: readonly Map<string, string>[]): boolean {
  return acceptable.some((candidate) => mapEqual(state, candidate));
}

/** The outcome of one simulated seed: what recovery produced, what the model
 * says should survive, and whether they matched. */
export interface SeedResult {
  readonly seed: number;
  readonly recovered: Map<string, string>;
  readonly expected: Map<string, string>;
  readonly passed: boolean;
}

/**
 * Append a torn in-flight record to the un-fsync'd tail of the log, WITHOUT
 * fsync, so the next {@link SimFS.crash} can tear it. It is a record as the
 * kernel writes it, but for its last byte, so however the crash tears it the
 * record can never recover to a valid frame — exactly a commit interrupted by
 * power loss before its fsync. Recovery must always discard it. Exported so
 * the test suite can compose it into multi-cycle crash schedules.
 *
 * Synchronous append+fsync means the kernel itself can never leave un-fsync'd
 * bytes between commits, so injecting this partial write is the honest way to
 * reproduce the one moment a crash can damage an append-only log: mid-record.
 */
export function injectTornTail(fs: SimFS): void {
  const scratch = new SimFS(0);
  const db = open({ path: WAL_PATH, fs: scratch });
  const commit = (): void => db.transact((tx) => tx.set(Uint8Array.of(1), Uint8Array.of(2)));
  commit(); // the first one writes the file's header as well
  const start = scratch.durableBytes(WAL_PATH).length;
  commit();
  fs.open(WAL_PATH).append(scratch.durableBytes(WAL_PATH).subarray(start, -1));
}

/** A log as a crash left it, and the state that recovery has to find in it. */
interface CrashedSeed {
  readonly fs: SimFS;
  readonly expected: Map<string, string>;
}

/**
 * The first half of {@link runSeed}, up to the crash: run the seeded workload,
 * leave a torn append behind it and cut the power. Nothing has recovered the log
 * yet, so a test can do that in a way of its own. Deterministic, like the whole.
 */
export function crashedSeed(seed: number, options?: WorkloadOptions): CrashedSeed {
  const fs = new SimFS(seed);
  const steps = generateWorkload(seed, options);

  // Run the workload, then simulate a crash WITHOUT a graceful close.
  runWorkload(open({ path: WAL_PATH, fs }), steps);
  injectTornTail(fs);
  fs.crash();
  return { fs, expected: modelAfter(steps) };
}

/**
 * Run one seed end-to-end and return the result. Deterministic: the same seed
 * (and options) always produces the identical run, so this doubles as the
 * replay entry point for a failing seed.
 *
 * The procedure: build a {@link SimFS} from the seed, open the WAL on it, run
 * the seeded workload (every commit fsync'd, hence durable), inject a torn
 * in-flight append, crash (keeps all durable bytes, tears the un-fsync'd tail at
 * a seeded point), reopen, and compare the recovered store to the committed
 * model. The invariant: recovery discards the torn tail and reproduces exactly
 * the committed model. Strict full-model equality is the right check HERE
 * because every workload commit is fsync'd (only the injected tail is tearable);
 * the more general "recovered is SOME committed prefix" invariant — for crashes
 * that drop a mid-log record — lives in {@link committedPrefixStates} /
 * {@link isCommittedPrefix}, which the test suite asserts on every seed.
 */
export function runSeed(seed: number, options?: WorkloadOptions): SeedResult {
  const { fs, expected } = crashedSeed(seed, options);
  const recovered = dump(open({ path: WAL_PATH, fs }));
  return { seed, recovered, expected, passed: mapEqual(recovered, expected) };
}

/** What a compaction left behind, whether it finished or the power went. */
export interface CompactionResult {
  readonly recovered: Map<string, string>;
  readonly expected: Map<string, string>;
  /** False when the power went before the compaction was over. */
  readonly finished: boolean;
  /** True when the path names the new log, false when it still names the old. */
  readonly replaced: boolean;
}

/**
 * Run one seed's workload, compact it with the power cut in the middle of the
 * write after `cutAfter` others, crash and reopen. Every commit was acknowledged
 * before the compaction began, so the only legal outcome is the whole model.
 * Going through `cutAfter` = 0, 1, 2... until a run finishes covers every write a
 * compaction does; like {@link runSeed}, the arguments replay a run exactly.
 */
export function runCompaction(seed: number, cutAfter: number): CompactionResult {
  const fs = new SimFS(seed);
  const steps = generateWorkload(seed);
  const db = open({ path: WAL_PATH, fs });
  runWorkload(db, steps);
  const before = fs.durableBytes(WAL_PATH).length;

  fs.cutPowerAfter(cutAfter);
  let finished = true;
  try {
    db.compact();
  } catch {
    finished = false; // the power went; what that did is judged on what comes back
  }
  fs.crash();

  const recovered = dump(open({ path: WAL_PATH, fs }));
  const replaced = fs.durableBytes(WAL_PATH).length < before;
  return { recovered, expected: modelAfter(steps), finished, replaced };
}

/** `log` as v0.1.x wrote it: no file header, no checksum of a record's length. */
function headerless(log: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let at = 8; at < log.length;) {
    const end = at + 12 + new DataView(log.buffer).getUint32(at);
    out.push(...log.subarray(at, at + 4), ...log.subarray(at + 8, end));
    at = end;
  }
  return Uint8Array.from(out);
}

/** A log for an OPFS run to compact. */
export interface LogToCompact {
  readonly log: Uint8Array;
  /** What the log holds. */
  readonly holds: Map<string, string>;
  /** For {@link SimHandle}. A headerless file gets a header of eight bytes at
   * once, where in any other one byte changes. It relies on the disk not to part
   * them, as they are in the file's first sector. */
  readonly sector: number;
}

/**
 * The log that a seed's OPFS runs compact. The seeds take turns: one that was
 * written over and over, one that is shorter than what compaction makes of it
 * (many keys in one transaction, which then get a record each), and a headerless
 * one.
 */
export function logToCompact(seed: number): LogToCompact {
  const fs = new SimFS(seed);
  const manyAtOnce = { steps: 1, keys: 1000, maxOps: 100, abortRate: 0 };
  const steps = generateWorkload(seed, seed % 3 === 1 ? manyAtOnce : { steps: 40 });
  runWorkload(open({ path: WAL_PATH, fs }), steps);
  const log = fs.durableBytes(WAL_PATH);
  const old = seed % 3 === 2;
  return { log: old ? headerless(log) : log, holds: modelAfter(steps), sector: old ? 8 : 1 };
}

/** What a compaction on OPFS and the next open left behind, with the power gone
 * in the middle of both. */
export interface OpfsCompactionResult {
  readonly recovered: Map<string, string>;
  readonly expected: Map<string, string>;
  /** False when the power went before the compaction was over. */
  readonly finished: boolean;
  /** False when it went again before the next open was over. */
  readonly reopened: boolean;
  /** What the first crash left, before anything opened it. */
  readonly crashed: Uint8Array;
}

/**
 * {@link runCompaction} for the OPFS adapter, which replaces the log inside the
 * one file it has. The power goes in the middle of the call on the handle after
 * `cutAfter` others, and again after `cutAgainAfter` calls of the open that
 * follows, because that one may have a compaction to finish. `from` is only for
 * a caller that has the seed's log already.
 */
export function runOpfsCompaction(
  seed: number,
  cutAfter: number,
  cutAgainAfter: number,
  from = logToCompact(seed),
): OpfsCompactionResult {
  const handle = new SimHandle(seed, from.log, from.sector);
  const openIt = () => open({ path: WAL_PATH, fs: opfsFileSystem(handle) });

  /** True when `step` was over before the power went. Then the crash. */
  const survives = (calls: number, step: () => void): boolean => {
    handle.cutPowerAfter(calls);
    let over = true;
    try {
      step();
    } catch (error) {
      if (!String(error).includes("the power went")) throw error;
      over = false;
    }
    handle.crash();
    return over;
  };

  const db = openIt();
  const finished = survives(cutAfter, () => db.compact());
  const crashed = handle.bytes();
  const reopened = survives(cutAgainAfter, openIt);
  return { recovered: dump(openIt()), expected: from.holds, finished, reopened, crashed };
}

/** Render a string map as a stable, sorted `{k=v, ...}` for failure messages. */
function mapToString(map: Map<string, string>): string {
  return (
    "{" +
    [...map.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => `${key}=${value}`)
      .join(", ") +
    "}"
  );
}

/** A human-readable invariant-violation report that names the seed and gives a
 * one-line replay hint — the failing seed is all a maintainer needs to reproduce
 * the run exactly. */
export function describeFailure(result: SeedResult): string {
  return (
    `DST invariant violated for seed ${result.seed}: ` +
    `recovered ${mapToString(result.recovered)} != ` +
    `expected ${mapToString(result.expected)}. ` +
    `Replay with runSeed(${result.seed}).`
  );
}
