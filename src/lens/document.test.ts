import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Persistence cases use a real path, so open through the Node entry (which
// defaults the node:fs adapter); the kernel carries no default filesystem.
import { catalog, LibreDbError, open, type Predicate } from "../index.ts";
import { doc, encodeDoc, decodeDoc, type Doc, type DocEntry } from "./document.ts";
import { kv } from "./kv.ts";
import { table } from "./relational.ts";
import { SimFS } from "../sim/simfs.ts";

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

describe("document codec", () => {
  test("round-trips a flat object", () => {
    const doc: Doc = { name: "Ada", active: true, age: 36 };
    expect(decodeDoc(encodeDoc(doc))).toEqual(doc);
  });

  test("round-trips nested objects", () => {
    const doc: Doc = {
      name: "Ada",
      address: { city: "London", geo: { lat: 51.5, lng: -0.12 } },
    };
    expect(decodeDoc(encodeDoc(doc))).toEqual(doc);
  });

  test("round-trips arrays, including arrays of objects", () => {
    const doc: Doc = {
      tags: ["a", "b", "c"],
      scores: [1, 2, 3],
      items: [{ id: 1 }, { id: 2 }],
    };
    expect(decodeDoc(encodeDoc(doc))).toEqual(doc);
  });

  test("round-trips numbers without coercion (number stays number)", () => {
    const doc: Doc = { int: 42, float: 3.14159, negative: -7, zero: 0 };
    const back = decodeDoc(encodeDoc(doc));
    expect(back).toEqual(doc);
    // Type fidelity matters for find()'s structural equality later: a number
    // must not come back as a string.
    expect(typeof back["int"]).toBe("number");
    expect(back["int"]).not.toBe("42");
  });

  test("round-trips unicode strings byte-for-byte", () => {
    const doc: Doc = { greeting: "merhaba", emoji: "x", astral: "\u{1F600}" };
    expect(decodeDoc(encodeDoc(doc))).toEqual(doc);
  });

  test("round-trips null, booleans, and the empty object", () => {
    expect(decodeDoc(encodeDoc({}))).toEqual({});
    const doc: Doc = { missing: null, yes: true, no: false };
    expect(decodeDoc(encodeDoc(doc))).toEqual(doc);
  });

  test("encodeDoc produces UTF-8 JSON bytes", () => {
    const bytes = encodeDoc({ a: 1 });
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(bytes)).toBe('{"a":1}');
  });

  test("decodeDoc reads UTF-8 JSON bytes from any source", () => {
    const bytes = new TextEncoder().encode('{"hello":"world"}');
    expect(decodeDoc(bytes)).toEqual({ hello: "world" });
  });
});

describe("DocEntry", () => {
  test("pairs an id with its document (compile-time contract)", () => {
    const entry: DocEntry = { id: "u1", doc: { name: "Ada" } };
    expect(entry.id).toBe("u1");
    expect(entry.doc["name"]).toBe("Ada");
  });
});

