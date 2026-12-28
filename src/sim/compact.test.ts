/**
 * compact.test.ts: compaction under power loss.
 *
 * Compaction is the one operation that replaces the log instead of appending to
 * it, so a crash could cost everything rather than the last commit. These runs
 * cut the power in the middle of EVERY write it does, one run per write, and
 * reopen: what comes back must be exactly the committed state, from the old log
 * or from the new one. Nothing was being committed, so there is no shorter prefix
 * to accept.
 *
 * Seed-driven like dst.test.ts, whose LIBREDB_DST_SEEDS soaks this one as well:
 * a failure names the `runCompaction(seed, cutAfter)` that replays it.
 */
import { expect, test } from "bun:test";

import { open } from "../core.ts";
import { mapEqual, runCompaction } from "./dst.ts";
import { SimFS } from "./simfs.ts";
import { dump, generateWorkload, modelAfter, runWorkload } from "./workload.ts";

const SEED_BASE = Number(process.env.LIBREDB_DST_BASE ?? 0) || 0;
const SEED_COUNT = Number(process.env.LIBREDB_DST_SEEDS ?? 50) || 50;
const WAL = "wal";

test(
  `losing power at any write of a compaction recovers the committed state (${SEED_COUNT} seeds)`,
  () => {
    const survivors = new Set<string>();
    for (let seed = SEED_BASE; seed < SEED_BASE + SEED_COUNT; seed++) {
      let cutAfter = 0;
      for (let finished = false; !finished; cutAfter++) {
        const result = runCompaction(seed, cutAfter);
        expect(mapEqual(result.recovered, result.expected), `runCompaction(${seed}, ${cutAfter})`).toBe(true);
        survivors.add(result.finished ? "finished" : result.replaced ? "cut, new log" : "cut, old log");
        finished = result.finished;
      }
      expect(cutAfter).toBeGreaterThan(4); // header, records, fsync and commit were each cut in turn
    }
    // The runs are only worth something if they reached every way it can end.
    expect([...survivors].sort()).toEqual(["cut, new log", "cut, old log", "finished"]);
  },
  Math.max(60_000, SEED_COUNT * 300),
);

test("commits, compactions and crashes in any order lose no acknowledged commit", () => {
  for (let seed = 200; seed < 210; seed++) {
    const fs = new SimFS(seed);
    const steps = generateWorkload(seed, { steps: 60 });
    for (let done = 0; done < steps.length; done += 10) {
      const db = open({ path: WAL, fs });
      expect(mapEqual(dump(db), modelAfter(steps.slice(0, done)))).toBe(true);
      runWorkload(db, steps.slice(done, done + 5));
      if (done % 20 === 0) {
        db.compact();
      } else {
        fs.cutPowerAfter(done / 10);
        expect(() => db.compact()).toThrow(/power/);
        fs.crash();
      }
      const again = done % 20 === 0 ? db : open({ path: WAL, fs });
      runWorkload(again, steps.slice(done + 5, done + 10));
      fs.crash(); // without closing: every commit above was acknowledged
    }
    expect(mapEqual(dump(open({ path: WAL, fs })), modelAfter(steps))).toBe(true);
  }
});
