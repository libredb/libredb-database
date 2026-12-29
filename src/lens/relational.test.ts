import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Persistence cases use a real path, so open through the Node entry (which
// defaults the node:fs adapter); the kernel carries no default filesystem.
import { catalog, type Database, kv, open } from "../index.ts";
import { collectionHandle, type Doc } from "./document.ts";
import { table, type Table, type TableSchema, type Row } from "./relational.ts";

// A schema exercising every column type, so type validation is checked across
// the full string|number|boolean|object set, not just one.
const userSchema: TableSchema = {
  primaryKey: "id",
  columns: {
    id: "string",
    age: "number",
    active: "boolean",
    profile: "object",
  },
};

const validUser: Row = {
  id: "u1",
  age: 30,
  active: true,
  profile: { city: "London" },
};

/** What a program can branch on, and the whole text. */
const refused = (message: string): object =>
  expect.objectContaining({ code: "INVALID_ARGUMENT", message: `libredb: ${message}` });

describe("relational schema validation (table construction)", () => {
  test("rejects a schema whose primaryKey is not a declared column", () => {
    expect(() =>
      table(open(), "users", {
        primaryKey: "missing",
        columns: { id: "string" },
      }),
    ).toThrow(/primaryKey/i);
  });

  test("rejects a schema whose primaryKey column is not a string (non-string pk)", () => {
    expect(() =>
      table(open(), "users", {
        primaryKey: "id",
        columns: { id: "number" },
      }),
    ).toThrow(/string/i);
  });

  // Recorded, it could not be corrected any more: an evolution refuses to change a type, and nothing removes a table.
  test.each(["int", "text", "String", "a string", "string??", "string|null", "", undefined, [["string"]]])(
    "refuses the column type %p before anything is recorded",
    (type) => {
      const db = open();
      const columns = { id: "string", n: type } as unknown as TableSchema["columns"];
      expect(() => table(db, "items", { primaryKey: "id", columns })).toThrow(
        refused(`column "n" has an unknown type: ${String(type)}`),
      );
      expect(catalog(db).size).toBe(0);
    },
  );

  test("accepts a well-formed schema (string primaryKey that is a declared column)", () => {
    expect(() => table(open(), "users", userSchema)).not.toThrow();
  });
});

describe("relational insert-time row validation", () => {
  test("a fully valid row inserts and reports one changed entry", () => {
    const users = table(open(), "users", userSchema);
    expect(users.insert(validUser)).toEqual({ changed: 1 });
  });

  test("a valid row is stored under <table>:<pk> (readable via the document lens)", () => {
    // The relational lens stores a row exactly where the document lens would
    // store a document of the same id, proving the <table>:<pk> layout reuses
    // the document storage scheme rather than inventing a parallel one.
    const db = open();
    table(db, "users", userSchema).insert(validUser);
    // collectionHandle: doc() itself now refuses relational names (issue #30).
    expect(collectionHandle(db, "users").get("u1")).toEqual(validUser as unknown as Doc);
  });

  test("rejects a row missing a declared column", () => {
    const users = table(open(), "users", userSchema);
    const { active, ...missingActive } = validUser;
    void active;
    expect(() => users.insert(missingActive as Row)).toThrow(/missing.*active/i);
  });

  test("rejects a row with a wrong-typed column (number where string is declared)", () => {
    const users = table(open(), "users", userSchema);
    expect(() => users.insert({ ...validUser, id: 7 } as Row)).toThrow(/id.*string/i);
  });

  test("type checks every column type (boolean and object too)", () => {
    const users = table(open(), "users", userSchema);
    expect(() => users.insert({ ...validUser, active: "yes" } as Row)).toThrow(/active.*boolean/i);
    expect(() => users.insert({ ...validUser, profile: "London" } as Row)).toThrow(/profile.*object/i);
  });

  test("rejects an array for an object column (object means a plain object, not an array)", () => {
    const users = table(open(), "users", userSchema);
    expect(() => users.insert({ ...validUser, profile: [1, 2, 3] } as Row)).toThrow(/profile.*object/i);
  });

  test.each(["id", "age", "active", "profile"])("rejects null for a column that is not nullable: %s", (column) => {
    const users = table(open(), "users", userSchema);
    expect(() => users.insert({ ...validUser, [column]: null } as unknown as Row)).toThrow(
      `column "${column}" expected ${userSchema.columns[column]}, got null`,
    );
  });

  // The example of issue #119: it was stored as { weight: null, nested: { ok: null } }.
  test("refuses a number that JSON cannot hold inside an object column, at any depth", () => {
    const db = open();
    const items = table(db, "items", { primaryKey: "sku", columns: { sku: "string", meta: "object" } });
    const insert = (meta: object): void => void items.insert({ sku: "A1", meta });
    const lost = (field: string, value: string): object =>
      refused(`field "${field}" is ${value}, which JSON cannot hold`);
    expect(() => insert({ weight: Infinity, nested: { ok: NaN } })).toThrow(lost("weight", "Infinity"));
    expect(() => insert({ weight: 1, nested: { ok: NaN } })).toThrow(lost("ok", "NaN"));
    expect(items.all().toArray()).toEqual([]);
    insert({ weight: 1, nested: { ok: null } });
    expect(items.get("A1")).toEqual({ sku: "A1", meta: { weight: 1, nested: { ok: null } } });
  });

  test("rejects a row with an unknown (extra) field", () => {
    const users = table(open(), "users", userSchema);
    expect(() => users.insert({ ...validUser, nickname: "Ada" } as Row)).toThrow(
      refused('unknown column "nickname" (not declared in the schema of this handle)'),
    );
  });
});

describe("relational typed-table CRUD (get / delete / all)", () => {
  test("get returns the row stored under its primary key", () => {
    const users = table(open(), "users", userSchema);
    users.insert(validUser);
    expect(users.get("u1")).toEqual(validUser);
  });

  test("get returns undefined for an absent primary key", () => {
    const users = table(open(), "users", userSchema);
    expect(users.get("nope")).toBeUndefined();
  });

  test("get preserves JSON type fidelity (number stays number, object stays object)", () => {
    const users = table(open(), "users", userSchema);
    users.insert(validUser);
    const row = users.get("u1");
    expect(typeof row?.age).toBe("number");
    expect(row?.profile).toEqual({ city: "London" });
  });

  test("delete of an existing row reports one change and removes it", () => {
    const users = table(open(), "users", userSchema);
    users.insert(validUser);
    expect(users.delete("u1")).toEqual({ changed: 1 });
    expect(users.get("u1")).toBeUndefined();
  });

  test("delete of an absent row reports zero changes", () => {
    const users = table(open(), "users", userSchema);
    expect(users.delete("nope")).toEqual({ changed: 0 });
  });

  test("all returns every row in ascending primary-key (byte) order", () => {
    const users = table(open(), "users", userSchema);
    // Inserted out of order; "u1" < "u10" < "u2" in byte order.
    users.insert({ ...validUser, id: "u2" });
    users.insert({ ...validUser, id: "u1" });
    users.insert({ ...validUser, id: "u10" });
    expect(
      users
        .all()
        .toArray()
        .map((r) => r.id),
    ).toEqual(["u1", "u10", "u2"]);
  });

  test("all over an empty table is an empty result", () => {
    const users = table(open(), "users", userSchema);
    expect(users.all().toArray()).toEqual([]);
  });

  test("all returns whole rows including the primary-key column", () => {
    const users = table(open(), "users", userSchema);
    users.insert(validUser);
    expect(users.all().toArray()).toEqual([validUser]);
  });

  test("all is lazy and re-iterable (a second pass observes a later insert)", () => {
    const users = table(open(), "users", userSchema);
    users.insert({ ...validUser, id: "u1" });
    const rows = users.all();
    expect(rows.toArray().map((r) => r.id)).toEqual(["u1"]);
    users.insert({ ...validUser, id: "u2" });
    expect(rows.toArray().map((r) => r.id)).toEqual(["u1", "u2"]);
  });

  // MANDATORY: table isolation. "users" must not see
  // "users2" rows, and vice versa — the <table>: byte prefix is a sound boundary
  // even when one table name is a prefix of the other.
  test("tables are isolated: users does not see users2 rows (and vice versa)", () => {
    const db = open();
    const users = table(db, "users", userSchema);
    const users2 = table(db, "users2", userSchema);
    users.insert({ ...validUser, id: "a" });
    users2.insert({ ...validUser, id: "b" });

    expect(
      users
        .all()
        .toArray()
        .map((r) => r.id),
    ).toEqual(["a"]);
    expect(
      users2
        .all()
        .toArray()
        .map((r) => r.id),
    ).toEqual(["b"]);
    expect(users.get("b")).toBeUndefined();
    expect(users2.get("a")).toBeUndefined();
    // Deleting from one table leaves the other untouched.
    expect(users.delete("b")).toEqual({ changed: 0 });
    expect(users2.get("b")).toEqual({ ...validUser, id: "b" });
  });
});

describe("relational where / select (chainable, lazy)", () => {
  // A small fixture table with a few rows that differ in the queryable columns.
  function seeded(): ReturnType<typeof table> {
    const users = table(open(), "users", userSchema);
    users.insert({
      id: "u1",
      age: 30,
      active: true,
      profile: { city: "London" },
    });
    users.insert({
      id: "u2",
      age: 30,
      active: false,
      profile: { city: "Paris" },
    });
    users.insert({
      id: "u3",
      age: 41,
      active: true,
      profile: { city: "London" },
    });
    return users;
  }

  test("where filters by a single top-level field equality", () => {
    const users = seeded();
    expect(
      users
        .where({ age: 30 })
        .toArray()
        .map((r) => r.id),
    ).toEqual(["u1", "u2"]);
  });

  test("where ANDs multiple fields", () => {
    const users = seeded();
    expect(
      users
        .where({ age: 30, active: true })
        .toArray()
        .map((r) => r.id),
    ).toEqual(["u1"]);
  });

  test("where matching nothing yields an empty result", () => {
    const users = seeded();
    expect(users.where({ age: 99 }).toArray()).toEqual([]);
  });

  test('where is type-sensitive (1 is not "1")', () => {
    const users = seeded();
    expect(users.where({ age: "30" } as unknown as Row).toArray()).toEqual([]);
  });

  test("where matches a nested-object field by deep equality (key order irrelevant)", () => {
    const users = seeded();
    expect(
      users
        .where({ profile: { city: "London" } })
        .toArray()
        .map((r) => r.id),
    ).toEqual(["u1", "u3"]);
  });

  test("an empty where predicate matches every row (like all)", () => {
    const users = seeded();
    expect(
      users
        .where({})
        .toArray()
        .map((r) => r.id),
    ).toEqual(
      users
        .all()
        .toArray()
        .map((r) => r.id),
    );
  });

  test("where chains: each where narrows the previous result (implicit AND)", () => {
    const users = seeded();
    expect(
      users
        .where({ active: true })
        .where({ age: 41 })
        .toArray()
        .map((r) => r.id),
    ).toEqual(["u3"]);
  });

  test("select projects each row to only the named columns", () => {
    const users = seeded();
    expect(users.select("id", "age").toArray()).toEqual([
      { id: "u1", age: 30 },
      { id: "u2", age: 30 },
      { id: "u3", age: 41 },
    ]);
  });

  test("select with a single column projects to that column only", () => {
    const users = seeded();
    expect(users.where({ id: "u1" }).select("age").toArray()).toEqual([{ age: 30 }]);
  });

  test("select omits a requested column that the row does not have", () => {
    const users = seeded();
    expect(users.where({ id: "u1" }).select("id", "nope").toArray()).toEqual([{ id: "u1" }]);
  });

  test("where and select compose in either order", () => {
    const users = seeded();
    // filter then project
    expect(users.where({ active: true }).select("id").toArray()).toEqual([{ id: "u1" }, { id: "u3" }]);
    // project then filter (filtering on a still-present projected column)
    expect(users.select("id", "age").where({ age: 41 }).toArray()).toEqual([{ id: "u3", age: 41 }]);
  });

  test("all() is itself chainable (returns a Query supporting where/select)", () => {
    const users = seeded();
    expect(users.all().where({ active: false }).select("id").toArray()).toEqual([{ id: "u2" }]);
  });

  test("where/select are lazy and re-iterable (a second pass observes a later insert)", () => {
    const users = table(open(), "users", userSchema);
    users.insert({ id: "u1", age: 30, active: true, profile: {} });
    const q = users.where({ age: 30 }).select("id");
    expect(q.toArray()).toEqual([{ id: "u1" }]);
    users.insert({ id: "u2", age: 30, active: true, profile: {} });
    expect(q.toArray()).toEqual([{ id: "u1" }, { id: "u2" }]);
  });

  test("where supports direct iteration (it is a Result), not just toArray", () => {
    const users = seeded();
    const ids: string[] = [];
    for (const row of users.where({ active: true })) ids.push(row.id as string);
    expect(ids).toEqual(["u1", "u3"]);
  });
});

test("select keeps a column that is called __proto__", () => {
  const columns = JSON.parse('{"id":"string","__proto__":"object"}') as TableSchema["columns"];
  const t = table(open(), "t", { primaryKey: "id", columns });
  t.insert(JSON.parse('{"id":"1","__proto__":{"a":1}}') as Row);
  expect(JSON.stringify(t.select("__proto__", "id").toArray())).toBe('[{"__proto__":{"a":1},"id":"1"}]');
});

describe("relational join (inner equi, nested-loop)", () => {
  const ordersSchema: TableSchema = {
    primaryKey: "id",
    columns: { id: "string", userId: "string", total: "number" },
  };

  // Two tables to join on users.id = orders.userId. Returned together so each
  // test can drive the join from a freshly seeded, shared database.
  function seededPair(): {
    users: ReturnType<typeof table>;
    orders: ReturnType<typeof table>;
  } {
    const db = open();
    const users = table(db, "users", userSchema);
    const orders = table(db, "orders", ordersSchema);
    users.insert({ id: "u1", age: 30, active: true, profile: {} });
    users.insert({ id: "u2", age: 41, active: true, profile: {} });
    orders.insert({ id: "o1", userId: "u1", total: 50 });
    orders.insert({ id: "o2", userId: "u2", total: 75 });
    return { users, orders };
  }

  test("joins matching pairs and qualifies columns as table.column", () => {
    const { users, orders } = seededPair();
    expect(users.join(orders, "id", "userId").toArray()).toEqual([
      {
        "users.id": "u1",
        "users.age": 30,
        "users.active": true,
        "users.profile": {},
        "orders.id": "o1",
        "orders.userId": "u1",
        "orders.total": 50,
      },
      {
        "users.id": "u2",
        "users.age": 41,
        "users.active": true,
        "users.profile": {},
        "orders.id": "o2",
        "orders.userId": "u2",
        "orders.total": 75,
      },
    ]);
  });

  test("drops rows with no match on either side (inner join)", () => {
    const db = open();
    const users = table(db, "users", userSchema);
    const orders = table(db, "orders", ordersSchema);
    users.insert({ id: "u1", age: 30, active: true, profile: {} }); // has an order
    users.insert({ id: "u2", age: 41, active: true, profile: {} }); // no order -> dropped
    orders.insert({ id: "o1", userId: "u1", total: 50 });
    orders.insert({ id: "o9", userId: "u3", total: 5 }); // no such user -> dropped
    expect(
      users
        .join(orders, "id", "userId")
        .toArray()
        .map((r) => [r["users.id"], r["orders.id"]]),
    ).toEqual([["u1", "o1"]]);
  });

  test("fans out to multiple rows when a key matches several rows", () => {
    const db = open();
    const users = table(db, "users", userSchema);
    const orders = table(db, "orders", ordersSchema);
    users.insert({ id: "u1", age: 30, active: true, profile: {} });
    orders.insert({ id: "o1", userId: "u1", total: 50 });
    orders.insert({ id: "o2", userId: "u1", total: 75 });
    const rows = users.join(orders, "id", "userId").toArray();
    expect(rows.map((r) => r["orders.id"])).toEqual(["o1", "o2"]);
    expect(rows.every((r) => r["users.id"] === "u1")).toBe(true);
  });

  test("where before join filters the left side first", () => {
    const { users, orders } = seededPair();
    expect(
      users
        .where({ id: "u1" })
        .join(orders, "id", "userId")
        .toArray()
        .map((r) => r["orders.id"]),
    ).toEqual(["o1"]);
  });

  test("select understands qualified table.column names on a joined result", () => {
    const { users, orders } = seededPair();
    expect(users.join(orders, "id", "userId").select("users.id", "orders.total").toArray()).toEqual([
      { "users.id": "u1", "orders.total": 50 },
      { "users.id": "u2", "orders.total": 75 },
    ]);
  });

  test('is type-sensitive on the join key (number 1 does not match string "1")', () => {
    const db = open();
    const users = table(db, "users", userSchema);
    const orders = table(db, "orders", ordersSchema);
    users.insert({ id: "1", age: 30, active: true, profile: {} });
    // age is a number; joining users.age = orders.userId pairs number 30 against
    // string userIds, so the type-sensitive matcher finds nothing.
    orders.insert({ id: "o1", userId: "30", total: 50 });
    expect(users.join(orders, "age", "userId").toArray()).toEqual([]);
  });

  test("a join key absent from a row never matches (no cartesian on missing keys)", () => {
    const { users, orders } = seededPair();
    // "ghost" is not a column on the left rows, so every comparison sees
    // undefined on the left and must drop, rather than producing a cross product.
    expect(users.join(orders, "ghost", "userId").toArray()).toEqual([]);
  });

  test("is lazy and re-iterable (a second pass observes a later insert)", () => {
    const db = open();
    const users = table(db, "users", userSchema);
    const orders = table(db, "orders", ordersSchema);
    users.insert({ id: "u1", age: 30, active: true, profile: {} });
    orders.insert({ id: "o1", userId: "u1", total: 50 });
    const joined = users.join(orders, "id", "userId");
    expect(joined.toArray().map((r) => r["orders.id"])).toEqual(["o1"]);
    orders.insert({ id: "o2", userId: "u1", total: 75 });
    expect(joined.toArray().map((r) => r["orders.id"])).toEqual(["o1", "o2"]);
  });
});

describe("relational where / select / join with operators and paths", () => {
  const peopleSchema: TableSchema = {
    primaryKey: "id",
    columns: { id: "string", age: "number", address: "object" },
  };
  const ordersSchema: TableSchema = {
    primaryKey: "id",
    columns: { id: "string", buyer: "object" },
  };

  function seeded(): { users: ReturnType<typeof table>; orders: ReturnType<typeof table> } {
    const db = open();
    const users = table(db, "users", peopleSchema);
    const orders = table(db, "orders", ordersSchema);
    users.insert({ id: "u1", age: 17, address: { city: "Ankara" } });
    users.insert({ id: "u2", age: 30, address: { city: "Izmir" } });
    users.insert({ id: "u3", age: 70, address: {} });
    orders.insert({ id: "o1", buyer: { id: "u1" } });
    orders.insert({ id: "o2", buyer: { id: "u2" } });
    orders.insert({ id: "o3", buyer: {} });
    return { users, orders };
  }
  const ids = (rows: Iterable<Row>): unknown[] => [...rows].map((row) => row["id"]);

  test("where takes the operators, on the table and on a query", () => {
    const { users } = seeded();
    expect(ids(users.where({ age: { $gte: 18, $lt: 65 } }))).toEqual(["u2"]);
    expect(ids(users.where({ age: { $gt: 17 } }).where({ age: { $ne: 70 } }))).toEqual(["u2"]);
    expect(ids(users.where({ id: { $in: ["u1", "u3"] } }))).toEqual(["u1", "u3"]);
  });

  test("where takes a path into an object column", () => {
    const { users } = seeded();
    expect(ids(users.where({ "address.city": "Ankara" }))).toEqual(["u1"]);
    expect(ids(users.where({ "address.city": { $ne: "Ankara" } }))).toEqual(["u2", "u3"]);
  });

  test("where refuses at the call, on an empty table too", () => {
    const empty = table(open(), "empty", peopleSchema);
    expect(() => empty.where({ age: { $gtt: 1 } } as unknown as Row)).toThrow(
      'unknown operator $gtt in predicate field "age"; a value with such a key goes into $eq',
    );
    expect(() => empty.all().where({ age: undefined } as unknown as Row)).toThrow(
      'predicate field "age" holds a value that JSON cannot',
    );
  });

  test("where keeps a copy of the predicate", () => {
    const { users } = seeded();
    const predicate = { age: { $gte: 18 } };
    const adults = users.where(predicate);
    predicate.age.$gte = 0;
    expect(ids(adults)).toEqual(["u2", "u3"]);
  });

  test("select takes a path, names the column by it and leaves out what is not there", () => {
    const { users } = seeded();
    expect(users.select("id", "address.city").toArray()).toEqual([
      { id: "u1", "address.city": "Ankara" },
      { id: "u2", "address.city": "Izmir" },
      { id: "u3" },
    ]);
  });

  test("select does not take what every object inherits for a column", () => {
    const { users } = seeded();
    expect(Object.keys(users.where({ id: "u1" }).select("id", "toString").toArray()[0] as Row)).toEqual(["id"]);
  });

  test("join takes a path on either side, and a row without the value joins to nothing", () => {
    const { users, orders } = seeded();
    const pairs = (query: Iterable<Row>): unknown[] => [...query].map((row) => [row["users.id"], row["orders.id"]]);
    expect(pairs(users.join(orders, "id", "buyer.id"))).toEqual([
      ["u1", "o1"],
      ["u2", "o2"],
    ]);
    expect(pairs(orders.join(users, "buyer.id", "id"))).toEqual([
      ["u1", "o1"],
      ["u2", "o2"],
    ]);
    // Missing on both sides: that is no value they share.
    expect(pairs(users.join(orders, "address.none", "buyer.none"))).toEqual([]);
  });

  test("a path goes through the qualified column of a joined row", () => {
    const { users, orders } = seeded();
    const joined = users.join(orders, "id", "buyer.id");
    expect(
      joined.where({ "users.address.city": "Ankara" }).select("orders.id", "users.address.city").toArray(),
    ).toEqual([{ "orders.id": "o1", "users.address.city": "Ankara" }]);
  });

  test("a stored value that looks like an operator is a value in a join", () => {
    const db = open();
    const schema: TableSchema = { primaryKey: "id", columns: { id: "string", key: "object" } };
    const left = table(db, "left", schema);
    const right = table(db, "right", schema);
    left.insert({ id: "l1", key: { $gt: 5 } });
    left.insert({ id: "l2", key: { n: 6 } });
    right.insert({ id: "r1", key: { $gt: 5 } });
    right.insert({ id: "r2", key: { n: 7 } });
    right.insert({ id: "r3", key: { $gtt: 5 } });
    expect(left.join(right, "key", "key").select("left.id", "right.id").toArray()).toEqual([
      { "left.id": "l1", "right.id": "r1" },
    ]);
  });
});

describe("relational object columns: what JSON makes of the value decides", () => {
  const schema: TableSchema = { primaryKey: "id", columns: { id: "string", m: "object" } };
  const NO_OBJECT = "something that JSON does not write as an object";

  test.each<[what: string, value: unknown, got: string]>([
    ["a Date", new Date(0), NO_OBJECT],
    ["a URL", new URL("https://libredb.org/"), NO_OBJECT],
    ["an object that JSON leaves out", { toJSON: () => undefined }, NO_OBJECT],
    ["an array", [1], "array"],
    ["null", null, "null"],
    ["a text", "{}", "string"],
    ["undefined", undefined, "undefined"],
  ])("refuses %s", (_, value, got) => {
    const db = open();
    const t = table(db, "t", schema);
    expect(() => t.insert({ id: "1", m: value } as Row)).toThrow(refused(`column "m" expected object, got ${got}`));
    expect(kv(db).get("t:1")).toBeUndefined();
  });

  test("takes a plain object, an instance of a class, a Map and what toJSON() makes an object", () => {
    class Point {
      x = 1;
    }
    const t = table(open(), "t", schema);
    const stored = [{ a: [1] }, new Point(), new Map([["a", 1]]), { toJSON: () => ({ b: 2 }) }].map((m) => {
      t.insert({ id: "1", m });
      return t.get("1")?.["m"];
    });
    expect(stored).toEqual([{ a: [1] }, { x: 1 }, {}, { b: 2 }]);
  });
});

describe("relational nullable columns", () => {
  const schema: TableSchema = {
    primaryKey: "id",
    columns: { id: "string", nick: "string?", n: "number", m: "object?", toString: "boolean?" as const },
  };

  test("a value, null, or nothing at all, stored as it was handed in", () => {
    const db = open();
    const t = table(db, "t", schema);
    t.insert({ id: "1", n: 1 });
    t.insert({ id: "2", n: 1, nick: null, m: null });
    t.insert({ id: "3", n: 1, nick: "a", m: { k: 1 }, toString: true });
    expect(["t:1", "t:2", "t:3"].map((key) => kv(db).get(key))).toEqual([
      '{"id":"1","n":1}',
      '{"id":"2","n":1,"nick":null,"m":null}',
      '{"id":"3","n":1,"nick":"a","m":{"k":1},"toString":true}',
    ]);
    expect(kv(db).get("\x00libredb:catalog:t")).toBe(JSON.stringify({ kind: "relational", schema }));
  });

  test.each<[row: object, message: string]>([
    [{ id: "1", n: 1, nick: undefined }, 'column "nick" expected string?, got undefined'],
    [{ id: "1", n: null }, 'column "n" expected number, got null'],
    [{ id: "1", n: 1, nick: 5 }, 'column "nick" expected string?, got number'],
    [
      { id: "1", n: 1, m: new Date(0) },
      'column "m" expected object?, got something that JSON does not write as an object',
    ],
    [{ id: "1" }, 'missing required column "n"'],
  ])("refuses %p", (row, message) => {
    const t = table(open(), "t", schema);
    expect(() => t.insert(row as Row)).toThrow(refused(message));
    expect(t.all().toArray()).toEqual([]);
  });

  test("the primary key cannot be one", () => {
    expect(() => table(open(), "t", { primaryKey: "id", columns: { id: "string?" } })).toThrow(
      refused('primaryKey "id" must be a string column, but is string?'),
    );
    expect(() => table(open(), "t", { primaryKey: "toString", columns: { id: "string" } })).toThrow(
      refused('primaryKey "toString" is not a declared column'),
    );
  });

  test("one that a row does not have is null for every reader", () => {
    const db = open();
    const t = table(db, "t", schema);
    t.insert({ id: "1", n: 1 });
    t.insert({ id: "2", n: 2, nick: "a" });
    t.insert({ id: "3", n: 3, nick: null });
    const nobody = { nick: null, m: null, toString: null };
    const [one, two, three] = [
      { id: "1", n: 1, ...nobody },
      { id: "2", n: 2, ...nobody, nick: "a" },
      { id: "3", n: 3, ...nobody },
    ];
    expect(t.get("1")).toEqual(one);
    expect(t.all().toArray()).toEqual([one, two, three]);
    expect(t.where({ nick: null }).toArray()).toEqual([one, three]);
    expect(t.where({ nick: { $ne: null } }).toArray()).toEqual([two]);
    expect(t.where({ toString: null }).toArray()).toEqual([one, two, three]);
    expect(t.select("nick").toArray()).toEqual([{ nick: null }, { nick: "a" }, { nick: null }]);
    const joined = t.join(t, "id", "id").where({ "t.nick": null }).select("t.id", "t.nick").toArray();
    expect(joined).toEqual([
      { "t.id": "1", "t.nick": null },
      { "t.id": "3", "t.nick": null },
    ]);
  });

  test("one can be called __proto__", () => {
    // Assigned to, it is the prototype of an object and no field of it.
    const columns = JSON.parse('{"id":"string","__proto__":"string?"}') as TableSchema["columns"];
    const t = table(open(), "t", { primaryKey: "id", columns });
    t.insert({ id: "1" });
    t.insert(JSON.parse('{"__proto__":"a","id":"2"}') as Row);
    const [one, two] = ['{"id":"1","__proto__":null}', '{"__proto__":"a","id":"2"}'];
    expect(JSON.stringify(t.get("1"))).toBe(one);
    expect(JSON.stringify(t.where(JSON.parse('{"__proto__":null}') as Row).toArray())).toBe(`[${one}]`);
    expect(JSON.stringify(t.orderBy("__proto__", "desc").toArray())).toBe(`[${two},${one}]`);
  });

  test.each(["null", "0", '"text"', "[1]"])("a stored %s is no row, and no column of it is null", (raw) => {
    const db = open();
    const t = table(db, "t", schema);
    t.insert({ id: "1", n: 1 });
    kv(db).set("t:2", raw); // only kv and the CLI can put that there
    const one = { id: "1", n: 1, nick: null, m: null, toString: null };
    expect(t.all().toArray()).toEqual([one, JSON.parse(raw) as Row]);
    expect(t.get("2")).toEqual(JSON.parse(raw) as Row);
    expect(Object.keys(Object(t.get("2")) as object)).not.toContain("nick"); // toEqual does not see it on a list
    expect(t.where({ nick: null }).toArray()).toEqual([one]);
    expect(t.createIndex("nick")).toEqual({ changed: 1 });
    expect(t.where({ nick: null }).toArray()).toEqual([one]);
    expect(t.select("nick").toArray()).toEqual([{ nick: null }, {}]);
    expect(t.delete("2")).toEqual({ changed: 1 });
  });

  test("the row that was checked is the one that is stored", () => {
    const db = open();
    const t = table(db, "t", schema);
    let reads = 0;
    class Entity {
      id = "1";
      n = 1;
      toJSON(): object {
        return { id: "1", n: "one" };
      }
    }
    t.insert(new Entity() as unknown as Row);
    t.insert({
      id: "2",
      get n() {
        return reads++ === 0 ? 1 : "one";
      },
    });
    expect(["t:1", "t:2"].map((key) => kv(db).get(key))).toEqual(['{"id":"1","n":1}', '{"id":"2","n":1}']);
  });

  test("a null key joins to nothing, on either side", () => {
    const db = open();
    const left = table(db, "l", { primaryKey: "id", columns: { id: "string", k: "string?" } });
    const right = table(db, "r", { primaryKey: "id", columns: { id: "string", k: "string?" } });
    left.insert({ id: "1" });
    left.insert({ id: "2", k: null });
    left.insert({ id: "3", k: "a" });
    right.insert({ id: "4" });
    right.insert({ id: "5", k: null });
    expect(left.join(right, "k", "k").toArray()).toEqual([]);
    right.insert({ id: "6", k: "a" });
    const pair = { "l.id": "3", "l.k": "a", "r.id": "6", "r.k": "a" };
    expect(left.join(right, "k", "k").toArray()).toEqual([pair]);
  });
});

describe("relational orderBy", () => {
  const schema: TableSchema = {
    primaryKey: "id",
    columns: { id: "string", v: "string?", n: "number?", b: "boolean?", m: "object?" },
  };
  const filled = (...rows: Row[]): { db: Database; t: Table } => {
    const db = open();
    const t = table(db, "t", schema);
    for (const row of rows) t.insert(row);
    return { db, t };
  };
  const ids = (query: Iterable<Row>): string => [...query].map((row) => row["id"]).join(" ");
  const five = (): Table =>
    filled(
      { id: "1", v: "b" },
      { id: "2", v: null },
      { id: "3", v: "\u{10000}" },
      { id: "4", v: "\ue000" },
      { id: "5", v: "b" },
    ).t;

  test("null first, text by code point, and equal rows in the order they had", () => {
    const t = five();
    expect(ids(t.orderBy("v"))).toBe("2 1 5 4 3");
    expect(ids(t.orderBy("v", "asc"))).toBe("2 1 5 4 3");
    expect(ids(t.orderBy("v", "desc"))).toBe("3 4 1 5 2");
    expect(ids(t.orderBy("id", "desc").orderBy("v"))).toBe("2 5 1 4 3");
  });

  test("numbers as numbers, false before true, and a path into an object column", () => {
    const { t } = filled(
      { id: "1", n: 10, b: true, m: { city: "Izmir" } },
      { id: "2", n: 9, b: false, m: { city: "Ankara" } },
      { id: "3", n: -1 },
    );
    expect(ids(t.orderBy("n"))).toBe("3 2 1");
    expect(ids(t.orderBy("b", "desc"))).toBe("1 2 3");
    expect(ids(t.where({ "m.city": { $gte: "" } }).orderBy("m.city"))).toBe("2 1");
  });

  test("two infinities that somebody stored raw are equal", () => {
    const { db, t } = filled({ id: "3", n: 5 });
    kv(db).set("t:1", '{"id":"1","n":1e999}');
    kv(db).set("t:2", '{"id":"2","n":1e999}');
    expect(ids(t.orderBy("n"))).toBe("3 1 2");
    expect(ids(t.orderBy("n", "desc"))).toBe("1 2 3");
  });

  test("works on what comes before it in the chain, joined rows too", () => {
    const t = five();
    expect(ids(t.where({ v: "b" }).orderBy("id", "desc"))).toBe("5 1");
    expect(() => t.select("v").orderBy("id").toArray()).toThrow('cannot order by "id"');
    const joined = t.join(t, "id", "id").orderBy("t.v", "desc").select("t.id").toArray();
    expect(joined.map((row) => row["t.id"]).join(" ")).toBe("3 4 1 5 2");
  });

  test("is lazy and sees what was inserted later", () => {
    const { t } = filled({ id: "1", n: 2 });
    const sorted = t.orderBy("n");
    t.insert({ id: "2", n: 1 });
    expect(ids(sorted)).toBe("2 1");
  });

  test.each<[direction: unknown, said: string]>([
    ["up", '"up"'],
    [null, "null"],
    ["toString", '"toString"'],
  ])("a direction of %p is refused at the call", (direction, said) => {
    const { t } = filled();
    expect(() => t.orderBy("n", direction as "asc")).toThrow(refused(`orderBy() takes "asc" or "desc", not ${said}`));
  });

  test("what has no order is refused when it is iterated, and an empty table has nothing to refuse", () => {
    const none = (column: string): object =>
      refused(`cannot order by "${column}": a row has no string, number, boolean or null there`);
    const { t } = filled({ id: "1", n: 1, m: { a: [1], k: 1 } });
    for (const column of ["nope", "m", "m.a", "toString"]) {
      expect(() => t.orderBy(column).toArray()).toThrow(none(column));
    }
    expect(filled().t.orderBy("nope").toArray()).toEqual([]);
  });

  test("two types are refused wherever they stand, and named in the order of the rows", () => {
    for (const between of [[], [{ id: "2", m: { k: null } }]]) {
      const { t } = filled({ id: "1", m: { k: "a" } }, ...between, { id: "3", m: { k: 1 } });
      for (const direction of ["asc", "desc"] as const) {
        expect(() => t.orderBy("m.k", direction).toArray()).toThrow(
          refused('cannot order by "m.k": it holds a string and a number'),
        );
      }
    }
  });

  /** The error of a refusal with this text. */
  function refused(text: string): object {
    return expect.objectContaining({ code: "INVALID_ARGUMENT", message: `libredb: ${text}` });
  }
});

describe("relational insert durability", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("a validated insert is durable across a reopen (goes through the kernel WAL)", () => {
    dir = mkdtempSync(join(tmpdir(), "libredb-relational-"));
    const path = join(dir, "db");

    const db = open({ path });
    table(db, "users", userSchema).insert(validUser);
    db.close();

    const reopened = open({ path });
    expect(collectionHandle(reopened, "users").get("u1")).toEqual(validUser as unknown as Doc);
    reopened.close();
  });
});
