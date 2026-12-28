/**
 * simhandle.test.ts: SimHandle keeps what was flushed, and can leave what was
 * not in every state a disk may.
 *
 * The runs on the OPFS adapter (opfs.test.ts) are worth as much as what a crash
 * does here, so these pin that it can do its worst: lose a call and keep a later
 * one, keep the middle of a write, grow the file before its bytes are there.
 */
import { expect, test } from "bun:test";

import { SimHandle } from "./simhandle.ts";

const bytes = (...b: number[]): Uint8Array => Uint8Array.from(b);
const text = (handle: SimHandle): string => [...handle.bytes()].join(" ");

/** Every state a crash can leave of what `calls` does to a file of four ones. */
function outcomes(calls: (handle: SimHandle) => void, sector?: number): string[] {
  const seen = new Set<string>();
  for (let seed = 0; seed < 2000; seed++) {
    const handle = new SimHandle(seed, bytes(1, 1, 1, 1), sector);
    calls(handle);
    handle.crash();
    seen.add(text(handle));
  }
  return [...seen].sort();
}

test("it reads and writes as a sync access handle does", () => {
  const handle = new SimHandle(0);
  expect(handle.write(bytes(1, 2, 3))).toBe(3); // at 0 when nothing else is said
  handle.write(bytes(9), { at: 1 });
  handle.write(bytes(7), { at: 5 });
  expect(text(handle)).toBe("1 9 3 0 0 7");
  handle.truncate(4);
  expect(handle.getSize()).toBe(4);
  const buffer = new Uint8Array(3);
  expect(handle.read(buffer, { at: 2 })).toBe(2);
  expect([...buffer]).toEqual([3, 0, 0]);
  expect(handle.read(buffer)).toBe(3);
  handle.close();
  expect(text(handle)).toBe("1 9 3 0"); // the file outlives the handle
});

test("what was flushed survives every crash, and the seed replays it", () => {
  const run = (seed: number): string => {
    const handle = new SimHandle(seed, bytes(1, 2));
    handle.write(bytes(3, 4), { at: 2 });
    handle.flush();
    handle.write(bytes(5, 6, 7, 8), { at: 4 });
    handle.crash();
    return text(handle);
  };
  for (let seed = 0; seed < 50; seed++) {
    expect(run(seed)).toStartWith("1 2 3 4");
    expect(run(seed)).toBe(run(seed));
  }
});

test("a crash loses any call since the last flush, also one in front of another that it keeps", () => {
  const seen = outcomes((handle) => {
    handle.write(bytes(2), { at: 0 });
    handle.write(bytes(3), { at: 3 });
    handle.truncate(3);
  });
  expect(seen).toEqual(["1 1 1", "1 1 1 1", "1 1 1 3", "2 1 1", "2 1 1 1", "2 1 1 3"]);
});

test("a crash tears a write, and the file may have its new size before the bytes", () => {
  const write = (handle: SimHandle): unknown => handle.write(bytes(2, 3, 4), { at: 3 }); // two of them past its end
  const atItsEnd = [
    ["1 1 1 1", "1 1 1 1 0", "1 1 1 1 0 0"], // nothing got there but, at most, the size
    ["1 1 1 2", "1 1 1 2 0", "1 1 1 2 0 0"],
    ["1 1 1 2 3", "1 1 1 2 3 0"],
    ["1 1 1 2 3 4"],
  ].flat();
  const onlyAtItsEnd = outcomes((handle) => {
    handle.tears = "at the end";
    write(handle);
  });
  expect(onlyAtItsEnd).toEqual(atItsEnd.sort());
  const inFront = ["1 1 1 1 3", "1 1 1 1 3 0", "1 1 1 1 3 4", "1 1 1 1 0 4"];
  expect(outcomes(write)).toEqual([...atItsEnd, ...inFront].sort());
  // What lies in one sector stays together: the first byte is in one, the other two are in the next.
  expect(outcomes(write, 4)).toEqual(
    ["1 1 1 1", "1 1 1 1 0", "1 1 1 1 0 0", "1 1 1 2", "1 1 1 2 0", "1 1 1 2 0 0", "1 1 1 1 3 4", "1 1 1 2 3 4"].sort(),
  );
});

test("the power goes in the middle of a call, and no other works until the crash", () => {
  const cut = (call: (handle: SimHandle) => void): string[] =>
    outcomes((handle) => {
      handle.cutPowerAfter(1);
      handle.write(bytes(2), { at: 0 });
      expect(() => call(handle)).toThrow("simhandle: the power went");
      expect(() => handle.flush()).toThrow("simhandle: there is no power");
    });
  expect(cut((handle) => handle.flush())).toEqual(["1 1 1 1", "2 1 1 1"]);
  expect(cut((handle) => handle.truncate(3))).toEqual(["1 1 1", "1 1 1 1", "2 1 1", "2 1 1 1"]);
  expect(cut((handle) => handle.write(bytes(3), { at: 3 }))).toEqual(["1 1 1 1", "1 1 1 3", "2 1 1 1", "2 1 1 3"]);
  const handle = new SimHandle(0);
  handle.cutPowerAfter(0);
  expect(() => handle.flush()).toThrow();
  handle.crash();
  expect(handle.write(bytes(1, 2))).toBe(2);
});