describe("doc collection — by-id CRUD", () => {
  /** Temp directories created during the run, cleaned up after each test. */
  const dirs: string[] = [];
  const tempPath = (name: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "libredb-doc-"));
    dirs.push(dir);
    return join(dir, name);
  };

  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  test("put then get returns the stored document", () => {
    const db = open();
    const users = doc(db, "users");
    users.put("u1", { name: "Ada", age: 36 });
    expect(users.get("u1")).toEqual({ name: "Ada", age: 36 });
    db.close();
  });

  test("get returns undefined for an id that was never put", () => {
    const db = open();
    const users = doc(db, "users");
    expect(users.get("missing")).toBeUndefined();
    db.close();
  });

  test("put reports one changed entry, even when overwriting, and replaces the doc", () => {
    const db = open();
    const users = doc(db, "users");
    expect(users.put("u1", { name: "Ada" })).toEqual({ changed: 1 });
    expect(users.put("u1", { name: "Grace" })).toEqual({ changed: 1 });
    expect(users.get("u1")).toEqual({ name: "Grace" });
    db.close();
  });

  test("delete of an existing id removes it and reports one change", () => {
    const db = open();
    const users = doc(db, "users");
    users.put("u1", { name: "Ada" });
    expect(users.delete("u1")).toEqual({ changed: 1 });
    expect(users.get("u1")).toBeUndefined();
    db.close();
  });

  test("delete of an absent id is a no-op and reports zero changes", () => {
    const db = open();
    const users = doc(db, "users");
    expect(users.delete("never-put")).toEqual({ changed: 0 });
    db.close();
  });

  test("documents preserve JSON type fidelity through a put/get round-trip", () => {
    const db = open();
    const records = doc(db, "records");
    const original: Doc = {
      int: 42,
      nested: { city: "London", geo: { lat: 51.5 } },
      tags: ["a", "b"],
      active: true,
      missing: null,
    };
    records.put("r1", original);
    const back = records.get("r1");
    expect(back).toEqual(original);
    // A number must not come back as a string (find()'s structural equality
    // depends on this in D4).
    expect(typeof back?.["int"]).toBe("number");
    db.close();
  });

  test("collections sharing an id do not collide (point-level isolation)", () => {
    const db = open();
    const users = doc(db, "users");
    const posts = doc(db, "posts");
    users.put("1", { name: "Ada" });
    posts.put("1", { title: "On Computing" });
    // Same id, different collections -> independent documents.
    expect(users.get("1")).toEqual({ name: "Ada" });
    expect(posts.get("1")).toEqual({ title: "On Computing" });
    // Deleting from one collection leaves the other intact.
    users.delete("1");
    expect(users.get("1")).toBeUndefined();
    expect(posts.get("1")).toEqual({ title: "On Computing" });
    db.close();
  });

  test("a put through the lens is durable and survives a reopen", () => {
    const path = tempPath("doc-durable");
    const first = open({ path });
    doc(first, "users").put("u1", { name: "Ada", active: true });
    first.close();

    const second = open({ path });
    expect(doc(second, "users").get("u1")).toEqual({
      name: "Ada",
      active: true,
    });
    second.close();
  });
});

describe("doc collection — all() scan", () => {
  test("returns every document in the collection, in ascending id order", () => {
    const db = open();
    const users = doc(db, "users");
    // Insert out of order; byte order on the ids is u1 < u10 < u2.
    users.put("u2", { name: "Grace" });
    users.put("u1", { name: "Ada" });
    users.put("u10", { name: "Linus" });
    expect(users.all().toArray()).toEqual([
      { id: "u1", doc: { name: "Ada" } },
      { id: "u10", doc: { name: "Linus" } },
      { id: "u2", doc: { name: "Grace" } },
    ]);
    db.close();
  });

  test("returns an empty result for a collection with no documents", () => {
    const db = open();
    expect(doc(db, "empty").all().toArray()).toEqual([]);
    db.close();
  });

  test("strips the collection prefix to recover the id, and decodes the doc with fidelity", () => {
    const db = open();
    const records = doc(db, "records");
    records.put("r1", {
      int: 42,
      nested: { city: "London" },
      tags: ["a", "b"],
    });
    const [only] = records.all().toArray();
    expect(only?.id).toBe("r1");
    expect(only?.doc).toEqual({
      int: 42,
      nested: { city: "London" },
      tags: ["a", "b"],
    });
    // Type fidelity carried through the scan, not just point get.
    expect(typeof only?.doc["int"]).toBe("number");
    db.close();
  });

  // MANDATORY: collection isolation. A scan of one
  // collection must never see another's documents, even when one collection
  // name is a byte-prefix of the other ("users" vs "users2"). The `:` separator
  // is the boundary token and must hold on raw bytes, not UTF-16.
  test("a collection scan does not see another collection's documents", () => {
    const db = open();
    const users = doc(db, "users");
    const users2 = doc(db, "users2");
    users.put("u1", { name: "Ada" });
    users.put("u2", { name: "Grace" });
    users2.put("x1", { name: "Other" });

    expect(users.all().toArray()).toEqual([
      { id: "u1", doc: { name: "Ada" } },
      { id: "u2", doc: { name: "Grace" } },
    ]);
    // The reverse direction too: users2 sees only its own document, none of users'.
    expect(users2.all().toArray()).toEqual([{ id: "x1", doc: { name: "Other" } }]);
    db.close();
  });

  test("the result is lazy and re-iterable: a second pass observes later writes", () => {
    const db = open();
    const users = doc(db, "users");
    users.put("u1", { name: "Ada" });
    const all = users.all();
    expect(all.toArray()).toHaveLength(1);
    // The same Result, iterated again after a write, re-runs the scan.
    users.put("u2", { name: "Grace" });
    expect(all.toArray()).toHaveLength(2);
    db.close();
  });
});

