/**
 * core.blocks.test.ts: the store is a list of sorted blocks.
 *
 * Nothing a caller sees may depend on where one block ends and the next begins. So
 * there are three kinds of tests here: the shape that the kernel promises itself, on
 * what recover() returns; random histories against a model that knows no blocks; and
 * writes that stop half way, which have to leave the list as it was.
 */
import { expect, spyOn, test } from "bun:test";

import { open, recover, type Transaction } from "./core.ts";
import { mulberry32 } from "./sim/prng.ts";
import { SimFS } from "./sim/simfs.ts";

const WAL = "wal";
/** As in the kernel, written down again so that a change of it is noticed here. */
const BLOCK_SIZE = 128;

/** A number as a key, and back. The order of the numbers is the order of the keys. */
const key = (n: number): Uint8Array => Uint8Array.of(n >>> 8, n & 0xff);
const number = (bytes: Uint8Array): number => bytes.reduce((sum, byte) => sum * 256 + byte, 0);
const LOWEST = new Uint8Array();
const HIGHEST = new Uint8Array(3).fill(0xff);

/** The entries of a range as `key=value`, both as numbers, one after another. */
const rows = (tx: Transaction, start: Uint8Array = LOWEST, end: Uint8Array = HIGHEST): string =>
  Array.from(tx.getRange(start, end), (entry) => `${number(entry.key)}=${number(entry.value)}`).join(" ");

/** The numbers from `from` up to but not including `to`. */
const span = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, i) => from + i);

/** `numbers` in an order that `rng` chooses. */
function shuffled(numbers: number[], rng: () => number): number[] {
  return numbers
    .map((n) => ({ n, at: rng() }))
    .sort((a, b) => a.at - b.at)
    .map(({ n }) => n);
}

// --- the shape ---

/** What recover() makes of the log on `fs`, as numbers, with the promises about it checked. */
function blocksOf(fs: SimFS): number[][] {
  const blocks = recover(fs.open(WAL)).blocks.map((entries) => entries.map((entry) => number(entry.key)));
  for (const { length } of blocks) {
    expect(length).toBeGreaterThanOrEqual(1);
    expect(length).toBeLessThanOrEqual(BLOCK_SIZE);
  }
  return blocks;
}

for (const [order, keys] of [
  ["ascending", span(0, 1000)],
  ["descending", span(0, 1000).reverse()],
  ["random", shuffled(span(0, 1000), mulberry32(1))],
] as const) {
  test(`1,000 records written in ${order} order are recovered in full, sorted blocks`, () => {
    const fs = new SimFS(1);
    const db = open({ path: WAL, fs });
    db.transact((tx) => keys.forEach((n) => tx.set(key(n), key(n))));
    const blocks = blocksOf(fs);
    expect(blocks.flat()).toEqual(span(0, 1000)); // strict key order over all blocks, and nothing missing
    expect(blocks.length).toBeLessThanOrEqual(1000 / 32);

    // The lower 850 empty whole blocks, and 50 of the others only make some shorter.
    db.transact((tx) =>
      [...span(0, 850), ...span(850, 950).filter((n) => n % 2 === 0)].forEach((n) => tx.delete(key(n))),
    );
    // None of the blocks is left empty, so there are at most as many as entries.
    expect(blocksOf(fs).flat()).toEqual([...span(850, 950).filter((n) => n % 2 === 1), ...span(950, 1000)]);
  });
}

test("a block takes 128 entries and is cut in halves by the next one", () => {
  const fs = new SimFS(1);
  const db = open({ path: WAL, fs });
  db.transact((tx) => span(0, 128).forEach((n) => tx.set(key(n), key(n))));
  expect(blocksOf(fs).map(({ length }) => length)).toEqual([128]);
  db.transact((tx) => tx.set(key(128), key(128)));
  expect(blocksOf(fs).map(({ length }) => length)).toEqual([64, 65]);
});

