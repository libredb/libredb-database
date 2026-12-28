/**
 * recovery.test.ts: recovery in pieces, under the crashes of the simulator.
 *
 * Recovery reads 4 MiB at a time, more than any simulated log holds, so the other
 * suites only ever see it read a log at once. These runs hand the same crashed logs
 * to recover() with reads of a few bytes, damage them, and let each read in turn
 * come back short: the outcome must be that of a single read.
 *
 * Seed-driven like dst.test.ts, whose LIBREDB_DST_SEEDS soaks this one as well: a
 * failure names the `crashedSeed(seed)` that builds the log again, and the read size.
 */
import { expect, test } from "bun:test";

import { LibreDbError, open, recover } from "../core.ts";
import { crashedSeed, mapEqual } from "./dst.ts";
import { mulberry32 } from "./prng.ts";
import type { SimFS } from "./simfs.ts";
import { dump } from "./workload.ts";

const SEED_BASE = Number(process.env.LIBREDB_DST_BASE ?? 0) || 0;
const SEED_COUNT = Number(process.env.LIBREDB_DST_SEEDS ?? 50) || 50;
const TIMEOUT = Math.max(60_000, SEED_COUNT * 600);
const WAL = "wal";

/** One byte, the 12 bytes of a record header and either side of them, and sizes
 * that fit no record. */
const READ_SIZES = [1, 5, 11, 12, 13, 31, 64, 257];

const utf8 = new TextDecoder();

/** Recover the log on `fs` with reads of `readSize` bytes, as a map of strings. */
function recoverInPieces(fs: SimFS, readSize: number): Map<string, string> {
  const { blocks } = recover(fs.open(WAL), readSize);
  return new Map(blocks.flat().map(({ key, value }) => [utf8.decode(key), utf8.decode(value)]));
}

test(
  `a crashed log read in pieces of any size recovers the committed state (${SEED_COUNT} seeds)`,
  () => {
    let cut = 0;
    for (let seed = SEED_BASE; seed < SEED_BASE + SEED_COUNT; seed++) {
      const whole = crashedSeed(seed).fs;
      const crashed = whole.durableBytes(WAL).length;
      open({ path: WAL, fs: whole });
      if (whole.durableBytes(WAL).length < crashed) cut++;
      for (const readSize of READ_SIZES) {
        const { fs, expected } = crashedSeed(seed);
        const at = `crashedSeed(${seed}), read size ${readSize}`;
        expect(mapEqual(recoverInPieces(fs, readSize), expected), at).toBe(true);
        expect(fs.durableBytes(WAL), at).toEqual(whole.durableBytes(WAL));
      }
    }
    // The runs are only worth something if some crashes left a tail to cut.
    expect(cut).toBeGreaterThan(0);
  },
  TIMEOUT,
);

test(
  `whichever read of a recovery comes back short, nothing is cut and the next open has everything (${SEED_COUNT} seeds)`,
  () => {
    let tried = 0;
    for (let seed = SEED_BASE; seed < SEED_BASE + SEED_COUNT; seed++) {
      for (let reads = 0; ; reads++) {
        const { fs, expected } = crashedSeed(seed, { steps: 20 });
        const before = fs.durableBytes(WAL);
        fs.armShortRead(reads);
        const at = `crashedSeed(${seed}, { steps: 20 }), read ${reads}`;
        expect(reads, at).toBeLessThan(before.length); // no recovery needs more reads than the log has bytes
        let code: string | undefined;
        try {
          recoverInPieces(fs, 31);
        } catch (error) {
          code = (error as LibreDbError).code;
        }
        if (code === undefined) break; // the recovery was over before that read
        expect(code, at).toBe("INCOMPLETE_READ");
        expect(fs.durableBytes(WAL), at).toEqual(before);
        expect(mapEqual(dump(open({ path: WAL, fs })), expected), at).toBe(true);
        tried++;
      }
    }
    expect(tried).toBeGreaterThan(10 * SEED_COUNT);
  },
  TIMEOUT,
);

test(
  `damage anywhere is judged the same in pieces as at once (${SEED_COUNT} seeds)`,
  () => {
    /** What came of one recovery of the damaged log: the entries or the message, and the file. */
    const outcome = (seed: number, readSize: number): { refused: boolean; result: unknown; left: Uint8Array } => {
      const { fs } = crashedSeed(seed);
      const { length } = fs.durableBytes(WAL);
      // Anywhere, which is nearly always in front of intact commits. Every second seed takes one of the last bytes
      // instead, because damage is cut off only at the end; no record's payload is shorter than these seven.
      const back = Math.floor(mulberry32(seed)() * (seed % 2 === 0 ? length : 7));
      fs.corrupt(WAL, length - 1 - back);
      try {
        return { refused: false, result: recoverInPieces(fs, readSize), left: fs.durableBytes(WAL) };
      } catch (error) {
        if (!(error instanceof LibreDbError)) throw error;
        return { refused: true, result: error.message, left: fs.durableBytes(WAL) };
      }
    };
    const seen = new Set<boolean>();
    for (let seed = SEED_BASE; seed < SEED_BASE + SEED_COUNT; seed++) {
      const atOnce = outcome(seed, 2 ** 20);
      seen.add(atOnce.refused);
      for (const readSize of READ_SIZES) {
        expect(outcome(seed, readSize), `crashedSeed(${seed}), read size ${readSize}`).toEqual(atOnce);
      }
    }
    // The runs are only worth something if damage was both refused and cut off.
    expect(seen.size).toBe(2);
  },
  TIMEOUT,
);