describe("doc collection: a leading U+FEFF", () => {
  test("is a part of the collection's name and of an id, and a scan gives the whole id", () => {
    const db = open();
    const marked = doc(db, "\ufeffc");
    marked.put("one", { n: 1 });
    marked.put("\ufefftwo", { n: 2 });
    const rows = [
      { id: "one", doc: { n: 1 } },
      { id: "\ufefftwo", doc: { n: 2 } },
    ];
    expect(marked.all().toArray()).toEqual(rows);
    expect(marked.find({ n: 1 }).toArray()).toEqual(rows.slice(0, 1));
    expect(marked.get(rows[1]?.id as string)).toEqual({ n: 2 });
    // The id alone, in a collection with a plain name.
    doc(db, "plain").put("\ufeffid", {});
    expect(doc(db, "plain").all().toArray()).toEqual([{ id: "\ufeffid", doc: {} }]);
    db.close();
  });

  test("in front of a document's JSON is no part of it: the text of a file, written through kv, is still read", () => {
    const db = open();
    const people = doc(db, "people");
    people.put("1", { name: "Ada" });
    kv(db).set("people:2", '\ufeff{"name":"Grace"}');
    expect(people.get("2")).toEqual({ name: "Grace" });
    expect(people.find({ name: "Grace" }).toArray()).toEqual([{ id: "2", doc: { name: "Grace" } }]);
    expect(people.all().toArray()).toHaveLength(2);
    db.close();
  });
});

describe("doc collection: what is no JSON object is refused", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  /** What a caller without types can hand to put(), and a cyclic object, which JSON refuses itself. */
  const cyclic: Record<string, unknown> = {};
  cyclic["self"] = cyclic;
  const noObjects: [name: string, value: unknown][] = [
    ["undefined", undefined],
    ["a function", () => 1],
    ["a symbol", Symbol("s")],
    ["null", null],
    ["NaN", NaN],
    ["a Date", new Date(0)],
    ["a text", "text"],
    ["a text that begins like an object", "{}"],
    ["a number", 1],
    ["a boolean", true],
    ["an array", [{ a: 1 }]],
  ];

  test.each(noObjects)("%s, and the collection reads as before", (_name, value) => {
    const c = doc(open(), "c");
    c.put("1", { a: 1 });
    expect(refusal(() => c.put("2", value as Doc))).toBe("INVALID_ARGUMENT: libredb: a document must be a JSON object");
    expect(c.get("2")).toBeUndefined();
    expect(c.all().toArray()).toEqual([{ id: "1", doc: { a: 1 } }]);
    expect(c.find({ a: 1 }).toArray()).toHaveLength(1);
  });

  test.each([
    ["undefined", undefined],
    ["a cyclic object", cyclic],
  ] as [string, unknown][])(
    "a first put of %s leaves no collection in the catalog, also where the caller catches the error and goes on",
    (_name, value) => {
      const dir = mkdtempSync(join(tmpdir(), "libredb-refused-"));
      dirs.push(dir);
      const path = join(dir, "db");
      for (const db of [open(), open({ path })]) {
        expect(() => doc(db, "alone").put("1", value as Doc)).toThrow();
        db.transact((tx) => {
          expect(() => doc({ transact: (run) => run(tx) }, "within").put("1", value as Doc)).toThrow();
          tx.set(new TextEncoder().encode("beside"), new Uint8Array([1]));
        });
        expect([...catalog(db).keys()]).toEqual([]);
        db.close();
      }
      const again = open({ path });
      expect([...catalog(again).keys()]).toEqual([]);
      expect(kv(again).get("beside")).toBe("\u0001");
      again.close();
    },
  );

  test("what JSON writes as an object is a document: an instance of a class, an object without a prototype", () => {
    class Point {
      x = 1;
      y = 2;
    }
    const c = doc(open(), "c");
    c.put("class", new Point() as unknown as Doc);
    c.put("bare", Object.assign(Object.create(null) as Doc, { z: 3 }));
    expect(c.get("class")).toEqual({ x: 1, y: 2 });
    expect(c.get("bare")).toEqual({ z: 3 });
  });

  test("what an earlier version stored as a text or an array is still read", () => {
    const db = open();
    const c = doc(db, "c");
    c.put("1", { a: 1 });
    kv(db).set("c:2", '"text"');
    kv(db).set("c:3", "[1]");
    kv(db).set("c:4", "null");
    expect([c.get("2"), c.get("3"), c.get("4")] as unknown[]).toEqual(["text", [1], null]);
    expect(c.all().toArray()).toHaveLength(4);
    expect(c.find({ a: 1 }).toArray()).toEqual([{ id: "1", doc: { a: 1 } }]);
  });
});

