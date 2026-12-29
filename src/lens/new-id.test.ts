import { expect, test } from "bun:test";

import { newId } from "./new-id.ts";

/** The number an id is written as, digit by digit. */
const numberOf = (id: string): bigint => [...id].reduce((n, digit) => n * 32n + BigInt(parseInt(digit, 32)), 0n);

test("2,000 ids: 26 digits, no two equal, in order, and the time in front", () => {
  const before = Date.now();
  const ids = Array.from({ length: 2000 }, newId);
  const after = Date.now();
  for (const id of ids) expect(id).toMatch(/^[0-9a-v]{26}$/);
  expect(new Set(ids).size).toBe(2000);
  expect([...ids].sort()).toEqual(ids);
  const time = Number(numberOf(ids[0] as string) >> 80n);
  expect(time).toBeGreaterThanOrEqual(before);
  expect(time).toBeLessThanOrEqual(after);
});

test("ids go on growing when the clock is set back, and when it stands still", () => {
  const real = Date.now;
  const ids = [newId()];
  try {
    for (const now of [0, 5, 5]) {
      Date.now = () => now;
      ids.push(newId());
    }
  } finally {
    Date.now = real;
  }
  ids.push(newId());
  // Set back, an id is the last one plus one: a fresh number would be smaller.
  const [first, ...set] = ids.slice(0, 4).map(numberOf) as [bigint, ...bigint[]];
  expect(set).toEqual([first + 1n, first + 2n, first + 3n]);
  expect(numberOf(ids[4] as string)).toBeGreaterThan(first + 3n);
  for (const id of ids) expect(id).toHaveLength(26);
});
