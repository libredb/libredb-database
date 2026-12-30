/**
 * index-store.test.ts: secondary indexes, seen through doc(), table() and the raw keys.
 *
 * The keys are compared with literals from DESIGN.md's layout and never with what the
 * code computes, because the bytes are a promise to every file that has an index.
 */
import { describe, expect, test } from "bun:test";

import {
  catalog,
  type ColumnType,
  type Database,
  kv,
  LibreDbError,
  open,
  type Row,
  type Store,
  table,
  type TableSchema,
  type Transaction,
} from "../index.ts";
import { SimFS } from "../sim/simfs.ts";
import { doc, type Doc, type DocCollection } from "./document.ts";

const INDEX = "\x00libredb:index:";

/** The entries of all indexes, without what every key of theirs begins with. */
const entries = (store: Store): string[] =>
  kv(store)
    .prefix(INDEX)
    .toArray()
    .map(({ key, value }) => {
      expect(value).toBe("");
      return key.slice(INDEX.length);
    });

/** Run `action` and return the {@link LibreDbError} it throws, as `code: message`. */
function refusal(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof LibreDbError) return `${error.code}: ${error.message}`;
    throw error;
  }
  throw new Error("nothing was refused");
}

/** The ids of the documents that `find` gives for a predicate. */
const ids = (from: DocCollection, predicate: Parameters<DocCollection["find"]>[0]): string[] =>
  from
    .find(predicate)
    .toArray()
    .map(({ id }) => id);

/** A collection `c` in memory with these documents under these ids. */
function filled(documents: { [id: string]: unknown }): { db: Database; c: DocCollection } {
  const db = open();
  const c = doc(db, "c");
  for (const [id, document] of Object.entries(documents)) c.put(id, document as Doc);
  return { db, c };
}

// --- 1. createIndex() and the bytes ---

describe("createIndex", () => {
  test("on an empty collection records the index and the collection", () => {
    const { db, c } = filled({});
    expect(c.createIndex("e")).toEqual({ changed: 0 });
    expect(entries(db)).toEqual([]);
    expect(kv(db).get("\x00libredb:catalog:c")).toBe('{"kind":"document","indexes":[{"field":"e","unique":false}]}');
  });

  test("on a filled collection writes one entry for each document that has a value", () => {
    const db = open();
    const u = doc(db, "u");
    u.put("1", { e: "é" });
    u.put("2", { e: 7 });
    u.put("3", { other: 1 });
    u.put("a:7", { e: "a:b" });
    expect(u.createIndex("e", { unique: true })).toEqual({ changed: 3 });
    expect(entries(db)).toEqual(["u:e:1:7:2", 'u:e:4:"é":1', 'u:e:5:"a:b":a:7']);
    expect(catalog(db).get("u")).toEqual({ kind: "document", indexes: [{ field: "e", unique: true }] });
  });
});

// --- 2. every write keeps the entries right ---

describe("a write through the lens", () => {
  test("an insert, an update, a delete", () => {
    const { db, c } = filled({ 1: { v: "a" }, 2: { v: "a" } });
    c.createIndex("v");
    c.put("3", { v: "a" });
    expect(entries(db)).toEqual(['c:v:3:"a":1', 'c:v:3:"a":2', 'c:v:3:"a":3']);
    c.put("2", { v: "b" });
    expect(entries(db)).toEqual(['c:v:3:"a":1', 'c:v:3:"a":3', 'c:v:3:"b":2']);
    c.put("2", { v: "b", more: true });
    c.put("1", { w: "a" });
    expect(entries(db)).toEqual(['c:v:3:"a":3', 'c:v:3:"b":2']);
    expect(c.delete("3")).toEqual({ changed: 1 });
    expect(c.delete("3")).toEqual({ changed: 0 });
    expect(entries(db)).toEqual(['c:v:3:"b":2']);
  });

  test("the entry is that of the stored document, not of the one handed in", () => {
    const { db, c } = filled({});
    c.createIndex("v");
    c.put("1", { v: new Date(0) } as unknown as Doc);
    c.put("2", { v: undefined } as unknown as Doc);
    c.put("3", { toJSON: () => ({ v: "from toJSON" }) } as unknown as Doc);
    expect(entries(db)).toEqual(['c:v:13:"from toJSON":3', 'c:v:26:"1970-01-01T00:00:00.000Z":1']);
    expect(ids(c, { v: "1970-01-01T00:00:00.000Z" })).toEqual(["1"]);
  });

  test("a handle built before the index maintains it, and so does one built beside it", () => {
    const { db, c } = filled({ 1: { v: 1 } });
    const other = doc(db, "c");
    other.get("1");
    c.createIndex("v");
    other.put("2", { v: 1 });
    expect(entries(db)).toEqual(["c:v:1:1:1", "c:v:1:1:2"]);
  });
});

// --- 3. the one rule, and 10. the comparison ---

/** A store over `db` that counts the documents of collection `c` that its scans read. */
function counting(db: Database, within?: Store): { store: Store; documents: () => number } {
  let read = 0;
  const watch = (tx: Transaction): Transaction => ({
    get: (key) => tx.get(key),
    set: (key, value) => tx.set(key, value),
    delete: (key) => tx.delete(key),
    *getRange(start, end) {
      for (const entry of tx.getRange(start, end)) {
        if (new TextDecoder().decode(entry.key).startsWith("c:")) read++;
        yield entry;
      }
    },
  });
  return {
    store: { transact: (run) => db.transact((tx) => run(watch(tx)) as never), ...(within && { within }) },
    /** How many since the last time it was asked. */
    documents: () => {
      const count = read;
      read = 0;
      return count;
    },
  };
}

const THREE = { 1: { v: "a", n: { v: 1 } }, 2: { v: "b", n: { v: 1 } }, 3: { v: "a", w: [1] } };