describe("doc collection: a number that JSON cannot hold is refused", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  const lost: [name: string, document: object, message: string][] = [
    ["NaN in a field", { weight: NaN }, 'field "weight" is NaN, which JSON cannot hold'],
    ["Infinity", { weight: Infinity }, 'field "weight" is Infinity, which JSON cannot hold'],
    ["-Infinity, nested", { a: { b: { c: -Infinity } } }, 'field "c" is -Infinity, which JSON cannot hold'],
    ["one in a list, by its index", { list: [1, 2, NaN] }, 'field "2" is NaN, which JSON cannot hold'],
    ["one that toJSON() returns", { t: { toJSON: () => NaN } }, 'field "t" is NaN, which JSON cannot hold'],
    ["one behind a real null", { note: null, weight: NaN }, 'field "weight" is NaN, which JSON cannot hold'],
  ];

  test.each(lost)("%s: nothing is stored, in memory and after a reopen", (_name, document, message) => {
    const dir = mkdtempSync(join(tmpdir(), "libredb-lost-"));
    dirs.push(dir);
    const path = join(dir, "db");
    for (const db of [open(), open({ path })]) {
      expect(refusal(() => doc(db, "notes").put("a", document as Doc))).toBe(`INVALID_ARGUMENT: libredb: ${message}`);
      expect(doc(db, "notes").get("a")).toBeUndefined();
      expect(catalog(db).size).toBe(0);
      db.close();
    }
    const again = open({ path });
    expect(doc(again, "notes").get("a")).toBeUndefined();
    expect(catalog(again).size).toBe(0);
    again.close();
  });

  test("everything else is stored as JSON writes it", () => {
    const c = doc(open(), "c");
    const given = {
      nothing: null,
      text: "null",
      left: undefined,
      date: new Date(0),
      list: [undefined, 1],
      large: 1e308,
      zero: -0,
      map: new Map([[1, 2]]),
    };
    c.put("a", given as unknown as Doc);
    expect(c.get("a")).toStrictEqual({
      nothing: null,
      text: "null",
      date: "1970-01-01T00:00:00.000Z",
      list: [null, 1],
      large: 1e308,
      zero: 0,
      map: {},
    });
  });
});

