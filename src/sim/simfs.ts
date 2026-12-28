/**
 * simfs.ts — SimFS, the seeded crash-injecting filesystem for DST (DESIGN.md
 * section 6.4 / plan S2).
 *
 * SimFS is a TEST HARNESS, not shipped code: it is excluded from the build
 * (tsconfig.build.json) and never reaches the npm package. It implements the
 * kernel's {@link FileSystem}/{@link WalFile} seam entirely in memory so the
 * write-ahead log's crash/recovery path can be tortured without a real disk.
 *
 * The durability model is the whole point and is deliberately literal. Each
 * simulated file holds two byte pools:
 *
 *   - `durable`  bytes confirmed by an fsync. They ALWAYS survive a crash.
 *   - `pending`  bytes appended since the last fsync. A crash keeps only a
 *                seeded-length PREFIX of them — the "torn tail" — and discards
 *                the rest, or leaves zeros in its place: the file's new size
 *                can reach the disk before its bytes do.
 *
 * That is the exact POSIX append+fsync guarantee the WAL relies on: a crash can
 * only ever damage the last, un-fsync'd record, so recovery can trust every
 * record up to the first torn/corrupt one. Everything is driven by a seeded
 * PRNG, so any failure is replayable byte-for-byte from its seed.
 *
 * An fsync that FAILS is worse than one that never ran ("fsyncgate"): Linux gives
 * the bytes up but keeps showing them, so they read back until the crash and no
 * later fsync writes them. What was written behind them survives, and they are a
 * hole of zeros in front of it.
 *
 * A file that is to replace another (compaction) has the same two pools and no
 * path until its commit(), so one put in place without an fsync is torn too.
 */
import type { FileSystem, RewriteFile, WalFile } from "../core.ts";
import { mulberry32 } from "./prng.ts";

/** The persisted state of one simulated file: fsync'd bytes plus the not-yet
 * durable tail. See the module comment for the crash semantics. */
interface SimFile {
  durable: number[];
  pending: number[];
  /** Offsets of the bytes a failed fsync gave up: readable until the crash. */
  readonly lost: Set<number>;
}

/**
 * A seeded, in-memory filesystem that can simulate crashes and inject IO
 * faults. Construct it with a seed, open files through the {@link FileSystem}
 * interface (so the kernel drives it exactly as it would a real disk), then
 * call {@link SimFS.crash} / {@link SimFS.corrupt} / {@link SimFS.armShortRead}
 * to torture recovery.
 */
export class SimFS implements FileSystem {
  private readonly random: () => number;
  private readonly files = new Map<string, SimFile>();
  /** Reads left before one returns a seeded-short prefix; see
   * {@link SimFS.armShortRead}. */
  private readsUntilShort = Infinity;
  /** When set, the NEXT append persists only a seeded STRICT prefix of its
   * bytes — possibly EMPTY (the write failed before anything reached disk),
   * never the full record — then throws, modelling ENOSPC/EIO cutting a write
   * short at an arbitrary point including before it started. */
  private appendErrorArmed = false;
  /** When set, the NEXT fsync throws and gives the pending bytes up, modelling a
   * durability point that failed after the write. */
  private fsyncErrorArmed = false;
  /** Writes (append, fsync, commit) left before the power goes; see
   * {@link SimFS.cutPowerAfter}. */
  private writesLeft = Infinity;

  constructor(seed: number) {
    this.random = mulberry32(seed);
  }

  open(path: string): WalFile {
    let file = this.files.get(path);
    if (file === undefined) {
      file = { durable: [], pending: [], lost: new Set() };
      this.files.set(path, file);
    }
    return this.handle(path, file);
  }

  private handle(path: string, f: SimFile): WalFile {
    return {
      size: () => f.durable.length + f.pending.length,
      read: (offset, length) => this.readFrom(f, offset, length),
      append: (b) => {
        const cut = this.powerFails();
        if (cut || this.appendErrorArmed) {
          this.appendErrorArmed = false;
          // A STRICT prefix, never the full record. kept may be ZERO — a
          // failure before any byte reached the disk is as real an ENOSPC
          // outcome as a mid-record tear, and the seeded range covers both.
          // (The deterministic poisoned-tail case, which needs a non-empty
          // tear, is pinned separately in core.hardening.test.ts.)
          const kept = Math.floor(this.random() * b.length);
          for (const byte of b.subarray(0, kept)) f.pending.push(byte);
          throw new Error(cut ? "simfs: the power went" : "simfs: injected append fault (ENOSPC)");
        }
        for (const byte of b) f.pending.push(byte);
      },
      fsync: () => {
        // Cut short, it leaves the bytes pending: any prefix may have got there.
        if (this.powerFails()) throw new Error("simfs: the power went");
        if (this.fsyncErrorArmed) {
          this.fsyncErrorArmed = false;
          for (let i = 0; i < f.pending.length; i++) f.lost.add(f.durable.length + i);
          throw new Error("simfs: injected fsync fault (EIO)");
        }
        f.durable = f.durable.concat(f.pending);
        f.pending = [];
      },
      truncate: (length) => this.truncateTo(f, length),
      // A real close() does NOT make pending bytes durable; only fsync does.
      // The pools persist on the SimFS across close/reopen, like a real file.
      close: () => {},
      rewrite: () => this.rewrite(path),
    };
  }

