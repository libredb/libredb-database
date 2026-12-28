import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { Doc, JsonValue } from "../lens/document.ts";
import { compare, deepEqual, valueAt } from "./match.ts";

describe("valueAt: what a field name or a path reads", () => {
  const document: Doc = { a: { b: { c: 1 } }, "x.y": 1, x: { y: 2 }, list: [{ z: 1 }] };

  test("walks into nested objects", () => {
    expect(valueAt(document, "a.b.c")).toBe(1);
    expect(valueAt(document, "a.b")).toEqual({ c: 1 });
    expect(valueAt(document, "a")).toEqual({ b: { c: 1 } });
  });

  test("a field that is called exactly like the path comes first", () => {
    expect(valueAt(document, "x.y")).toBe(1);
  });

  test("the longest name that exists is the step, and there is no second try", () => {
    expect(valueAt({ "a.b": { c: 1 } }, "a.b.c")).toBe(1);
    expect(valueAt({ "a.b": { c: 1 }, a: { b: { c: 2 } } }, "a.b.c")).toBe(1);
    expect(valueAt({ "a.b": 5, a: { b: { c: 1 } } }, "a.b.c")).toBeUndefined();
  });

  test("an array is a value, not a step", () => {
    expect(valueAt(document, "list")).toEqual([{ z: 1 }]);
    expect(valueAt(document, "list.0.z")).toBeUndefined();
    expect(valueAt(document, "list.length")).toBeUndefined();
  });

  test("only own fields count, at every step", () => {
    expect(valueAt(document, "toString")).toBeUndefined();
    expect(valueAt(document, "toString.name")).toBeUndefined();
    expect(valueAt(document, "a.toString")).toBeUndefined();
    expect(valueAt(document, "__proto__.toString")).toBeUndefined();
  });

  test("nothing is there where there is no object", () => {
    for (const value of [undefined, null, 1, "text", true, [1]]) expect(valueAt(value, "length")).toBeUndefined();
    expect(valueAt(document, "a.b.c.d")).toBeUndefined();
    expect(valueAt(document, "missing.b")).toBeUndefined();
  });

  // In a process of its own: a search for dots that looks at index 0 twice never ends.
  test("an empty name is no step, and the search for one ends", () => {
    const run = `
      const { valueAt } = await import(${JSON.stringify(join(import.meta.dir, "match.ts"))});
      const found = [".a", "a.", "", ".", "..a", "a..b"].map((path) => valueAt({ a: { b: 1, "": 2 } }, path) ?? null);
      console.log(JSON.stringify(found));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", run], { timeout: 10_000, killSignal: "SIGKILL" });
    expect(child.stderr.toString()).toBe("");
    // "a." reads the field with the empty name inside `a`; no step has an empty name in front of its dot.
    expect(child.stdout.toString()).toBe("[null,2,null,null,null,null]\n");
  });
});

describe("compare: the order of two values", () => {
  test("numbers, texts and booleans have an order, each among themselves", () => {
    const ascending: [JsonValue, JsonValue][] = [
      [1, 2],
      [-1, 0],
      [9, 10],
      [-Infinity, Infinity],
      ["a", "b"],
      ["10", "9"],
      ["", "a"],
      [false, true],
    ];
    for (const [low, high] of ascending) {
      expect(compare(low, high)).toBeLessThan(0);
      expect(compare(high, low)).toBeGreaterThan(0);
      expect(compare(low, low)).toBe(0);
      expect(compare(high, high)).toBe(0);
    }
  });

  test("there is no order between two types, nor for null, objects, arrays and a missing value", () => {
    const pairs: [JsonValue | undefined, JsonValue | undefined][] = [
      [1, "1"],
      [1, true],
      ["true", true],
      [null, 0],
      [null, null],
      [{}, {}],
      [[1], [1]],
      [undefined, undefined],
      [undefined, 1],
      [undefined, null],
    ];
    for (const [a, b] of pairs) {
      expect(compare(a, b)).toBeNaN();
      expect(compare(b, a)).toBeNaN();
    }
  });

  test("text is ordered by code point, as its UTF-8 bytes are", () => {
    // JavaScript's own order puts them the other way round.
    expect(["\ue000", "\u{10000}"].toSorted()).toEqual(["\u{10000}", "\ue000"]);
    expect(compare("\ue000", "\u{10000}")).toBeLessThan(0);
    expect(compare("\u{10000}", "\ue000")).toBeGreaterThan(0);
    expect(compare("same\ue000", "same\u{10000}")).toBeLessThan(0);
    expect(compare("\u{10000}", "\u{10001}")).toBeLessThan(0);
  });

  test("a text comes before the longer one it begins", () => {
    expect(compare("ab", "abc")).toBeLessThan(0);
    expect(compare("abc", "ab")).toBeGreaterThan(0);
    expect(compare("a", "a\u0000")).toBeLessThan(0);
  });
});

describe("deepEqual: when two values are the same", () => {
  test("the order of keys means nothing, the order of a list does", () => {
    expect(deepEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
    expect(deepEqual([1, 2], [2, 1])).toBe(false);
    expect(deepEqual([1, 2], [1, 2])).toBe(true);
    expect(deepEqual([1], [1, 2])).toBe(false);
  });

  test("an array is no object with the same keys", () => {
    expect(deepEqual([1], { "0": 1 })).toBe(false);
    expect(deepEqual({ "0": 1 }, [1])).toBe(false);
    expect(deepEqual([], {})).toBe(false);
  });

  test("a missing value is not null, and nothing is converted", () => {
    expect(deepEqual(undefined, null)).toBe(false);
    expect(deepEqual(null, undefined)).toBe(false);
    expect(deepEqual(null, {})).toBe(false);
    expect(deepEqual(1, "1")).toBe(false);
  });

  test("two objects differ in a name, in a number of fields and in an inherited name", () => {
    expect(deepEqual({ a: 1 }, { b: 1 })).toBe(false);
    expect(deepEqual({ a: 1 }, { a: 1, b: 1 })).toBe(false);
    // JSON.parse makes a field of its own that is called __proto__; the other object only inherits one.
    const own = JSON.parse('{"__proto__":{}}') as Doc;
    expect(deepEqual(own, { b: {} })).toBe(false);
    expect(deepEqual(own, JSON.parse('{"__proto__":{}}') as Doc)).toBe(true);
  });
});