describe("find", () => {
  test("uses the index when one field is asked for one value, and for nothing else", () => {
    const { db } = filled(THREE);
    const { store, documents } = counting(db);
    const c = doc(store, "c");
    c.createIndex("v");
    c.createIndex("n.v");
    c.createIndex("w");
    for (const field of ["v", "n.v", "w"]) c.find({ [field]: null }).toArray();
    documents();

    const cost = (predicate: Parameters<DocCollection["find"]>[0]): [string[], number] => [
      ids(c, predicate),
      documents(),
    ];
    expect(cost({ v: "a" })).toEqual([["1", "3"], 0]);
    expect(cost({ "n.v": 1 })).toEqual([["1", "2"], 0]);
    expect(cost({ v: null })).toEqual([[], 0]);
    expect(cost({ v: true })).toEqual([[], 0]);
    expect(cost({ v: { $eq: "a" } })).toEqual([["1", "3"], 0]);
    expect(cost({ "n.v": { $eq: null } })).toEqual([[], 0]);

    expect(cost({})).toEqual([["1", "2", "3"], 3]);
    expect(cost({ v: { $eq: "a", $ne: "b" } })).toEqual([["1", "3"], 3]);
    expect(cost({ v: { $in: ["a"] } })).toEqual([["1", "3"], 3]);
    expect(cost({ v: { $ne: "a" } })).toEqual([["2"], 3]);
    expect(cost({ v: "a", "n.v": 1 })).toEqual([["1"], 3]);
    expect(cost({ w: { $eq: [1] } })).toEqual([["3"], 3]);
    expect(cost({ w: [1] })).toEqual([["3"], 3]);
    expect(cost({ n: { v: 1 } })).toEqual([["1", "2"], 3]);
    expect(cost({ other: 1 })).toEqual([[], 3]);
  });

  test("a predicate that is refused is refused with an index as well", () => {
    const { db } = filled({ 1: { $id: "a" }, 2: { $id: "b" } });
    const { store, documents } = counting(db);
    const c = doc(store, "c");
    const without = refusal(() => c.find({ $id: "a" }));
    expect(without).toStartWith("INVALID_ARGUMENT");
    c.createIndex("$id", { unique: true });
    documents();
    expect(refusal(() => c.find({ $id: "a" }))).toBe(without);
    expect(documents()).toBe(0);
    // With $eq it is an ordinary field: compared once, and then answered by the index.
    expect([ids(c, { $id: { $eq: "a" } }), documents()]).toEqual([["1"], 2]);
    expect([ids(c, { $id: { $eq: "a" } }), documents()]).toEqual([["1"], 0]);
    expect(refusal(() => c.put("3", { $id: "a" }))).toStartWith("NOT_UNIQUE");
  });

  test("the predicate is read at the call, the index at the iteration", () => {
    const { db } = filled(THREE);
    const { store, documents } = counting(db);
    const c = doc(store, "c");
    const predicate: { v: string } = { v: "a" };
    const found = c.find(predicate);
    predicate.v = "b";
    expect(found.toArray().map(({ id }) => id)).toEqual(["1", "3"]);
    c.createIndex("v");
    found.toArray();
    documents();
    expect(found.toArray().map(({ id }) => id)).toEqual(["1", "3"]);
    expect(documents()).toBe(0);
    c.dropIndex("v");
    expect(found.toArray().map(({ id }) => id)).toEqual(["1", "3"]);
    expect(documents()).toBe(3);
  });

  test("the predicate is read once, so the index is asked what a scan is asked", () => {
    const { c } = filled(THREE);
    /** Says "a" when it is read the first time, and "b" from then on. */
    const fickle = (): { v: string } => {
      let reads = 0;
      return {
        get v() {
          return reads++ === 0 ? "a" : "b";
        },
      };
    };
    expect(ids(c, fickle())).toEqual(["1", "3"]);
    c.createIndex("v");
    expect(ids(c, fickle())).toEqual(["1", "3"]);
  });

  test("the documents are compared once for each open database", () => {
    const { db } = filled(THREE);
    doc(db, "c").createIndex("v");
    const { store, documents } = counting(db);
    const c = doc(store, "c");
    expect([ids(c, { v: "b" }), documents()]).toEqual([["2"], 3]);
    expect([ids(c, { v: "b" }), documents()]).toEqual([["2"], 0]);
    expect([ids(doc(store, "c"), { v: "b" }), documents()]).toEqual([["2"], 0]);
    // Through a lens nothing has to be looked at again.
    c.put("4", { v: "b" });
    c.delete("2");
    expect([ids(c, { v: "b" }), documents()]).toEqual([["4"], 0]);
    // What kv writes elsewhere says nothing about this collection.
    kv(db).set("d:1", "{}");
    kv(db).set("counter", "1");
    expect([ids(c, { v: "b" }), documents()]).toEqual([["4"], 0]);
    kv(db).set("c:4", '{"v":"b","n":2}');
    expect([ids(c, { v: "b" }), documents()]).toEqual([["4"], 3]);
    kv(db).delete("c:nobody");
    expect([ids(c, { v: "b" }), documents()]).toEqual([["4"], 3]);
  });
});

// --- 4. the order of a scan ---

test("a lookup answers in the order of a scan, whatever the ids look like", () => {
  const documents = ["\u{10000}", "\ue000", "1:", "", "\ufeff1", "é", ":", "1"];
  const { c } = filled(Object.fromEntries(documents.map((id) => [id, { v: "a:7" }])));
  c.createIndex("v");
  const byBytes = ["", "1", "1:", ":", "é", "\ue000", "\ufeff1", "\u{10000}"];
  expect(ids(c, { v: "a:7" })).toEqual(byBytes);
  expect(c.find({ v: "a:7" }).toArray()).toEqual(c.all().toArray());
});

// --- 5. what an index holds ---

/** Each value of a field, as its JSON, with the entry it gives and what a unique index says of a second one. */
const HELD: [json: string, entry: string | undefined, second: "refused" | "free" | "no value"][] = [
  ['"a"', '3:"a"', "refused"],
  ['""', '2:""', "refused"],
  ['"1"', '3:"1"', "refused"],
  ["1", "1:1", "refused"],
  ["-0", "1:0", "refused"],
  ["1e21", "5:1e+21", "refused"],
  ["true", "4:true", "refused"],
  ["null", "4:null", "free"],
  ["{}", undefined, "no value"],
  ['{"a":1}', undefined, "no value"],
  ["[]", undefined, "no value"],
  ["1e999", undefined, "no value"], // reads as an infinity, and only a raw writer can store it
];

describe("what an index holds", () => {
  test.each(HELD)("%s", (json, entry, second) => {
    const db = open();
    for (const id of ["1", "2"]) kv(db).set(`c:${id}`, `{"v":${json}}`);
    kv(db).set("c:3", "{}");
    const c = doc(db, "c");
    expect(c.createIndex("v")).toEqual({ changed: entry === undefined ? 0 : 2 });
    expect(entries(db)).toEqual(entry === undefined ? [] : [`c:v:${entry}:1`, `c:v:${entry}:2`]);
    if (json !== "1e999") expect(ids(c, { v: JSON.parse(json) })).toEqual(["1", "2"]);
    expect(ids(c, { v: { $ne: "nothing" } })).toEqual(["1", "2", "3"]);

    c.dropIndex("v");
    const unique = (): unknown => c.createIndex("v", { unique: true });
    if (second === "free") {
      expect(unique()).toEqual({ changed: 2 });
      return;
    }
    expect(refusal(unique)).toBe(
      second === "refused"
        ? `NOT_UNIQUE: libredb: "v" is unique in "c": "2" cannot have ${JSON.stringify(JSON.parse(json))}, which "1" has`
        : 'INVALID_ARGUMENT: libredb: "v" is unique in "c", and its value in "1" is no string, number, boolean or null',
    );
    expect(entries(db)).toEqual([]);
    expect(catalog(db).get("c")).toEqual({ kind: "document", indexes: [] });
  });

  test("1 and its text are two values", () => {
    const { c } = filled({ 1: { v: 1 }, 2: { v: "1" } });
    c.createIndex("v", { unique: true });
    expect([ids(c, { v: 1 }), ids(c, { v: "1" })]).toEqual([["1"], ["2"]]);
  });

  test("a value and an id that contain the delimiter are kept apart", () => {
    const { c } = filled({ "7": { v: "a:b" }, "b:7": { v: "a" }, 'b":7': { v: "a" } });
    c.createIndex("v");
    expect([ids(c, { v: "a" }), ids(c, { v: "a:b" })]).toEqual([['b":7', "b:7"], ["7"]]);
  });
});

// --- 6. unique ---