test("recovery copies a block only to cut it in two, and at each power of two when it shrinks", () => {
  const fs = new SimFS(1);
  const db = open({ path: WAL, fs });
  /** How many copies of arrays one recovery of the log makes, and how long the blocks are that it returns. */
  const recovered = (): { copies: number; blocks: number[] } => {
    const file = fs.open(WAL);
    const log = file.read(0, file.size()); // beforehand, because SimFS copies an array for each read
    file.read = (offset, length) => log.subarray(offset, offset + length);
    const slice = spyOn(Array.prototype, "slice");
    try {
      const { blocks } = recover(file);
      return { copies: slice.mock.calls.length, blocks: blocks.map(({ length }) => length) };
    } finally {
      slice.mockRestore();
    }
  };
  db.transact((tx) => shuffled(span(0, 1000), mulberry32(1)).forEach((n) => tx.set(key(n), key(n))));
  const { copies, blocks } = recovered();
  expect(blocks.length).toBeGreaterThan(1000 / BLOCK_SIZE);
  expect(copies).toBe(2 * (blocks.length - 1)); // a cut takes two and makes one block more
  // Overwrites copy nothing, and these deletes leave no block empty.
  db.transact((tx) => span(0, 1000).forEach((n) => (n % 64 === 0 ? tx.set(key(n), key(7)) : tx.delete(key(n)))));
  const after = recovered();
  expect(after.blocks.length).toBe(blocks.length);
  const passed = blocks.flatMap((from, i) =>
    [64, 32, 16, 8, 4, 2, 1].filter((n) => n < from && n >= (after.blocks[i] ?? 0)),
  );
  expect(after.copies).toBe(copies + passed.length);
});

test("what is left of a block does not keep the memory of a full one", () => {
  // In a process of its own, because the heap of this one belongs to all tests.
  const run = `
    import { heapStats } from "bun:jsc";
    import { open } from ${JSON.stringify(new URL("./core.ts", import.meta.url).href)};
    import { SimFS } from ${JSON.stringify(new URL("./sim/simfs.ts", import.meta.url).href)};
    const key = (n) => Uint8Array.of(n >>> 16, n >>> 8, n);
    const heap = () => (Bun.gc(true), heapStats().heapSize);
    /** The heap that 2,000 records take after an open, when the log had \`oneIn\` times as many once. */
    const held = (oneIn) => {
      const fs = new SimFS(1);
      const db = open({ path: "wal", fs });
      const keys = Array.from({ length: 2000 * oneIn }, (_, n) => n);
      db.transact((tx) => keys.forEach((n) => tx.set(key(n), key(n))));
      db.transact((tx) => keys.forEach((n) => n % oneIn !== 0 && tx.delete(key(n))));
      db.close();
      const before = heap();
      const again = open({ path: "wal", fs });
      const after = heap();
      again.close();
      return after - before;
    };
    console.log(JSON.stringify([held(1), held(64)]));
  `;
  const child = Bun.spawnSync([process.execPath, "-e", run], { timeout: 60_000, killSignal: "SIGKILL" });
  expect(child.stderr.toString()).toBe("");
  const [dense, sparse] = JSON.parse(child.stdout.toString()) as [number, number];
  expect(sparse).toBeLessThan(2 * dense); // 4.3 times as much when an array keeps the room it had
}, 60_000);

// --- the model ---

