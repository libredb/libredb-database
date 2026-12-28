/**
 * simhandle.ts: SimHandle, an OPFS sync access handle that loses power and
 * fails on command.
 *
 * SimFS stands in for the kernel's filesystem seam, so it cannot see what an
 * adapter does below that seam. The OPFS adapter does something there that a
 * crash could turn into the loss of everything: it compacts the log inside the
 * one file it has. So this one stands in for the browser's handle, and the
 * adapter itself runs on it, with the kernel on top. Like SimFS it is a TEST
 * HARNESS, excluded from the build and driven by a seed that replays a run.
 *
 * What was flushed is on the disk. Every call since is in doubt, each for
 * itself: nothing says in which order the disk takes them, or that it takes one
 * whole. That is more than the torn tail SimFS knows, because the adapter does
 * not only append. It writes all over the file, and has nothing but flush() to
 * say what comes before what.
 *
 * A flush that FAILS is worse than one that never ran, as in SimFS: what the
 * disk did not take is given up, but reads back until the crash.
 *
 * A write that fails throws, as in Chromium and Safari, or when the handle is
 * `quiet` returns a number that may be any, as in Firefox.
 */
import type { SyncAccessHandle } from "../adapter/opfs.ts";
import { mulberry32 } from "./prng.ts";

/** One call that changes the file: `bytes` written at `at`, of which those from
 * `from` to `to` can get to the disk, or without them the file cut to `at`. */
interface Change {
  readonly at: number;
  readonly bytes?: Uint8Array;
  readonly from: number;
  readonly to: number;
}

/** `file` after `change`. It reaches as far as `length` bytes of a write, and
 * where there is nothing it reads as zeros. */
function changed(file: Uint8Array, change: Change, length = change.bytes?.length ?? 0): Uint8Array {
  const { at, bytes, from, to } = change;
  const out = new Uint8Array(bytes === undefined ? at : Math.max(file.length, at + length));
  out.set(file.subarray(0, out.length));
  if (bytes !== undefined) out.set(bytes.subarray(from, to), at + from);
  return out;
}

/** See the module comment. The file outlives a crash and a close, so that one
 * SimHandle serves every open of it. */
export class SimHandle implements SyncAccessHandle {
  private readonly random: () => number;
  /** What the disk holds for certain. */
  private disk: Uint8Array;
  /** What a read finds: that, and every change since. */
  private file: Uint8Array;
  /** The changes since the last flush, in order. */
  private inDoubt: Change[] = [];
  /** Changing calls (write, truncate, flush) left before the power goes. */
  private callsLeft = Infinity;
  /** The changing calls that are to fail, by how many come before each. */
  private faults: number[] = [];
  /** Reads left before one that finds nothing. */
  private readsLeft = Infinity;
  /** Reads left before those that fail, and how many do. */
  private readsBeforeFault = Infinity;
  private readFaults = 0;
  /** How many calls failed on command so far. */
  failures = 0;
  /** Whether a write that fails throws nothing and returns any count. A cut or a flush always throws. */
  quiet = false;
  /** Which part of a write gets to the disk when only a part does: any, or the
   * beginning, which is what the kernel takes for granted of a commit's. */
  tears: "anywhere" | "at the end" = "anywhere";

  /** `sector` is how many bytes, from a multiple of it on, the disk writes
   * together or not at all. */
  constructor(
    seed: number,
    content: Uint8Array = new Uint8Array(),
    private readonly sector = 1,
  ) {
    this.random = mulberry32(seed);
    this.disk = content;
    this.file = content;
  }

  getSize(): number {
    return this.file.length;
  }

  read(buffer: Uint8Array, options?: { at?: number }): number {
    if (this.readsLeft-- === 0) return 0;
    const at = options?.at ?? 0;
    const found = this.file.subarray(at, at + buffer.length);
    if (this.readsBeforeFault > 0) {
      this.readsBeforeFault--;
    } else if (this.readFaults > 0) {
      this.readFaults--;
      this.failures++;
      const came = Math.floor(this.random() * found.length);
      buffer.set(found.subarray(0, came));
      return this.claimed(came, buffer.length);
    }
    buffer.set(found);
    return found.length;
  }