describe("a unique index", () => {
  test("refuses a second document with the value, and leaves everything as it was", () => {
    const { db, c } = filled({ 1: { e: "x" } });
    c.createIndex("e", { unique: true });
    expect(refusal(() => c.put("9", { e: "x" }))).toBe(
      'NOT_UNIQUE: libredb: "e" is unique in "c": "9" cannot have "x", which "1" has',
    );
    expect(c.get("9")).toBeUndefined();
    expect(refusal(() => c.put("9", { e: { a: 1 } }))).toBe(
      'INVALID_ARGUMENT: libredb: "e" is unique in "c", and its value in "9" is no string, number, boolean or null',
    );
    expect(refusal(() => c.put("9", { e: [] }))).toStartWith("INVALID_ARGUMENT");
    expect(c.get("9")).toBeUndefined();
    expect(entries(db)).toEqual(['c:e:3:"x":1']);
  });

  test("shows no more than the first 100 characters of a value", () => {
    const { c } = filled({});
    c.createIndex("e", { unique: true });
    // The quote is the first character of the text that is cut.
    for (const [value, shown] of [
      ["a".repeat(98), `"${"a".repeat(98)}"`],
      ["a".repeat(99), `"${"a".repeat(99)}...`],
      ["a".repeat(1_000_000), `"${"a".repeat(99)}...`],
      [`${"a".repeat(97)}\u{1f600}\u{1f600}`, `"${"a".repeat(97)}\u{1f600}...`],
      ["\u2028".repeat(200), `"${"\u2028".repeat(99)}...`],
    ] as const) {
      c.put("1", { e: value });
      expect(refusal(() => c.put("2", { e: value }))).toBe(
        `NOT_UNIQUE: libredb: "e" is unique in "c": "2" cannot have ${shown}, which "1" has`,
      );
    }
  });

  test("lets the same document be written again, and gives a value free", () => {
    const { db, c } = filled({ 1: { e: "x" } });
    c.createIndex("e", { unique: true });
    c.put("1", { e: "x", more: 1 });
    c.delete("1");
    c.put("2", { e: "x" });
    c.put("2", { e: "y" });
    c.put("3", { e: "x" });
    expect(entries(db)).toEqual(['c:e:3:"x":3', 'c:e:3:"y":2']);
  });

  test("null and a missing value are no duplicates", () => {
    const { c } = filled({ 1: { e: null }, 2: {} });
    c.createIndex("e", { unique: true });
    c.put("3", { e: null });
    c.put("4", {});
    expect(ids(c, { e: null })).toEqual(["1", "3"]);
  });

  test("over documents that have a value twice is not created", () => {
    const { db, c } = filled({ 1: { e: "x" }, 2: { e: "y" }, 3: { e: "x" } });
    c.createIndex("n");
    const before = kv(db).prefix("\x00").toArray();
    expect(refusal(() => c.createIndex("e", { unique: true }))).toBe(
      'NOT_UNIQUE: libredb: "e" is unique in "c": "3" cannot have "x", which "1" has',
    );
    expect(kv(db).prefix("\x00").toArray()).toEqual(before);
  });
});

// --- 7. createIndex() again, and names ---

/** Carry out a call that a message names, word for word, on a collection called `c`. */
const follow = (c: DocCollection, call: string): unknown => new Function("c", `return c.${call}`)(c);

describe("createIndex again", () => {
  test("changes nothing when the index is right", () => {
    const { db, c } = filled(THREE);
    c.createIndex("v");
    c.createIndex("w");
    const before = kv(db).prefix("\x00").toArray();
    expect(c.createIndex("v")).toEqual({ changed: 0 });
    expect(c.createIndex("v", { unique: false })).toEqual({ changed: 0 });
    expect(kv(db).prefix("\x00").toArray()).toEqual(before);
  });

  test("with the other kind is refused, and each way out that it names is one", () => {
    const { db, c } = filled({ 1: { e: "x" } });
    const isUnique = (): boolean | undefined => catalog(db).get("c")?.indexes?.[0]?.unique;
    c.createIndex("e", { unique: true });
    expect(refusal(() => c.createIndex("e"))).toBe(
      'INVALID_ARGUMENT: libredb: the index on "e" is there with { unique: true }: pass that, or call dropIndex("e") first',
    );
    follow(c, 'createIndex("e", { unique: true })');
    expect(isUnique()).toBe(true);
    follow(c, 'dropIndex("e")');
    c.createIndex("e");
    expect(isUnique()).toBe(false);
    expect(refusal(() => c.createIndex("e", { unique: true }))).toBe(
      'INVALID_ARGUMENT: libredb: the index on "e" is there with { unique: false }: pass that, or call dropIndex("e") first',
    );
    follow(c, 'createIndex("e")');
    expect(isUnique()).toBe(false);
    follow(c, 'dropIndex("e")');
    c.createIndex("e", { unique: true });
    expect(isUnique()).toBe(true);
  });

  test("a `unique` that is no boolean is refused, and nothing is written", () => {
    const { db, c } = filled({ 1: { id: "1", v: "x" } });
    const t = table(db, "t", { primaryKey: "id", columns: { id: "string", v: "string" } });
    const before = kv(db).prefix("\x00").toArray();
    for (const unique of [1, 0, "true", null, {}] as unknown as boolean[]) {
      for (const from of [c, t]) {
        expect(refusal(() => from.createIndex("v", { unique }))).toBe(
          "INVALID_ARGUMENT: libredb: unique is no boolean",
        );
      }
    }
    expect(kv(db).prefix("\x00").toArray()).toEqual(before);
    for (const from of [c, t]) from.createIndex("v", { unique: undefined } as object);
    expect(["c", "t"].map((name) => catalog(db).get(name)?.indexes)).toEqual([
      [{ field: "v", unique: false }],
      [{ field: "v", unique: false }],
    ]);
  });

  test("an index that 0.4.0 wrote down with a 1 for true is a unique one", () => {
    const { db, c } = filled({ 1: { v: "x" } });
    c.createIndex("v", { unique: true });
    const key = "\x00libredb:catalog:c";
    const written = kv(db).get(key) as string;
    kv(db).set(key, written.replace('"unique":true', '"unique":1'));
    expect(kv(db).get(key)).not.toBe(written);

    expect(c.createIndex("v", { unique: true })).toEqual({ changed: 0 });
    expect(refusal(() => c.createIndex("v"))).toStartWith(
      'INVALID_ARGUMENT: libredb: the index on "v" is there with { unique: true }: pass that',
    );
    expect(refusal(() => c.put("2", { v: "x" }))).toStartWith("NOT_UNIQUE");

    kv(db).set("c:3", '{"v":"y"}'); // past the index, which createIndex() then builds again
    const stale = refusal(() => c.find({ v: "y" }).toArray());
    expect(stale).toContain('createIndex("v", { unique: true }) builds it again');
    expect(c.createIndex("v", { unique: true })).toEqual({ changed: 3 });
    expect(ids(c, { v: "y" })).toEqual(["3"]);
    expect(kv(db).get(key)).toBe(written);
  });

  test("a field that the key layout cannot hold is refused", () => {
    const { db, c } = filled(THREE);
    const said = (field: string): string => refusal(() => c.createIndex(field));
    expect(said("")).toBe("INVALID_ARGUMENT: libredb: index field may not be empty");
    expect(said("a:b")).toBe(
      'INVALID_ARGUMENT: libredb: index field "a:b" may not contain ":" (it delimits the names in the key layout)',
    );
    expect(said("\x00a")).toStartWith("INVALID_ARGUMENT: libredb: index field");
    expect(said("\ud800")).toStartWith("INVALID_ARGUMENT: libredb: index field");
    expect(catalog(db).get("c")).toEqual({ kind: "document" });
  });
});

// --- 8. dropIndex() ---

test("dropIndex removes the definition and the entries of that index alone", () => {
  const { db, c } = filled(THREE);
  c.createIndex("v");
  c.createIndex("n.v");
  expect(c.dropIndex("v")).toEqual({ changed: 3 });
  expect(entries(db)).toEqual(["c:n.v:1:1:1", "c:n.v:1:1:2"]);
  expect(catalog(db).get("c")?.indexes).toEqual([{ field: "n.v", unique: false }]);
  expect(c.dropIndex("v")).toEqual({ changed: 0 });
  expect(doc(db, "nobody").dropIndex("v")).toEqual({ changed: 0 });
  expect(catalog(db).has("nobody")).toBe(false);
  expect(ids(c, { v: "a" })).toEqual(["1", "3"]);
  c.put("4", { v: "a" });
  expect(entries(db)).toEqual(["c:n.v:1:1:1", "c:n.v:1:1:2"]);
});