describe("doc collection — find() equality filter", () => {
  /** Seed three users with overlapping field values for the filter cases. */
  const seed = (): ReturnType<typeof doc> => {
    const db = open();
    const users = doc(db, "users");
    users.put("u1", { name: "Ada", age: 36, active: true });
    users.put("u2", { name: "Grace", age: 36, active: false });
    users.put("u3", { name: "Linus", age: 21, active: true });
    return users;
  };

  test("a single field equality matches every document with that value", () => {
    const users = seed();
    expect(users.find({ age: 36 }).toArray()).toEqual([
      { id: "u1", doc: { name: "Ada", age: 36, active: true } },
      { id: "u2", doc: { name: "Grace", age: 36, active: false } },
    ]);
  });

  test("multiple fields are an implicit AND", () => {
    const users = seed();
    // age 36 matches u1 and u2; adding active:true narrows to u1 alone.
    expect(users.find({ age: 36, active: true }).toArray()).toEqual([
      { id: "u1", doc: { name: "Ada", age: 36, active: true } },
    ]);
  });

  test("an empty predicate matches every document (identity filter)", () => {
    const users = seed();
    expect(users.find({}).toArray()).toEqual(users.all().toArray());
  });

  test("returns an empty result when nothing matches", () => {
    const users = seed();
    expect(users.find({ name: "Nobody" }).toArray()).toEqual([]);
  });

  test('equality is type-sensitive: 1 is not "1", true is not "true"', () => {
    const db = open();
    const items = doc(db, "items");
    items.put("a", { qty: 1, ok: true });
    // A string predicate must not match a number/boolean field (no coercion).
    expect(items.find({ qty: "1" }).toArray()).toEqual([]);
    expect(items.find({ ok: "true" }).toArray()).toEqual([]);
    // The correctly-typed predicate matches.
    expect(items.find({ qty: 1 }).toArray()).toEqual([{ id: "a", doc: { qty: 1, ok: true } }]);
    db.close();
  });

  test("a field whose value is a nested object matches by deep structural equality", () => {
    const db = open();
    const people = doc(db, "people");
    people.put("p1", {
      name: "Ada",
      address: { city: "London", geo: { lat: 51.5, lng: -0.12 } },
    });
    people.put("p2", { name: "Grace", address: { city: "Baltimore" } });

    // Whole-value deep equality on the nested object (key order is irrelevant).
    expect(people.find({ address: { geo: { lng: -0.12, lat: 51.5 }, city: "London" } }).toArray()).toEqual([
      {
        id: "p1",
        doc: {
          name: "Ada",
          address: { city: "London", geo: { lat: 51.5, lng: -0.12 } },
        },
      },
    ]);
    // A nested object that is only a partial match (missing geo) does not match:
    // the field is compared as a whole value, not recursively as its own predicate.
    expect(people.find({ address: { city: "London" } }).toArray()).toEqual([]);
    db.close();
  });

  test("a field whose value is an array matches element-wise and in order", () => {
    const db = open();
    const posts = doc(db, "posts");
    posts.put("p1", { title: "A", tags: ["x", "y"] });
    posts.put("p2", { title: "B", tags: ["y", "x"] });
    posts.put("p3", { title: "C", tags: ["x"] });

    // Same elements in the same order match; a different order is a different
    // value (order is part of an array's identity), and a different length too.
    expect(posts.find({ tags: ["x", "y"] }).toArray()).toEqual([{ id: "p1", doc: { title: "A", tags: ["x", "y"] } }]);
    expect(posts.find({ tags: ["x"] }).toArray()).toEqual([{ id: "p3", doc: { title: "C", tags: ["x"] } }]);
    // An array predicate must not match a non-array field of the same "shape".
    posts.put("p4", { title: "D", tags: "x" });
    expect(posts.find({ tags: ["x"] }).toArray()).toEqual([{ id: "p3", doc: { title: "C", tags: ["x"] } }]);
    db.close();
  });

  test("a missing field never matches a predicate that requires it", () => {
    const db = open();
    const users = doc(db, "users");
    users.put("u1", { name: "Ada" });
    expect(users.find({ age: 36 }).toArray()).toEqual([]);
    db.close();
  });

  test("find respects collection isolation (does not match a sibling collection)", () => {
    const db = open();
    doc(db, "users").put("u1", { role: "admin" });
    doc(db, "users2").put("x1", { role: "admin" });
    expect(doc(db, "users").find({ role: "admin" }).toArray()).toEqual([{ id: "u1", doc: { role: "admin" } }]);
    db.close();
  });

  test("the find result is lazy and re-iterable: a second pass observes later writes", () => {
    const db = open();
    const users = doc(db, "users");
    users.put("u1", { name: "Ada", active: true });
    const active = users.find({ active: true });
    expect(active.toArray()).toHaveLength(1);
    users.put("u2", { name: "Grace", active: true });
    expect(active.toArray()).toHaveLength(2);
    db.close();
  });
});