  private rewrite(path: string): RewriteFile {
    const fresh: SimFile = { durable: [], pending: [], lost: new Set() };
    return {
      ...this.handle(path, fresh),
      commit: () => {
        // One step, as the seam promises: cut short, it has happened or it has not.
        const cut = this.powerFails();
        if (!cut || this.random() < 0.5) this.files.set(path, fresh);
        if (cut) throw new Error("simfs: the power went");
      },
    };
  }

  /**
   * Let `writes` more writes (append, fsync, commit) complete and cut the power
   * in the middle of the next one: it does a seeded part of its work and throws.
   * Every later one throws and does nothing, until {@link SimFS.crash} settles
   * what the disk holds and the power is back.
   */
  cutPowerAfter(writes: number): void {
    this.writesLeft = writes;
  }

  /** Count one write down; true when the power goes in the middle of it. */
  private powerFails(): boolean {
    if (this.writesLeft < 0) throw new Error("simfs: there is no power");
    return this.writesLeft-- === 0;
  }

  /** Arm a one-shot append fault: the next {@link WalFile.append} persists a
   * seeded strict prefix of its bytes (possibly none of them) and throws.
   * A non-empty prefix is exactly the poisoned-tail scenario the kernel's
   * failure latch exists for (audit finding B3 / fsyncgate); an empty one is
   * the clean-failure variant the latch must also survive. */
  armAppendError(): void {
    this.appendErrorArmed = true;
  }

  /** Arm a one-shot fsync fault: the next {@link WalFile.fsync} throws, and the
   * appended bytes can be read until the crash but are never written. */
  armFsyncError(): void {
    this.fsyncErrorArmed = true;
  }

  /**
   * Simulate a process/power crash. For every open file the fsync'd bytes are
   * kept in full and the un-fsync'd tail is truncated to a seeded length in
   * [0, pending.length] — modelling the last append being torn anywhere from
   * "nothing reached disk" to "all of it did". Every other time, on average, only
   * a prefix of that was written and the rest of it is zeros. What is kept becomes
   * durable (it is what survived); the rest is gone. Bytes a failed fsync gave up
   * were never written, so where the file reaches past them they are zeros.
   */
  crash(): void {
    this.writesLeft = Infinity;
    for (const f of this.files.values()) {
      const kept = f.pending.slice(0, Math.floor(this.random() * (f.pending.length + 1)));
      if (this.random() < 0.5) kept.fill(0, Math.floor(this.random() * (kept.length + 1)));
      f.durable = f.durable.concat(kept);
      f.pending = [];
      for (const offset of f.lost) if (offset < f.durable.length) f.durable[offset] = 0;
      f.lost.clear();
    }
  }

  /**
   * Flip every bit of one durable byte, simulating on-disk corruption (bit
   * rot, a torn sector). The record containing that byte then fails its CRC
   * check, so recovery drops it as a damaged tail. Throws on an unknown path or
   * an offset outside the durable region.
   */
  corrupt(path: string, offset: number): void {
    const f = this.fileAt(path);
    const original = f.durable[offset];
    if (original === undefined) {
      throw new Error(`simfs: corrupt offset ${offset} out of range for "${path}"`);
    }
    f.durable[offset] = original ^ 0xff;
  }

  /** Arm a one-shot short read: the {@link WalFile.read} after `reads` others
   * returns a seeded-short prefix of what was asked for, then normal reads resume.
   * Models a read() syscall that returns fewer bytes than requested. */
  armShortRead(reads = 0): void {
    this.readsUntilShort = reads;
  }

  /** The durable (crash-surviving) bytes of `path`, for test inspection. */
  durableBytes(path: string): Uint8Array {
    return Uint8Array.from(this.fileAt(path).durable);
  }

  private readFrom(f: SimFile, offset: number, length: number): Uint8Array {
    const content = f.durable.concat(f.pending);
    let end = Math.min(offset + length, content.length);
    if (this.readsUntilShort-- === 0) {
      this.readsUntilShort = Infinity;
      // Return strictly fewer than the bytes available from `offset`.
      end = offset + Math.floor(this.random() * (end - offset));
    }
    return Uint8Array.from(content.slice(offset, end));
  }

  private truncateTo(f: SimFile, length: number): void {
    if (length >= f.durable.length + f.pending.length) return; // nothing to drop
    for (const offset of f.lost) if (offset >= length) f.lost.delete(offset);
    if (length <= f.durable.length) {
      f.durable.length = length;
      f.pending = [];
    } else {
      f.pending.length = length - f.durable.length;
    }
  }

  private fileAt(path: string): SimFile {
    const f = this.files.get(path);
    if (f === undefined) throw new Error(`simfs: no file at "${path}"`);
    return f;
  }
}