// --- 9. somebody else wrote ---

const STALE =
  'STALE_INDEX: libredb: the index on "v" of "c" does not agree with its documents, ' +
  "which kv, transact(), the CLI, an older version or a new column can cause; createIndex(";
const STALE_PLAIN = `${STALE}"v") builds it again`;
const STALE_UNIQUE = `${STALE}"v", { unique: true }) builds it again`;

const put = (db: Database, key: string, value: string): void =>
  db.transact((tx) => tx.set(new TextEncoder().encode(key), new TextEncoder().encode(value)));

/** What a writer that knows nothing of indexes can do to documents 1 (v: "a") and 2 (v: "b"). */
const FOREIGN: [what: string, write: (db: Database) => void, idsOfA: string[]][] = [
  ["a new value", (db) => kv(db).set("c:1", '{"v":"c"}'), []],
  ["a new document", (db) => kv(db).set("c:3", '{"v":"c"}'), ["1"]],
  ["a new document with a colon in its id", (db) => kv(db).set("c:a:7", '{"v":"c"}'), ["1"]],
  ["a document removed", (db) => kv(db).delete("c:1"), []],
  ["an entry removed", (db) => kv(db).delete('\x00libredb:index:c:v:3:"a":1'), ["1"]],
  ["all entries removed", (db) => ['"a":1', '"b":2'].map((of) => kv(db).delete(`${INDEX}c:v:3:${of}`)), ["1"]],
  ["an entry added", (db) => kv(db).set('\x00libredb:index:c:v:3:"a":2', ""), ["1"]],
];

describe.each([false, true])("written by somebody else, unique: %p", (unique) => {
  const expected = unique ? STALE_UNIQUE : STALE_PLAIN;

  test.each(FOREIGN)("%s", (_, write, idsOfA) => {
    for (const when of ["before the open", "in this process"]) {
      const fs = new SimFS(1);
      let db = open({ path: "db", fs });
      let c = doc(db, "c");
      c.put("1", { v: "a" });
      c.put("2", { v: "b" });
      c.createIndex("v", { unique });
      expect(ids(c, { v: "a" })).toEqual(["1"]);
      write(db);
      if (when === "before the open") {
        db.close();
        db = open({ path: "db", fs });
        c = doc(db, "c");
      }
      if (unique)
        expect(
          refusal(() => c.put("9", { v: "z" })),
          when,
        ).toBe(expected);
      else c.put("9", { v: "z" });
      expect(
        refusal(() => ids(c, { v: "a" })),
        when,
      ).toBe(expected);
      // What does not ask the index goes on.
      expect(ids(c, { v: { $in: ["a"] } })).toEqual(idsOfA);
      c.delete("9");

      // The way out is what the message says, word for word.
      follow(c, expected.slice(expected.indexOf("createIndex"), -" builds it again".length));
      expect(ids(c, { v: "a" }), when).toEqual(idsOfA);
      expect(catalog(db).get("c")?.indexes).toEqual([{ field: "v", unique }]);
    }
  });
});

test("an object that somebody else brought into a unique field", () => {
  const { db, c } = filled({ 1: { v: "a" } });
  c.createIndex("v", { unique: true });
  kv(db).set("c:3", '{"v":{}}');
  expect(refusal(() => ids(c, { v: "a" }))).toBe(STALE_UNIQUE);
  expect(refusal(() => c.createIndex("v", { unique: true }))).toBe(
    'INVALID_ARGUMENT: libredb: "v" is unique in "c", and its value in "3" is no string, number, boolean or null',
  );
  c.delete("3");
  c.createIndex("v", { unique: true });
  expect(ids(c, { v: "a" })).toEqual(["1"]);
});

test("a value whose document kv deleted is not said to be taken", () => {
  const { db, c } = filled({ 1: { v: "a" } });
  c.createIndex("v", { unique: true });
  c.put("2", { v: "b" });
  kv(db).delete("c:1");
  expect(refusal(() => c.put("3", { v: "a" }))).toBe(STALE_UNIQUE);
});

test("a raw transact() after the comparison is seen by a lookup that meets it", () => {
  const { db, c } = filled({ 1: { v: "a" }, 2: { v: "b" } });
  c.createIndex("v");
  ids(c, { v: "a" });
  put(db, "c:1", '{"v":"c"}');
  expect(refusal(() => ids(c, { v: "a" }))).toBe(STALE_PLAIN);
  // From then on nobody trusts it.
  expect(refusal(() => ids(c, { v: "b" }))).toBe(STALE_PLAIN);
  c.createIndex("v");
  expect(ids(c, { v: "c" })).toEqual(["1"]);
});

// --- 11. and a repair that fails ---

test("a createIndex() that finds duplicates leaves the index untrusted", () => {
  const { db, c } = filled({ 1: { v: "a" }, 2: { v: "b" } });
  c.createIndex("v", { unique: true });
  c.createIndex("w");
  ids(c, { v: "a" });
  ids(c, { w: null });
  put(db, "c:2", '{"v":"a","w":1}');
  expect(refusal(() => c.createIndex("v", { unique: true }))).toBe(
    'NOT_UNIQUE: libredb: "v" is unique in "c": "2" cannot have "a", which "1" has',
  );
  expect(refusal(() => ids(c, { v: "a" }))).toBe(STALE_UNIQUE);
  // One wrong index means that somebody wrote to the documents, so the other one is asked again too.
  expect(refusal(() => ids(c, { w: null }))).toStartWith('STALE_INDEX: libredb: the index on "w"');
  c.delete("2");
  c.createIndex("v", { unique: true });
  c.createIndex("w");
  expect([ids(c, { v: "a" }), ids(c, { w: 1 })]).toEqual([["1"], []]);
});

// --- 12. tables ---

const PEOPLE: TableSchema = {
  primaryKey: "id",
  columns: { id: "string", age: "number", m: "object", "m.k": "string", "x.y": "object" },
};
const person = (id: string, age: number, city: string, k: string): Row => ({
  id,
  age,
  m: { city, k: "hidden" },
  "m.k": k,
  "x.y": { z: age },
});