test("a call fails on command, with some of its work done, and the others do not", () => {
  const seen = new Set<string>();
  for (let seed = 0; seed < 100; seed++) {
    const handle = new SimHandle(seed, bytes(1, 1, 1));
    handle.failAfter(0, 2, 3);
    expect(() => handle.write(bytes(2, 2))).toThrow("simhandle: injected fault");
    expect(handle.write(bytes(3), { at: 2 })).toBe(1);
    expect(() => handle.flush()).toThrow("simhandle: injected fault");
    expect(() => handle.truncate(2)).toThrow("simhandle: injected fault");
    handle.flush();
    seen.add(text(handle));
  }
  expect([...seen].sort()).toEqual(["1 1", "1 1 3", "2 1", "2 1 3", "2 2", "2 2 3"]);
});

/** Each count that a call may return which did `done` of three bytes and then failed. */
const anyCount = (done: number): string[] => [0, 1, 2, 3, done + 30_698].map((count) => `${done}: ${count}`);

test("a quiet handle throws nothing for a write that fails, and returns any count", () => {
  const seen = new Set<string>();
  const claims = new Set<string>();
  for (let seed = 0; seed < 2000; seed++) {
    const handle = new SimHandle(seed, bytes(1, 1));
    handle.quiet = true;
    handle.failAfter(0, 2, 3);
    const claimed = handle.write(bytes(2, 3, 4), { at: 3 }); // behind a gap, which shows whether it did anything
    claims.add(`${Math.max(0, handle.getSize() - 3)}: ${claimed}`);
    seen.add(text(handle));
    expect(handle.failures).toBe(1);
    expect(handle.write(bytes(5))).toBe(1);
    expect(() => handle.flush()).toThrow("simhandle: injected fault");
    expect(() => handle.truncate(2)).toThrow("simhandle: injected fault");
    expect(handle.failures).toBe(3);
  }
  expect([...seen].sort()).toEqual(["1 1", "1 1 0 2", "1 1 0 2 3", "1 1 0 2 3 4"]);
  // One that did it all has not failed if it says so.
  const didAll = anyCount(3).map((claim) => (claim === "3: 3" ? "3: 4" : claim));
  expect([...claims].sort()).toEqual([...[0, 1, 2].flatMap(anyCount), ...didAll].sort());
});

test("a quiet write that fails never returns what was asked if the bytes that are missing were there before", () => {
  const claims = new Set<string>();
  for (let seed = 0; seed < 2000; seed++) {
    const handle = new SimHandle(seed, bytes(1, 1, 1));
    handle.quiet = true;
    handle.failAfter(0);
    const claimed = handle.write(bytes(2, 1, 1));
    claims.add(`${text(handle)}: ${claimed === 3 ? "all" : "another"}`);
  }
  // The first byte is a new one. Without it the write can say that it did all, and with it no more.
  expect([...claims].sort()).toEqual(["1 1 1: all", "1 1 1: another", "2 1 1: another"]);
});

test("reads fail on command, each with a part of the bytes and any count", () => {
  const brought = new Set<string>();
  const claims = new Set<string>();
  for (let seed = 0; seed < 2000; seed++) {
    const handle = new SimHandle(seed, bytes(1, 2, 3));
    handle.failReadsAfter(1, 2);
    const reads = [0, 0, 0, 0].map(() => {
      const buffer = new Uint8Array(3);
      return { count: handle.read(buffer), came: buffer.filter((byte) => byte > 0).length, found: buffer.join(" ") };
    });
    expect(handle.failures).toBe(2);
    for (const nth of [0, 3]) expect(reads[nth]).toEqual({ count: 3, came: 3, found: "1 2 3" });
    for (const { count, came, found } of reads.slice(1, 3)) {
      brought.add(found);
      claims.add(`${came}: ${count}`);
    }
  }
  expect([...brought].sort()).toEqual(["0 0 0", "1 0 0", "1 2 0"]);
  expect([...claims].sort()).toEqual([0, 1, 2].flatMap(anyCount).sort());
});

test("no later flush brings to the disk what a failed one gave up, though it reads back", () => {
  const seen = outcomes((handle) => {
    handle.write(bytes(2, 3), { at: 3 });
    handle.failAfter(0);
    expect(() => handle.flush()).toThrow("simhandle: injected fault");
    handle.write(bytes(4), { at: 0 });
    handle.flush();
    expect(text(handle)).toBe("4 1 1 2 3");
  });
  // The size is not a part of what is given up.
  expect(seen).toEqual(["4 1 1 1 0", "4 1 1 1 3", "4 1 1 2 0", "4 1 1 2 3"]);
});

test("a read finds nothing on command, once", () => {
  const handle = new SimHandle(0, bytes(1, 2));
  handle.endReadAfter(1);
  expect([0, 0, 0].map(() => handle.read(new Uint8Array(2)))).toEqual([2, 0, 2]);
});