  write(buffer: Uint8Array, options?: { at?: number }): number {
    const cut = this.powerFails();
    const whole = { at: options?.at ?? 0, bytes: buffer.slice(), from: 0, to: buffer.length };
    if (this.nextFails()) {
      const to = this.quiet && this.random() < 0.5 ? 0 : this.torn(whole).to; // it got as far as this
      const same = whole.bytes.subarray(to).every((byte, i) => byte === this.file[whole.at + to + i]);
      if (to > 0 || !this.quiet) this.change({ ...whole, bytes: whole.bytes.subarray(0, to), to });
      if (!this.quiet) throw new Error("simhandle: injected fault");
      // Not exactly what was asked if the bytes that are missing were there before. After a flush that failed, such a
      // write looks in every way like one that worked, and if the power goes then, nothing could have told.
      const claimed = this.claimed(to, buffer.length);
      return claimed === buffer.length && same ? claimed + 1 : claimed;
    }
    this.change(whole);
    if (cut) throw new Error("simhandle: the power went");
    return buffer.length;
  }

  truncate(newSize: number): void {
    const cut = this.powerFails();
    const fails = this.nextFails();
    if (!fails || this.random() < 0.5) this.change({ at: newSize, from: 0, to: 0 });
    if (fails) throw new Error("simhandle: injected fault");
    if (cut) throw new Error("simhandle: the power went");
  }

  flush(): void {
    if (this.powerFails()) throw new Error("simhandle: the power went"); // it all stays in doubt
    if (this.nextFails()) {
      // Of each write a part at most is still to come. A cut is not given up.
      this.inDoubt = this.inDoubt.map((change) => this.torn(change));
      throw new Error("simhandle: injected fault");
    }
    for (const change of this.inDoubt) this.disk = changed(this.disk, change);
    this.inDoubt = [];
  }

  close(): void {}

  /** What a read finds, for a test to look at. */
  bytes(): Uint8Array {
    return this.file;
  }

  /** Let `calls` more changing calls complete and cut the power in the middle of
   * the next one, which is then in doubt like all since the last flush. Every
   * later one throws, until {@link SimHandle.crash} settles what is left. */
  cutPowerAfter(calls: number): void {
    this.callsLeft = calls;
  }

  /** Make changing calls fail, each given by how many come before it. One that
   * fails may have done some of its work. */
  failAfter(...calls: number[]): void {
    this.faults = calls;
  }

  /** Let `reads` more reads complete and have the next one find nothing, as if
   * the file ended there. */
  endReadAfter(reads: number): void {
    this.readsLeft = reads;
  }

  /** Let `reads` more reads complete and have the `times` after them fail as in
   * Firefox: each brings a part, throws nothing and returns any count. */
  failReadsAfter(reads: number, times: number): void {
    this.readsBeforeFault = reads;
    this.readFaults = times;
  }

  /**
   * The crash: settle each change in doubt, and bring the power back. It got to
   * the disk, or it did not, or a part of a write did, and the file may already
   * be as long as with more of it, which then reads as zeros.
   */
  crash(): void {
    for (const change of this.inDoubt) {
      const fate = this.random();
      if (fate < 1 / 3) continue;
      const part = fate < 2 / 3 ? change : this.torn(change);
      const length = change.bytes?.length ?? 0;
      this.disk = changed(this.disk, part, part.to + Math.floor(this.random() * (length - part.to + 1)));
    }
    this.inDoubt = [];
    this.file = this.disk;
    this.callsLeft = Infinity;
  }

  /** What a call returns that did `done` bytes of `asked` and then failed: all,
   * or far too much, or any number up to all. */
  private claimed(done: number, asked: number): number {
    return [asked, done + 30_698, Math.floor(this.random() * (asked + 1))][Math.floor(this.random() * 3)] as number;
  }

  /** A write of which only a part gets to the disk. */
  private torn(change: Change): Change {
    const { at, from, to } = change;
    /** A byte of the write up to `end`, or `end` itself, where a sector begins. */
    const edge = (end: number): number => {
      const byte = from + Math.floor(this.random() * (end - from + 1));
      return byte === end ? end : Math.max(from, byte - ((at + byte) % this.sector));
    };
    const end = edge(to);
    return { ...change, from: this.tears === "anywhere" ? edge(end) : from, to: end };
  }

  private change(change: Change): void {
    this.inDoubt.push(change);
    this.file = changed(this.file, change);
  }

  /** Count one changing call down; true when the power goes in the middle of it. */
  private powerFails(): boolean {
    if (this.callsLeft < 0) throw new Error("simhandle: there is no power");
    return this.callsLeft-- === 0;
  }

  /** True when this call is one of those that are to fail. */
  private nextFails(): boolean {
    const due = this.faults.includes(0);
    if (due) this.failures++;
    this.faults = this.faults.filter((calls) => calls > 0).map((calls) => calls - 1);
    return due;
  }
}