test("random histories answer like a sorted map", () => {
  const seen = { aborted: 0, emptied: 0, most: 0, kept: 0 };
  for (let seed = 0; seed < 50; seed++) {
    const rng = mulberry32(seed);
    const int = (n: number): number => Math.floor(rng() * n);
    const space = [40, 400, 4000][seed % 3] as number;
    const shape = seed % 4;
    let next = 0;
    // Only even numbers become keys, so that an odd one is a bound that is not there.
    const pick = (): number => {
      if (shape === 0) return 2 * (next++ % space);
      if (shape === 1) return 2 * (space - 1 - (next++ % space));
      if (shape === 2) return 2 * int(space);
      return 2 * (int(4) * (space / 4) + int(space / 10)); // four clusters
    };

    const fs = new SimFS(seed);
    let db = open({ path: WAL, fs });
    let model = new Map<number, number>();
    const expected = (of: Map<number, number>, start = 0, end = Infinity): string =>
      [...of]
        .filter(([n]) => n >= start && n < end)
        .sort(([a], [b]) => a - b)
        .map(([n, value]) => `${n}=${value}`)
        .join(" ");
    let kept: { tx: Transaction; answer: string } | undefined;

    for (let step = 0; step < 20; step++) {
      const at = `seed ${seed}, step ${step}`;
      const after = new Map(model);
      const abort = rng() < 0.2;
      const removing = rng() < 0.3 ? 0.8 : 0.2;
      const work = (tx: Transaction): void => {
        for (let ops = 1 + int(rng() < 0.5 ? 8 : 600); ops > 0; ops--) {
          const n = pick();
          if (rng() < removing) {
            tx.delete(key(n));
            after.delete(n);
          } else {
            const value = int(65536);
            tx.set(key(n), key(value));
            after.set(n, value);
          }
        }
        if (rng() < 0.2) {
          // Longer than any block, so that it takes whole ones out.
          const from = 2 * int(space);
          for (let n = from; n < from + 600; n += 2) {
            tx.delete(key(n));
            if (after.delete(n)) seen.emptied++;
          }
        }
        expect(rows(tx), `${at}, in the transaction`).toBe(expected(after));
        if (abort) throw new Error("abort");
        if (rng() < 0.3) kept = { tx, answer: expected(after) };
      };
      if (abort) {
        expect(() => db.transact(work), at).toThrow("abort");
        seen.aborted++;
      } else {
        db.transact(work);
        model = after;
      }
      seen.most = Math.max(seen.most, model.size);

      if (rng() < 0.1) db.compact();
      if (rng() < 0.1) db = open({ path: WAL, fs });
      db.transact((tx) => {
        expect(rows(tx), at).toBe(expected(model));
        for (let i = 0; i < 8; i++) {
          // Bounds that are there, that are not, and now and then the wrong way round.
          const [start, end] = [int(2 * space), int(2 * space)];
          expect(rows(tx, key(start), key(end)), `${at}, from ${start} to ${end}`).toBe(expected(model, start, end));
          const value = tx.get(key(start));
          expect(value && number(value), `${at}, get ${start}`).toBe(model.get(start));
        }
      });
      // A transaction that is over still answers from its own snapshot.
      if (kept !== undefined && rng() < 0.3) {
        expect(rows(kept.tx), `${at}, kept`).toBe(kept.answer);
        seen.kept++;
      }
    }
  }
  // The runs are only worth something if all of this happened.
  expect(seen.aborted).toBeGreaterThan(100);
  expect(seen.emptied).toBeGreaterThan(10 * BLOCK_SIZE);
  expect(seen.most).toBeGreaterThan(10 * BLOCK_SIZE);
  expect(seen.kept).toBeGreaterThan(50);
}, 120_000);

// --- one transaction and the blocks it shares with the store ---

/** The even numbers from 0 to 382: 192 entries in blocks of 64 and 128. */
const TWO_BLOCKS = span(0, 192).map((n) => 2 * n);
const asRows = (numbers: number[]): string => numbers.map((n) => `${n}=${n}`).join(" ");

test("a transaction that throws after it split one block and emptied another changed nothing", () => {
  const fs = new SimFS(1);
  let db = open({ path: WAL, fs });
  db.transact((tx) => TWO_BLOCKS.forEach((n) => tx.set(key(n), key(n))));
  expect(blocksOf(fs).map(({ length }) => length)).toEqual([64, 128]);

  expect(() =>
    db.transact((tx) => {
      tx.set(key(201), key(201)); // the 129th of the second block
      tx.set(key(202), key(7)); // there already
      for (const n of TWO_BLOCKS.slice(0, 64)) tx.delete(key(n));
      expect(tx.get(key(0))).toBeUndefined();
      expect(tx.get(key(201))).toEqual(key(201));
      throw new Error("abort");
    }),
  ).toThrow("abort");
  db.transact((tx) => {
    expect(rows(tx)).toBe(asRows(TWO_BLOCKS));
    for (const n of TWO_BLOCKS) expect(tx.get(key(n))).toEqual(key(n));
    expect(tx.get(key(201))).toBeUndefined();
  });

  db.transact((tx) => {
    tx.set(key(1), key(1));
    tx.delete(key(382));
  });
  const after = asRows([0, 1, ...TWO_BLOCKS.slice(1, -1)]);
  expect(db.transact((tx) => rows(tx))).toBe(after);
  db = open({ path: WAL, fs });
  expect(db.transact((tx) => rows(tx))).toBe(after);
});