describe("doc collection: find() with operators and paths", () => {
  /** One document for each kind of value of `v`, and "none", which has no `v`. */
  const values: Record<string, Doc> = {
    one: { v: 1 },
    two: { v: 2 },
    a: { v: "a" },
    b: { v: "b" },
    text2: { v: "2" },
    yes: { v: true },
    no: { v: false },
    nil: { v: null },
    list: { v: [1] },
    object: { v: { x: 1 } },
    none: { other: 1 },
  };
  const everythingBut = (...ids: string[]): string[] => Object.keys(values).filter((id) => !ids.includes(id));

  const cases: [name: string, asked: Predicate[string], found: string[]][] = [
    ["$eq", { $eq: 1 }, ["one"]],
    ["a bare value", 1, ["one"]],
    ["$ne, also the document without the field", { $ne: 1 }, everythingBut("one")],
    ["$ne null, also the document without the field", { $ne: null }, everythingBut("nil")],
    ["null, not the document without the field", null, ["nil"]],
    ["$gt, not the text 2", { $gt: 1 }, ["two"]],
    ["$gte", { $gte: 1 }, ["one", "two"]],
    ["$lt", { $lt: 2 }, ["one"]],
    ["$lte on texts", { $lte: "a" }, ["a", "text2"]],
    ["$gte the empty text: every text", { $gte: "" }, ["a", "b", "text2"]],
    ["$gt false", { $gt: false }, ["yes"]],
    ["$lte false, not null", { $lte: false }, ["no"]],
    ["several operators, all of which hold", { $gte: 1, $lt: 2 }, ["one"]],
    ["$in", { $in: [1, "a", null, [1]] }, ["one", "a", "nil", "list"]],
    ["$in an empty list", { $in: [] }, []],
    ["$eq an object", { $eq: { x: 1 } }, ["object"]],
    ["a bare object", { x: 1 }, ["object"]],
    ["an empty object, which is no operator and here not stored", {}, []],
  ];

  test.each(cases)("%s", (_name, asked, found) => {
    const c = doc(open(), "values");
    for (const [id, document] of Object.entries(values)) c.put(id, document);
    const ids = [...c.find({ v: asked })].map((entry) => entry.id);
    expect(ids).toEqual(found.toSorted());
  });

  test("only the first level is read as operators, and {} finds a stored {}", () => {
    const c = doc(open(), "c");
    c.put("empty", { v: {} });
    c.put("nested", { v: { a: { $gt: 1 } } });
    c.put("larger", { v: { a: 2 } });
    c.put("dollar", { v: { $id: "a" } });
    const ids = (asked: Predicate[string]): string[] => [...c.find({ v: asked })].map((entry) => entry.id);
    expect(ids({})).toEqual(["empty"]);
    expect(ids({ a: { $gt: 1 } })).toEqual(["nested"]);
    expect(ids({ $eq: { $id: "a" } })).toEqual(["dollar"]);
  });

  test("operators on several fields are an AND", () => {
    const c = doc(open(), "c");
    c.put("1", { age: 17, city: "Ankara" });
    c.put("2", { age: 30, city: "Ankara" });
    c.put("3", { age: 30, city: "Izmir" });
    expect(c.find({ age: { $gte: 18, $lt: 65 }, city: { $in: ["Ankara"] } }).toArray()).toEqual([
      { id: "2", doc: { age: 30, city: "Ankara" } },
    ]);
  });

  test.each([
    ["a.b.c", 1, ["1", "2"]],
    ["x.y", 1, ["1"]],
    ["x.y", 2, []],
    ["list.0.z", 1, []],
    ["toString.name", "toString", []],
    ["toString", { $ne: 1 }, ["1", "2", "3"]],
    ["a.", 1, []],
    ["", 1, []],
  ] as [string, Predicate[string], string[]][])("the path %p with %j", (path, asked, found) => {
    const c = doc(open(), "paths");
    c.put("1", { a: { b: { c: 1 } }, "x.y": 1, x: { y: 2 }, list: [{ z: 1 }] });
    c.put("2", { "a.b": { c: 1 } });
    c.put("3", { "a.b": 5, a: { b: { c: 1 } } });
    expect([...c.find({ [path]: asked })].map((entry) => entry.id)).toEqual(found);
  });

  // Each against an EMPTY collection: the mistake is one of the call, not of a row.
  const noJson =
    'INVALID_ARGUMENT: libredb: predicate field "v" holds a value that JSON cannot (undefined, NaN, a Date, a RegExp). ' +
    "Dates are stored as text: use toISOString(). To not filter by the field, omit it.";
  test.each([
    ["undefined", undefined],
    ["NaN", NaN],
    ["an infinity", -Infinity],
    ["a Date", new Date(0)],
    ["a boxed number", Object(1)],
    ["a function", () => 1],
    ["a symbol", Symbol("s")],
    ["a RegExp", /^A/],
    ["a Map", new Map([["a", 1]])],
    ["a Set", new Set([1])],
    ["a RegExp inside $in", { $in: ["a", /^A/] }],
    ["a Map inside an object", { x: new Map() }],
    ["a Promise that nobody awaited", Promise.resolve("a")],
    ["undefined inside an object", { x: undefined }],
    ["a Date inside a list", [new Date(0)]],
    ["NaN inside an operator", { $gt: NaN }],
    ["undefined inside $in", { $in: [1, undefined] }],
    ["undefined inside an operator beside another", { $gte: 1, $lt: undefined }],
  ])("refuses %s", (_name, asked) => {
    expect(refusal(() => doc(open(), "empty").find({ v: asked } as Predicate))).toBe(noJson);
  });

  test.each([
    ["undefined", undefined],
    ["null", null],
    ["a function, which filter() takes", () => false],
    ["a list", [{ v: 1 }]],
    ["an empty list", []],
    ["a text", ""],
    ["a number", 5],
    ["true", true],
    ["a Date", new Date(0)],
    ["a RegExp", /^A/],
    ["a Map", new Map([["v", 1]])],
  ])("refuses %s in place of a predicate", (_name, asked) => {
    const c = doc(open(), "c");
    c.put("1", { v: 1 });
    expect(refusal(() => c.find(asked as unknown as Predicate))).toBe(
      "INVALID_ARGUMENT: libredb: a predicate is an object of fields",
    );
  });

  test("a predicate can be an instance of a class, or an object without a prototype", () => {
    class Asked {
      v = { x: 1 };
    }
    const c = doc(open(), "c");
    c.put("1", { v: { x: 1 } });
    c.put("2", { v: { x: 2 } });
    for (const asked of [new Asked(), Object.assign(Object.create(null) as Predicate, new Asked())]) {
      expect([...c.find(asked as unknown as Predicate)].map((entry) => entry.id)).toEqual(["1"]);
    }
  });

  const unknown = (key: string): string =>
    `unknown operator ${key} in predicate field "v"; a value with such a key goes into $eq`;
  const operand = (name: string): string => `${name} in predicate field "v" needs a string, a number or a boolean`;
  test.each([
    [{ $gtt: 1 }, unknown("$gtt")],
    [{ $gt: 1, x: 2 }, unknown("x")],
    [{ x: 2, $gt: 1 }, unknown("x")],
    [{ $in: 1 }, '$in in predicate field "v" needs an array'],
    ...["$gt", "$gte", "$lt", "$lte"].flatMap((name) =>
      [null, [1], { x: 1 }].map((wanted): [object, string] => [{ [name]: wanted }, operand(name)]),
    ),
  ] as [object, string][])("refuses %j", (asked, message) => {
    expect(refusal(() => doc(open(), "empty").find({ v: asked } as Predicate))).toBe(
      `INVALID_ARGUMENT: libredb: ${message}`,
    );
  });

  test.each([
    [{ $or: [{ v: 1 }, { v: 2 }] }, "$or"],
    [{ $not: { v: 1 } }, "$not"],
    [{ $gt: 1 }, "$gt"],
    [{ v: 1, $schema: "a" }, "$schema"],
  ] as [Predicate, string][])("refuses %j: what begins with $ is no field", (asked, name) => {
    expect(refusal(() => doc(open(), "empty").find(asked))).toBe(
      `INVALID_ARGUMENT: libredb: ${name} stands where a field is named; if a field is called that, ask for it with $eq`,
    );
  });

  test("a field that is called so is asked for with an operator, and as a step of a path like any other", () => {
    const c = doc(open(), "c");
    c.put("1", { $id: "a", ref: { $id: "x" } });
    c.put("2", { $id: "b", ref: { $id: "y" } });
    expect([...c.find({ $id: { $eq: "a" } })].map((entry) => entry.id)).toEqual(["1"]);
    expect([...c.find({ "ref.$id": "y" })].map((entry) => entry.id)).toEqual(["2"]);
  });

  test("a name every object inherits is no operator", () => {
    expect(refusal(() => doc(open(), "empty").find({ v: { $eq: 1, toString: 1 } } as Predicate))).toBe(
      `INVALID_ARGUMENT: libredb: ${unknown("toString")}`,
    );
  });

  test("the predicate is a copy: changing it later does not change a lazy result", () => {
    const c = doc(open(), "c");
    c.put("1", { v: 1, w: { x: 1 } });
    c.put("2", { v: 2, w: { x: 2 } });
    const listed = { v: { $in: [1] } };
    const bare = { w: { x: 1 } };
    const byOperator = c.find(listed);
    const byValue = c.find(bare);
    expect(byOperator.toArray().map((entry) => entry.id)).toEqual(["1"]);
    listed.v.$in.push(2);
    bare.w.x = 2;
    expect(byOperator.toArray().map((entry) => entry.id)).toEqual(["1"]);
    expect(byValue.toArray().map((entry) => entry.id)).toEqual(["1"]);
  });
});