describe("table()", () => {
  test.each(["age", "id", "m.city", "m.k", "x.y.z"])("has an index on %s", (column) => {
    const { store, documents } = counting(open());
    const people = table(store, "c", PEOPLE);
    people.insert(person("1", 30, "Ankara", "a"));
    people.insert(person("2", 40, "Izmir", "b"));
    expect(people.createIndex(column, { unique: true })).toEqual({ changed: 2 });
    expect(catalog(store).get("c")).toEqual({
      kind: "relational",
      schema: PEOPLE,
      indexes: [{ field: column, unique: true }],
    });
    const wanted = { age: 40, id: "2", "m.city": "Izmir", "m.k": "b", "x.y.z": 40 }[column] as string;
    people.where({ [column]: wanted }).toArray();
    documents();
    expect(people.where({ [column]: wanted }).toArray()).toEqual([person("2", 40, "Izmir", "b")]);
    expect(documents()).toBe(0);
    if (column !== "id") {
      expect(refusal(() => people.insert(person("3", 40, "Izmir", "b")))).toStartWith("NOT_UNIQUE");
    }
    expect(people.dropIndex(column)).toEqual({ changed: 2 });
    expect(catalog(store).get("c")).toEqual({ kind: "relational", schema: PEOPLE, indexes: [] });
  });

  test.each(["m", "x.y", "x", "nope", "nope.city", "toString", "age.x", ""])("refuses an index on %p", (column) => {
    const db = open();
    const people = table(db, "c", PEOPLE);
    expect(refusal(() => people.createIndex(column))).toBe(
      `INVALID_ARGUMENT: libredb: ${JSON.stringify(column)} cannot be indexed: ` +
        "it is no string, number or boolean column and no path into an object column",
    );
    expect(catalog(db).get("c")).toEqual({ kind: "relational", schema: PEOPLE });
  });

  test("the first where() narrows through the index, and what follows sees only its rows", () => {
    const db = open();
    const { store, documents } = counting(db);
    const people = table(store, "c", PEOPLE);
    const orders = table(db, "orders", { primaryKey: "no", columns: { no: "string", by: "string" } });
    people.insert(person("1", 30, "Ankara", "a"));
    people.insert(person("2", 40, "Ankara", "b"));
    people.insert(person("3", 50, "Izmir", "b"));
    orders.insert({ no: "o1", by: "2" });
    people.createIndex("m.city");
    const inAnkara = people.where({ "m.city": "Ankara" });
    inAnkara.toArray();
    documents();
    expect(inAnkara.where({ age: { $gt: 30 } }).toArray()).toEqual([person("2", 40, "Ankara", "b")]);
    expect(inAnkara.where({ "m.city": "Izmir" }).toArray()).toEqual([]);
    expect(people.all().where({ "m.city": "Izmir" }).select("id").toArray()).toEqual([{ id: "3" }]);
    expect(inAnkara.join(orders, "id", "by").select("c.age", "orders.no").toArray()).toEqual([
      { "c.age": 40, "orders.no": "o1" },
    ]);
    expect(documents()).toBe(0);
    // Behind select() and join() the rows are others, and no index is about them.
    expect(people.select("age").where({ "m.city": "Ankara" }).toArray()).toEqual([]);
    expect(people.join(orders, "id", "by").where({ "m.city": "Ankara" }).toArray()).toEqual([]);
  });
});

describe("an index on a nullable column", () => {
  const schema: TableSchema = { primaryKey: "id", columns: { id: "string", nick: "string?", m: "object?" } };

  test("knows that a row without the column has null there", () => {
    const { store, documents } = counting(open());
    const t = table(store, "c", schema);
    t.insert({ id: "1" });
    t.insert({ id: "2", nick: "a" });
    t.insert({ id: "3", nick: null });
    expect(t.createIndex("nick", { unique: true })).toEqual({ changed: 3 });
    t.insert({ id: "4" });
    t.where({ nick: null }).toArray();
    documents();
    for (const asked of [{ nick: null }, { nick: { $eq: null } }]) {
      expect(t.where(asked).select("id").toArray()).toEqual([{ id: "1" }, { id: "3" }, { id: "4" }]);
    }
    expect(documents()).toBe(0);
    expect(refusal(() => t.insert({ id: "5", nick: "a" }))).toStartWith("NOT_UNIQUE");
    t.insert({ id: "1", nick: "b" });
    t.delete("4");
    expect(entries(store)).toEqual(['c:nick:3:"a":2', 'c:nick:3:"b":1', "c:nick:4:null:3"]);
  });

  test("a nullable object column is one with paths, and no column to index", () => {
    const t = table(open(), "c", schema);
    t.insert({ id: "1" });
    t.insert({ id: "2", m: { city: "Izmir" } });
    expect(t.createIndex("m.city")).toEqual({ changed: 1 });
    expect(t.where({ "m.city": "Izmir" }).select("id").toArray()).toEqual([{ id: "2" }]);
    expect(refusal(() => t.createIndex("m"))).toStartWith('INVALID_ARGUMENT: libredb: "m" cannot be indexed');
  });
});

// --- a table that evolves ---

describe("an old handle", () => {
  const v1 = { primaryKey: "id", columns: { id: "string", n: "number" } } as const satisfies TableSchema;
  const v2 = { primaryKey: "id", columns: { ...v1.columns, nick: "string?" } } as const satisfies TableSchema;
  const OTHER =
    'INVALID_ARGUMENT: libredb: table "c" does not have the schema of this handle any more; ' +
    "call table() again with the current one";

  /** Every operation of a handle, and of the queries it gave away before. */
  const operations = (t: ReturnType<typeof table>): [string, () => unknown][] => {
    const [all, where] = [t.all(), t.where({ n: 1 })];
    return [
      ["insert", () => t.insert({ id: "2", n: 2 })],
      ["get", () => t.get("1")],
      ["delete", () => t.delete("1")],
      ["all", () => all.toArray()],
      ["where", () => where.toArray()],
      ["select", () => t.select("id").toArray()],
      ["join", () => t.join(t, "id", "id").toArray()],
      ["createIndex", () => t.createIndex("n")],
      ["createIndex on what it does not know", () => t.createIndex("nick")],
      ["dropIndex", () => t.dropIndex("n")],
    ];
  };

  test("throws at every operation once the table evolved, and says what to do", () => {
    const db = open();
    const old = table(db, "c", v1);
    old.insert({ id: "1", n: 1 });
    const all = operations(old);
    const now = table(db, "c", v2, { evolve: true });
    for (const [name, operation] of all) expect(refusal(operation), name).toBe(OTHER);
    expect(now.all().toArray()).toEqual([{ id: "1", n: 1, nick: null }]);
    // What the message says.
    const again = table(db, "c", catalog(db).get("c")?.schema as TableSchema);
    expect(again.insert({ id: "2", n: 2, nick: "a" })).toEqual({ changed: 1 });
  });

  test("throws as well when the entry is gone, and table() brings it back", () => {
    const db = open();
    const old = table(db, "c", v1);
    old.insert({ id: "1", n: 1 });
    const all = operations(old);
    kv(db).delete("\x00libredb:catalog:c");
    for (const [name, operation] of all) expect(refusal(operation), name).toBe(OTHER);
    expect(table(db, "c", v1).get("1")).toEqual({ id: "1", n: 1 });
    expect(old.get("1")).toEqual({ id: "1", n: 1 });
  });

  test("keeps the schema it was given, also when the caller changes that object", () => {
    const db = open();
    const columns: { [name: string]: "string" | "number" | "string?" } = { ...v1.columns };
    const schema = { primaryKey: "id", columns };
    const old = table(db, "c", schema);
    old.insert({ id: "1", n: 1 });
    columns["nick"] = "string?";
    expect(old.get("1")).toEqual({ id: "1", n: 1 });
    expect(() => old.insert({ id: "2", n: 2, nick: "a" })).toThrow('unknown column "nick"');
    old.insert({ id: "2", n: 2 });
    const now = table(db, "c", schema, { evolve: true });
    now.createIndex("nick");
    expect(refusal(() => old.insert({ id: "3", n: 3 }))).toBe(OTHER);
    expect(now.where({ nick: null }).select("id").toArray()).toEqual([{ id: "1" }, { id: "2" }]);
  });
});