test("a range gives the entries from before the writes that split its blocks", () => {
  const db = open();
  db.transact((tx) => {
    for (const n of TWO_BLOCKS) tx.set(key(n), key(n));
    const range = tx.getRange(key(10), key(300))[Symbol.iterator]();
    const seen = [number((range.next().value as { key: Uint8Array }).key)];
    for (const n of span(0, 384)) {
      if (n % 2 === 1) tx.set(key(n), key(n));
      else if (n % 3 === 0) tx.delete(key(n));
      else tx.set(key(n), key(0));
    }
    for (let step = range.next(); !step.done; step = range.next()) {
      expect(step.value.value).toEqual(step.value.key);
      seen.push(number(step.value.key));
    }
    expect(seen).toEqual(TWO_BLOCKS.filter((n) => n >= 10 && n < 300));
  });
});

test("a range that ends early does not look into the blocks behind it", () => {
  const db = open();
  db.transact((tx) => span(0, 10_000).forEach((n) => tx.set(key(n), key(n)))); // more than 100 blocks
  // A comparison with the end asks for its length, once or twice, so this counts them.
  const end = key(20);
  let asked = 0;
  Object.defineProperty(end, "length", { get: () => (asked++, 2) });
  expect(db.transact((tx) => rows(tx, key(10), end))).toBe(asRows(span(10, 20)));
  expect(asked).toBeLessThan(20); // the block where it ends takes 8 comparisons at most, all blocks would take 1,000
});

// --- a write that stops half way ---

/** Run `write` with call number `n` (from 0) of slice() or splice() on an array throwing, as it does when the stack
 * runs out there. Returns whether it got that far. */
function stoppedAt(n: number, write: () => void): boolean {
  const { slice, splice } = Array.prototype;
  let calls = 0;
  const counted = (real: (...args: never[]) => unknown) =>
    function (this: unknown, ...args: never[]) {
      if (calls++ === n) throw new RangeError("Maximum call stack size exceeded");
      return Reflect.apply(real, this, args);
    };
  Object.assign(Array.prototype, { slice: counted(slice), splice: counted(splice) });
  try {
    write();
    return false;
  } catch {
    return true;
  } finally {
    Object.assign(Array.prototype, { slice, splice });
  }
}

const fill = (count: number) => (tx: Transaction) => span(0, count).forEach((n) => tx.set(key(10 * n), key(n)));
// 128 entries are one full block, 129 are two of 64 and 65, and 192 are two of 64 and 128.
const WRITES: [string, (tx: Transaction) => void, (tx: Transaction) => void][] = [
  ["the first entry", () => {}, (tx) => tx.set(key(5), key(1))],
  ["an entry in the middle of a block", fill(50), (tx) => tx.set(key(205), key(1))],
  ["an entry that is there", fill(129), (tx) => tx.set(key(700), key(1))],
  ["an entry in front of a full block", fill(128), (tx) => tx.set(LOWEST, key(1))],
  ["an entry in the middle of a full block", fill(192), (tx) => tx.set(key(1005), key(1))],
  ["an entry behind a full block", fill(192), (tx) => tx.set(key(1915), key(1))],
  ["a delete in the middle of a block", fill(129), (tx) => tx.delete(key(700))],
  [
    "the delete of the last entry of a block",
    (tx) => {
      fill(193)(tx); // 64, 64 and 65
      for (const n of span(65, 128)) tx.delete(key(10 * n));
    },
    (tx) => tx.delete(key(640)),
  ],
  ["the delete of the only entry", fill(1), (tx) => tx.delete(key(0))],
];

for (const [what, before, write] of WRITES) {
  test(`a write that stops at any slice() or splice() is in neither memory nor the file: ${what}`, () => {
    /** The write with its step number `n` failing. Returns whether it has so many. */
    const failsAt = (n: number): boolean => {
      let stopped = false;
      const fs = new SimFS(1);
      const db = open({ path: WAL, fs });
      db.transact(before);
      const old = db.transact((tx) => rows(tx));
      // The body goes on without the write that failed, and commits another one.
      const expected = db.transact((tx) => {
        stopped = stoppedAt(n, () => write(tx));
        const now = rows(tx);
        if (stopped) expect(now).toBe(old);
        else expect(now).not.toBe(old);
        tx.set(key(9999), key(1));
        return `${now} 9999=1`.trim();
      });
      expect(db.transact((tx) => rows(tx))).toBe(expected);
      expect(open({ path: WAL, fs }).transact((tx) => rows(tx))).toBe(expected);
      return stopped;
    };
    let steps = 0;
    while (failsAt(steps)) steps++;
    expect(steps).toBeGreaterThanOrEqual(2); // the copy of the block and the change to it, at least
  });
}