describe("doc collection: add()", () => {
  const ENTRIES = "\x00libredb:index:";

  test("stores the document under a new id and says which, in the order of the calls", () => {
    const fs = new SimFS(1);
    let db = open({ path: "db", fs });
    const added = Array.from({ length: 50 }, (_, n) => doc(db, "logs").add({ n }));
    for (const [n, { changed, id }] of added.entries()) {
      expect(changed).toBe(1);
      expect(id).toMatch(/^[0-9a-v]{26}$/);
      expect(doc(db, "logs").get(id)).toEqual({ n });
    }
    expect(Object.keys(added[0] as object).sort()).toEqual(["changed", "id"]);
    const inOrder = added.map(({ id }, n) => ({ id, doc: { n } }));
    expect(doc(db, "logs").all().toArray()).toEqual(inOrder);
    expect(catalog(db).get("logs")).toEqual({ kind: "document" });
    db.close();
    db = open({ path: "db", fs });
    expect(doc(db, "logs").all().toArray()).toEqual(inOrder);
  });

  test("takes its ids from the generator it is given, and never overwrites", () => {
    const db = open();
    const c = doc(db, "c", { newId: () => "x" });
    c.createIndex("v");
    expect(c.add({ v: 1 })).toEqual({ changed: 1, id: "x" });
    expect(refusal(() => c.add({ v: 2 }))).toBe('NOT_UNIQUE: libredb: the new id "x" is taken in "c"');
    expect(c.all().toArray()).toEqual([{ id: "x", doc: { v: 1 } }]);
    expect(
      kv(db)
        .prefix(ENTRIES)
        .toArray()
        .map(({ key }) => key),
    ).toEqual([`${ENTRIES}c:v:1:1:x`]);
    // With put() the caller names the id, and means what is there.
    expect(c.put("x", { v: 2 })).toEqual({ changed: 1 });
    expect(c.get("x")).toEqual({ v: 2 });
  });

  test("a taken id is refused before the collection is recorded", () => {
    const db = open();
    kv(db).set("c:x", "{}");
    db.transact((tx) => {
      const c = doc({ transact: (run) => run(tx), within: db }, "c", { newId: () => "x" });
      expect(refusal(() => c.add({}))).toStartWith("NOT_UNIQUE"); // caught, and the transaction goes on
    });
    expect(catalog(db).size).toBe(0);
  });

  test("refuses what put() refuses: an id, a document, a table, a value that is taken", () => {
    const db = open();
    expect(refusal(() => doc(db, "c", { newId: () => "\ud800" }).add({}))).toStartWith("INVALID_ARGUMENT");
    expect(refusal(() => doc(db, "c").add([] as unknown as Doc))).toStartWith("INVALID_ARGUMENT");
    expect(db.transact((tx) => [...tx.getRange(new Uint8Array(), new Uint8Array([255]))])).toEqual([]);
    table(db, "t", { primaryKey: "id", columns: { id: "string" } });
    expect(refusal(() => doc(db, "t").add({}))).toBe(
      'INVALID_ARGUMENT: libredb: "t" is a relational table; use table() instead of doc()',
    );
    const users = doc(db, "users");
    users.createIndex("email", { unique: true });
    users.add({ email: "a" });
    expect(refusal(() => users.add({ email: "a" }))).toStartWith("NOT_UNIQUE");
    expect(users.all().toArray()).toHaveLength(1);
  });

  test("put() has no third argument, whatever JavaScript hands it", () => {
    const c = doc(open(), "c");
    c.put("1", { v: 1 });
    (c.put as (...handed: unknown[]) => void)("1", { v: 2 }, true);
    expect(c.get("1")).toEqual({ v: 2 });
  });
});