describe("a new column with the name of an indexed path", () => {
  const v1: TableSchema = { primaryKey: "id", columns: { id: "string", m: "object" } };
  const evolved = (type: "string?" | "object?"): TableSchema => ({
    primaryKey: "id",
    columns: { ...v1.columns, "m.city": type },
  });
  const CITY = STALE.replace('"v"', '"m.city"') + '"m.city") builds it again';
  const cities = (t: ReturnType<typeof table>, city: string | null): unknown[] =>
    t
      .where({ "m.city": city })
      .toArray()
      .map((row) => row["id"]);

  /** A table with an index on the path, which was asked and is trusted. */
  function indexed(): Database {
    const db = open();
    const t = table(db, "c", v1);
    t.insert({ id: "1", m: { city: "Izmir" } });
    t.createIndex("m.city");
    expect([cities(t, "Izmir"), cities(t, null)]).toEqual([["1"], []]);
    return db;
  }

  test("makes the index stale, and createIndex() builds it for the column", () => {
    const db = indexed();
    const t = table(db, "c", evolved("string?"), { evolve: true });
    expect(refusal(() => cities(t, null))).toBe(CITY);
    expect(refusal(() => cities(t, "Izmir"))).toBe(CITY);
    t.createIndex("m.city");
    expect([cities(t, "Izmir"), cities(t, null)]).toEqual([[], ["1"]]);
  });

  test("of a type that no index holds: createIndex() says that dropIndex() is the way, and it is", () => {
    const db = indexed();
    const t = table(db, "c", evolved("object?"), { evolve: true });
    expect(refusal(() => cities(t, null))).toBe(CITY);
    const refused =
      'INVALID_ARGUMENT: libredb: "m.city" cannot be indexed: ' +
      "it is no string, number or boolean column and no path into an object column";
    expect(refusal(() => t.createIndex("m.city"))).toBe(`${refused}; dropIndex("m.city") removes its old index`);
    expect(t.dropIndex("m.city")).toEqual({ changed: 1 });
    expect([cities(t, "Izmir"), cities(t, null)]).toEqual([[], ["1"]]);
    expect(refusal(() => t.createIndex("m.city"))).toBe(refused);
  });

  test.each(["before the write", "right behind the write", "behind all of it"])(
    "is noticed by a caller who goes on when the evolution is cut off %s",
    (where) => {
      const db = indexed();
      const cut = new RangeError("Maximum call stack size exceeded");
      db.transact((tx) => {
        const cutOff: Transaction = {
          get: (key) => tx.get(key),
          delete: (key) => tx.delete(key),
          getRange: (start, end) => tx.getRange(start, end),
          set(key, value) {
            if (where !== "before the write") tx.set(key, value);
            if (where !== "behind all of it") throw cut;
          },
        };
        const inside: Store = {
          within: db,
          transact(run) {
            run(cutOff);
            throw cut;
          },
        };
        expect(() => table(inside, "c", evolved("string?"), { evolve: true })).toThrow(cut);
      });
      if (where === "before the write") {
        expect(cities(table(db, "c", v1), "Izmir")).toEqual(["1"]);
      } else {
        const t = table(db, "c", evolved("string?"));
        expect(refusal(() => cities(t, null))).toBe(CITY);
      }
    },
  );

  test("in a transaction that is given up changes nothing", () => {
    const db = indexed();
    const old = table(db, "c", v1);
    const enough = new Error("the caller gives up");
    expect(() =>
      db.transact((tx) => {
        const t = table({ transact: (run) => run(tx), within: db }, "c", evolved("string?"), { evolve: true });
        t.insert({ id: "2", m: {}, "m.city": "Bursa" });
        t.createIndex("m.city");
        expect([cities(t, "Bursa"), cities(t, null)]).toEqual([["2"], ["1"]]);
        throw enough;
      }),
    ).toThrow(enough);
    expect(catalog(db).get("c")?.schema).toEqual(v1);
    expect([cities(old, "Izmir"), cities(old, null), cities(old, "Bursa")]).toEqual([["1"], [], []]);
  });
});

describe("a column that becomes nullable", () => {
  const V1: TableSchema = { primaryKey: "id", columns: { id: "string", a: "string" } };
  const V2: TableSchema = { primaryKey: "id", columns: { id: "string", a: "string?" } };
  const row = { id: "1", a: "x" };

  // A row without a column that it had to have, which only somebody who writes past the
  // lenses makes, has no entry. When the column becomes nullable, it reads as null.
  test.each(["", "before the write", "right behind the write", "behind all of it"])(
    "an index on a column that becomes nullable is compared again, also when the evolution is cut off %s",
    (where) => {
      const db = open();
      const old = table(db, "c", V1);
      old.insert(row);
      kv(db).set("c:2", '{"id":"2"}');
      old.createIndex("a");
      expect(old.where({ a: "x" }).toArray()).toEqual([row]); // from here on it is trusted
      const cut = new RangeError("Maximum call stack size exceeded");
      const act = (tx: Transaction): void => {
        const cutOff: Transaction = {
          get: (key) => tx.get(key),
          delete: (key) => tx.delete(key),
          getRange: (start, end) => tx.getRange(start, end),
          set(key, value) {
            if (where !== "before the write") tx.set(key, value);
            if (where.endsWith("the write")) throw cut;
          },
        };
        const inside: Store = {
          within: db,
          transact(run) {
            const result = run(cutOff);
            if (where !== "") throw cut;
            return result;
          },
        };
        table(inside, "c", V2, { evolve: true });
      };
      db.transact((tx) => {
        if (where === "") act(tx);
        else expect(() => act(tx)).toThrow(cut);
      });
      if (where === "before the write") {
        expect(old.where({ a: "x" }).toArray()).toEqual([row]);
        return;
      }
      const t = table(db, "c", V2);
      expect(refusal(() => t.where({ a: null }).toArray())).toBe(`${STALE.replace('"v"', '"a"')}"a") builds it again`);
      t.createIndex("a");
      expect(t.where({ a: null }).select("id").toArray()).toEqual([{ id: "2" }]);
    },
  );
});

test("evolving to an equal schema does not make an index be compared again", () => {
  const { store, documents } = counting(open());
  const schema: TableSchema = { primaryKey: "id", columns: { id: "string", n: "number" } };
  const t = table(store, "c", schema);
  t.insert({ id: "1", n: 1 });
  t.createIndex("n");
  t.where({ n: 1 }).toArray();
  documents();
  expect(table(store, "c", schema, { evolve: true }).where({ n: 1 }).toArray()).toEqual([{ id: "1", n: 1 }]);
  expect(documents()).toBe(0);
});

// --- 12a. a transaction of the caller, who catches what a write throws ---

test.each([
  ["name", "email"],
  ["email", "name"],
])("a refused put changes no entry (indexes on %s, then %s)", (first, second) => {
  const { db, c } = filled({ 1: { name: "ada", email: "ada@x.io" }, 2: { name: "bob", email: "bob@x.io" } });
  for (const field of [first, second]) c.createIndex(field, { unique: field === "email" });
  db.transact((tx) => {
    const inside = doc({ transact: (run) => run(tx), within: db }, "c");
    expect(refusal(() => inside.put("2", { name: "carl", email: "ada@x.io" }))).toStartWith("NOT_UNIQUE");
    inside.put("3", { name: "dora", email: "dora@x.io" });
  });
  expect(["bob", "carl", "dora"].map((name) => ids(c, { name }))).toEqual([["2"], [], ["3"]]);
  expect(entries(db).length).toBe(6);
});

// --- 12a2. a write that ends half way, and a body that goes on ---

/** `tx`, whose write number `n` (from 0) throws as it would when the stack runs out there. */
function failing(tx: Transaction, n: number): Transaction {
  const next = (): void => {
    if (n-- === 0) throw new RangeError("Maximum call stack size exceeded");
  };
  return {
    get: (key) => tx.get(key),
    getRange: (start, end) => tx.getRange(start, end),
    set(key, value) {
      next();
      tx.set(key, value);
    },
    delete(key) {
      next();
      tx.delete(key);
    },
  };
}

