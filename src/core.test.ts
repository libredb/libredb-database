import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { version } from "./core.ts";
import { catalog, doc, kv, open, table, version as exportedVersion } from "./index.ts";

test("core exposes a version string", () => {
  expect(typeof version).toBe("string");
  expect(version.length).toBeGreaterThan(0);
});

test("the package version matches package.json", async () => {
  const pkg = (await import("../package.json")) as { version: string };
  expect(version).toBe(pkg.version);
});

test("the public entry re-exports the kernel version", () => {
  expect(exportedVersion).toBe(version);
});

test("the JSR manifest version matches package.json", async () => {
  // jsr.json carries its own version field; sync-version.ts keeps it in step with
  // package.json during a release. This backstops that, the way the core check
  // above backstops the core.ts constant.
  const [pkg, jsr] = (await Promise.all([import("../package.json"), import("../jsr.json")])) as [
    { version: string },
    { version: string },
  ];
  expect(jsr.version).toBe(pkg.version);
});

test("a version that a reader can copy from the documents is the package's", async () => {
  // An older one is not only old: 0.1.3 empties a file of today, the library when it opens
  // it and the CLI with its first write. sync-version.ts keeps these in step during a release.
  const pkg = (await import("../package.json")) as { version: string };
  for (const path of ["README.md", "docs/BROWSER.md", "docs/DOCKER.md"]) {
    const text = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const pinned = text.match(/libredb[@:]\d[\w.-]*/g)?.map((pin) => pin.slice("libredb@".length)) ?? [];
    expect({ path, pinned: [...new Set(pinned)] }).toEqual({ path, pinned: [pkg.version] });
  }
});

test("the public entry exposes a usable kv lens over an opened database", () => {
  const db = open();
  const store = kv(db);
  store.set("k", "v");
  expect(store.get("k")).toBe("v");
  db.close();
});

test("the public entry exposes a usable document lens over an opened database", () => {
  const db = open();
  const users = doc(db, "users");

  // open -> doc -> put/get
  users.put("1", { name: "Ada", active: true });
  users.put("2", { name: "Grace", active: false });
  expect(users.get("1")).toEqual({ name: "Ada", active: true });
  expect(users.get("missing")).toBeUndefined();

  // find by top-level field equality
  expect(users.find({ active: true }).toArray()).toEqual([{ id: "1", doc: { name: "Ada", active: true } }]);

  db.close();
});

test("the public entry exposes a usable relational lens over an opened database", () => {
  const db = open();

  // open -> table -> insert (schema-validated)
  const users = table(db, "users", {
    primaryKey: "id",
    columns: { id: "string", name: "string", active: "boolean" },
  });
  users.insert({ id: "1", name: "Ada", active: true });
  users.insert({ id: "2", name: "Grace", active: false });

  // where + select chain
  expect(users.where({ active: true }).select("name").toArray()).toEqual([{ name: "Ada" }]);

  // join produces qualified table.column rows
  const orders = table(db, "orders", {
    primaryKey: "id",
    columns: { id: "string", userId: "string", total: "number" },
  });
  orders.insert({ id: "o1", userId: "1", total: 42 });

  expect(users.join(orders, "id", "userId").select("users.name", "orders.total").toArray()).toEqual([
    { "users.name": "Ada", "orders.total": 42 },
  ]);

  db.close();
});

test("the public entry exposes the catalog of an opened database", () => {
  const db = open();

  // open -> table + doc -> catalog reflects each namespace's kind (and the
  // table's schema), which is the faithful view a cold-opening tool needs.
  const schema = { primaryKey: "id", columns: { id: "string" } } as const;
  table(db, "users", schema);
  doc(db, "logs").put("l1", { message: "hi" });

  const registry = catalog(db);
  expect(registry.get("users")).toEqual({ kind: "relational", schema });
  expect(registry.get("logs")).toEqual({ kind: "document" });

  db.close();
});