const HALF_WAY: [what: string, writes: number, act: (store: Store) => void][] = [
  ["put, a new document", 3, (s) => doc(s, "c").put("9", { email: "new", n: 9 })],
  ["put, the same values", 1, (s) => doc(s, "c").put("1", { email: "a", n: 1, more: true })],
  ["put, other values", 5, (s) => doc(s, "c").put("1", { email: "new", n: 11 })],
  ["put, no values", 3, (s) => doc(s, "c").put("1", { other: 1 })],
  ["delete", 3, (s) => doc(s, "c").delete("1")],
  ["dropIndex", 5, (s) => doc(s, "c").dropIndex("email")],
  ["createIndex", 5, (s) => doc(s, "c").createIndex("tag")],
  ["kv set", 1, (s) => kv(s).set("c:1", '{"email":"new","n":11}')],
  ["kv delete", 1, (s) => kv(s).delete("c:1")],
];

test.each(HALF_WAY)("a write that ends half way gives no wrong answer: %s", (_, writes, act) => {
  const wrong: string[] = [];
  /** Compare every lookup with the scan. STALE_INDEX is an answer too. */
  const ask = (c: DocCollection, when: string): void => {
    const all = c.all().toArray();
    for (const [field, values] of Object.entries({ email: ["a", "b", "new"], n: [1, 5, 9, 11], tag: ["a"] })) {
      for (const value of values) {
        try {
          const right = all.filter((row) => row.doc[field] === value).map(({ id }) => id);
          const found = ids(c, { [field]: value });
          if (found.join() !== right.join())
            wrong.push(`${when}: ${field} ${value} is [${right.join()}], found [${found.join()}]`);
        } catch (error) {
          expect((error as LibreDbError).code).toBe("STALE_INDEX");
        }
      }
    }
  };
  for (let n = 0; n <= writes; n++) {
    const fs = new SimFS(n);
    let db = open({ path: "db", fs });
    const c = doc(db, "c");
    for (const [id, email] of Object.entries({ 1: "a", 2: "a", 3: "b", 4: "c" })) {
      c.put(id, { email, n: Number(id), tag: email });
    }
    c.createIndex("email");
    c.createIndex("n", { unique: true });
    ids(c, { email: "a" });
    ids(c, { n: 1 }); // from here on both are trusted
    let stopped = false;
    db.transact((tx) => {
      const inside: Store = { transact: (run) => run(tx), within: db };
      try {
        act({ transact: (run) => run(failing(tx, n)), within: db });
      } catch (error) {
        expect(error).toBeInstanceOf(RangeError);
        stopped = true;
      }
      ask(doc(inside, "c"), `write ${n}, inside`);
      try {
        doc(inside, "c").put("5", { email: "b", n: 5 });
      } catch (error) {
        expect((error as LibreDbError).code).toBe("STALE_INDEX");
      }
    });
    expect(stopped).toBe(n < writes);
    ask(c, `write ${n}, after the commit`);
    db.close();
    db = open({ path: "db", fs });
    ask(doc(db, "c"), `write ${n}, opened again`);
  }
  expect(wrong).toEqual([]);
});

// --- 12a3. a commit that the disk refuses, and the open database that goes on ---

/** What the indexes were before: known to agree, not compared yet, or left behind by kv. */
const KNOWN = ["trusted", "not compared", "stale"] as const;
const NOT_COMMITTED: [what: string, states: readonly (typeof KNOWN)[number][], act: (store: Store) => void][] = [
  ...HALF_WAY.map(([what, , act]): (typeof NOT_COMMITTED)[number] => [what, KNOWN, act]),
  ["dropIndex, unique", KNOWN, (s) => doc(s, "c").dropIndex("n")],
  ["createIndex, unique", KNOWN, (s) => doc(s, "c").createIndex("tag", { unique: true })],
  // Of an index that is right it writes nothing, so there is nothing to refuse.
  ["createIndex, which builds it again", ["stale"], (s) => doc(s, "c").createIndex("email")],
];

describe.each(NOT_COMMITTED)("a write that the disk refuses gives no wrong answer: %s", (_, states, act) => {
  test.each(states)("indexes %s", (known) => {
    for (const fault of ["append", "fsync"] as const) {
      const fs = new SimFS(1);
      const db = open({ path: "db", fs });
      const c = doc(db, "c");
      for (const [id, email] of Object.entries({ 1: "a", 2: "a", 3: "b" })) {
        c.put(id, { email, n: Number(id), tag: `t${id}` });
      }
      c.createIndex("email");
      c.createIndex("n", { unique: true });
      const lookups: [Parameters<DocCollection["find"]>[0], string[]][] = [
        [{ email: "a" }, ["1", "2"]],
        [{ email: "b" }, ["3"]],
        [{ email: "new" }, []],
        [{ n: 1 }, ["1"]],
        [{ n: 9 }, []],
        [{ n: 11 }, []],
        [{ tag: "t1" }, ["1"]],
      ];
      if (known === "trusted") for (const [predicate, found] of lookups) expect(ids(c, predicate)).toEqual(found);
      if (known === "stale") {
        kv(db).set("c:4", '{"email":"a","n":4,"tag":"t4"}');
        lookups[0]?.[1].push("4");
      }
      const [held, kept] = [c.all().toArray(), entries(db)];

      /** Whatever is asked, the answer is that of the acknowledged documents, or STALE_INDEX where kv is to blame. */
      const ask = (from: DocCollection, when: string): void => {
        expect(from.all().toArray(), when).toEqual(held);
        expect(entries(db), when).toEqual(kept);
        expect(
          catalog(db)
            .get("c")
            ?.indexes?.map(({ field }) => field),
        ).toEqual(["email", "n"]);
        for (const [predicate, found] of lookups) {
          const what = `${fault}, ${when}: ${JSON.stringify(predicate)}`;
          if (known === "stale" && !("tag" in predicate)) {
            expect(
              refusal(() => ids(from, predicate)),
              what,
            ).toStartWith("STALE_INDEX: ");
          } else expect(ids(from, predicate), what).toEqual(found);
        }
      };

      if (fault === "append") fs.armAppendError();
      else fs.armFsyncError();
      // A unique index that is stale refuses a put before there is anything to commit.
      const refused = (write: () => void): void =>
        expect(refusal(write)).toMatch(known === "stale" ? /^(FAILED|STALE_INDEX): / : /^FAILED: /);
      refused(() => act(db)); // the write that finds the disk full
      expect(refusal(() => kv(db).set("other", "x"))).toStartWith("FAILED: ");
      ask(c, "after it");
      refused(() => act(db)); // the same one on the latched database
      ask(c, "after the second");
      // In a transaction of the caller, whose lookups see its own writes and are of no worth outside.
      refused(() =>
        db.transact((tx) => {
          const inside: Store = { transact: (run) => run(tx), within: db };
          act(inside);
          for (const [predicate] of lookups) {
            try {
              ids(doc(inside, "c"), predicate);
            } catch (error) {
              expect((error as LibreDbError).code).toBe("STALE_INDEX");
            }
          }
        }),
      );
      ask(c, "after a transaction");
      ask(doc(db, "c"), "through a new handle");
    }
  });
});

const WIDER: { [column: string]: ColumnType } = { id: "string", a: "string", m: "object?" };
const evolve = (s: Store, more: { [column: string]: ColumnType }) =>
  table(s, "t", { primaryKey: "id", columns: { ...WIDER, ...more } }, { evolve: true });

test.each<[what: string, act: (store: Store) => void]>([
  [
    "insert, a new row",
    (s) => table(s, "t", { primaryKey: "id", columns: WIDER }).insert({ id: "9", a: "x", m: null }),
  ],
  ["insert, over a row", (s) => table(s, "t", { primaryKey: "id", columns: WIDER }).insert({ id: "1", a: "new" })],
  ["delete", (s) => table(s, "t", { primaryKey: "id", columns: WIDER }).delete("1")],
  ["evolve, a new column", (s) => evolve(s, { more: "string?" })],
  ["evolve, a column that becomes nullable", (s) => evolve(s, { a: "string?" })],
  ["evolve, a column with the name of an indexed path", (s) => evolve(s, { "m.k": "string?" })],
  ["evolve, and an insert behind it", (s) => evolve(s, { more: "string?" }).insert({ id: "9", a: "x", more: "z" })],
])("a write to a table that the disk refuses gives no wrong answer: %s", (_, act) => {
  for (const fault of ["append", "fsync"] as const) {
    for (const trusted of [true, false]) {
      const fs = new SimFS(1);
      const db = open({ path: "db", fs });
      const t = table(db, "t", { primaryKey: "id", columns: WIDER });
      const rows: Row[] = ["1", "2", "3"].map((id) => ({ id, a: id === "3" ? "y" : "x", m: { k: `k${id}` } }));
      for (const row of rows) t.insert(row);
      t.createIndex("a");
      t.createIndex("m.k", { unique: true });
      const [kept, entry] = [entries(db), catalog(db).get("t")];
      /** Through the handle from before, and through one that asks for the schema again. */
      const ask = (when: string): void => {
        for (const from of [t, table(db, "t", { primaryKey: "id", columns: WIDER })]) {
          const found = (predicate: Row): unknown[] =>
            from
              .where(predicate)
              .toArray()
              .map(({ id }) => id);
          expect(from.all().toArray(), when).toEqual(rows);
          expect(found({ a: "x" }), when).toEqual(["1", "2"]);
          expect(found({ a: "new" }), when).toEqual([]);
          expect(
            ["k1", "k3", "k9"].map((k) => found({ "m.k": k })),
            when,
          ).toEqual([["1"], ["3"], []]);
          // Null is what a row without the column would read as, if the evolution had been.
          expect(found({ "m.k": null }), when).toEqual([]);
        }
        expect(entries(db), when).toEqual(kept);
        expect(catalog(db).get("t"), when).toEqual(entry);
      };
      if (trusted) ask("before it");
      if (fault === "append") fs.armAppendError();
      else fs.armFsyncError();
      expect(refusal(() => act(db))).toStartWith("FAILED: ");
      expect(refusal(() => kv(db).set("other", "x"))).toStartWith("FAILED: ");
      ask(`${fault}, after it`);
      expect(refusal(() => act(db))).toStartWith("FAILED: ");
      expect(refusal(() => db.transact((tx) => act({ transact: (run) => run(tx), within: db })))).toStartWith(
        "FAILED: ",
      );
      ask(`${fault}, after the second`);
    }
  }
});

// --- 12b. within ---

describe("a lens over a transaction", () => {
  test("does not compare again what was compared for the database it names", () => {
    const { db, c } = filled(THREE);
    c.createIndex("id", { unique: true });
    c.put("4", { id: 4 });
    const cost = (within?: Store): number => {
      const { store, documents } = counting(db, within);
      doc(store, "c").put("5", { id: 5 });
      return documents();
    };
    expect(cost(db)).toBe(0);
    expect(cost()).toBeGreaterThanOrEqual(4);
  });

  test("that is given up has found out nothing", () => {
    const { db, c } = filled({ 1: { v: "a" } });
    c.createIndex("v");
    kv(db).set("c:1", '{"v":"b"}');
    const enough = new Error("given up");
    expect(() =>
      db.transact((tx) => {
        const inside = doc({ transact: (run) => run(tx), within: db }, "c");
        expect(inside.createIndex("v")).toEqual({ changed: 2 });
        expect(ids(inside, { v: "b" })).toEqual(["1"]);
        throw enough;
      }),
    ).toThrow(enough);
    expect(refusal(() => ids(c, { v: "b" }))).toBe(STALE_PLAIN);
  });

  test("that is given up has found out nothing about an index beside one that is known", () => {
    const { db, c } = filled({ 1: { v: "a", w: 1 } });
    for (const field of ["v", "w"]) c.createIndex(field);
    kv(db).set("c:1", '{"v":"a","w":2}');
    expect(ids(c, { v: "a" })).toEqual(["1"]); // compared, and right
    const enough = new Error("given up");
    expect(() =>
      db.transact((tx) => {
        const inside = doc({ transact: (run) => run(tx), within: db }, "c");
        inside.dropIndex("w");
        inside.createIndex("w");
        expect(ids(inside, { w: 2 })).toEqual(["1"]);
        throw enough;
      }),
    ).toThrow(enough);
    expect(refusal(() => ids(c, { w: 2 }))).toStartWith("STALE_INDEX: ");
  });

  test("answers from its own transaction, also when the answer is read after it", () => {
    const { db, c } = filled({ 1: { v: "a" } });
    c.createIndex("v");
    kv(db).set("c:2", '{"v":"a"}');
    const late = db.transact((tx) => doc({ transact: (run) => run(tx), within: db }, "c").find({ v: "a" }));
    expect(c.createIndex("v")).toEqual({ changed: 3 });
    expect(ids(c, { v: "a" })).toEqual(["1", "2"]);
    // The transaction goes on seeing the entries from before the repair.
    expect(refusal(() => late.toArray())).toBe(STALE_PLAIN);
  });
});

// --- 12c. and 12d. what kv does below the lenses ---

test.each(["null", "0", "false", '""', '"text"', "7", "[1]"])("a stored %s is no document and has no entry", (raw) => {
  const { db, c } = filled({ 1: { v: "a" } });
  for (const id of ["2", "3"]) kv(db).set(`c:${id}`, raw);
  expect(c.createIndex("v", { unique: true })).toEqual({ changed: 1 });
  expect(entries(db)).toEqual(['c:v:3:"a":1']);
  expect(ids(c, { v: "a" })).toEqual(["1"]);
  c.put("2", { v: "b" });
  expect(c.delete("3")).toEqual({ changed: 1 });
  expect(entries(db)).toEqual(['c:v:3:"a":1', 'c:v:3:"b":2']);
  expect(ids(c, { v: "b" })).toEqual(["2"]);
});

test("what kv writes under the reserved marker makes every index be asked again", () => {
  const { db, c } = filled({ 1: { v: "a" } });
  c.createIndex("v");
  const d = doc(db, "d");
  d.put("1", { v: "a" });
  d.createIndex("v");
  expect([ids(c, { v: "a" }), ids(d, { v: "a" })]).toEqual([["1"], ["1"]]);
  for (const name of ["c", "d"]) kv(db).delete(`${INDEX}${name}:v:3:"a":1`);
  expect(refusal(() => ids(c, { v: "a" }))).toBe(STALE_PLAIN);
  expect(refusal(() => ids(d, { v: "a" }))).toBe(STALE_PLAIN.replace('"c"', '"d"'));
});

test("a stored value that is no JSON stops what has to read it, until kv removes it", () => {
  const { db, c } = filled({ 1: { v: "a" } });
  kv(db).set("c:2", "no JSON");
  c.put("2", { v: "b" }); // without an index nobody looks at what was there
  c.createIndex("v");
  kv(db).set("c:2", "no JSON");
  const before = kv(db).prefix("\x00").toArray();
  for (const action of [
    () => c.put("2", { v: "c" }),
    () => c.delete("2"),
    () => ids(c, { v: "a" }),
    () => c.createIndex("v"),
  ]) {
    expect(action).toThrow(SyntaxError);
  }
  expect(kv(db).prefix("\x00").toArray()).toEqual(before);
  kv(db).delete("c:2");
  expect(c.createIndex("v").changed).toBeGreaterThan(0);
  expect(ids(c, { v: "a" })).toEqual(["1"]);
});
