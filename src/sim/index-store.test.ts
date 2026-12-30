/**
 * index-store.test.ts: an indexed answer is the answer of a scan, over random histories.
 *
 * An index that disagrees with its documents gives wrong answers without a word, so
 * this is the test the indexes stand on. A seed drives writes, deletes, createIndex and
 * dropIndex through several handles, crashes and compactions, and writers that know
 * nothing of indexes. After every step each value is asked for in each field, and the
 * answer has to be the one of an independent model. Where a foreign writer was at work,
 * STALE_INDEX is the only other answer allowed, and createIndex() has to end it.
 *
 * Seed-driven like dst.test.ts: LIBREDB_DST_SEEDS soaks it, LIBREDB_DST_BASE moves it,
 * and a failure names its seed and step.
 */
import { expect, test } from "bun:test";

import { type Database, LibreDbError, open, type Transaction } from "../core.ts";
import type { Store } from "../adapter/store.ts";
import { catalog, type IndexDefinition } from "../lens/catalog.ts";
import { type Doc, doc, type DocCollection, type JsonValue } from "../lens/document.ts";
import { kv } from "../lens/kv.ts";
import { type ColumnType, type Row, table, type TableSchema } from "../lens/relational.ts";
import { mulberry32 } from "./prng.ts";
import { SimFS } from "./simfs.ts";

const SEED_BASE = Number(process.env.LIBREDB_DST_BASE ?? 0) || 0;
const SEED_COUNT = Number(process.env.LIBREDB_DST_SEEDS ?? 50) || 50;
const TIMEOUT = Math.max(20_000, SEED_COUNT * 400);
const STEPS = 60;

const utf8 = new TextEncoder();

/** Ids that sort differently by UTF-16 unit and by byte, and ones full of delimiters. */
const IDS = ["", "1", "7", "a:7", ":", "1:", "\ue000", "\u{10000}", "é"];
/** The indexed fields: a name, a path, and a name that looks like a path. */
const FIELDS = ["v", "n.v", "x.y"];
/** What a caller hands in. Some of it is not what a reader gets back. */
const VALUES: unknown[] = [
  ...[0, -0, 1, -1.5, 1e21, "1", "", "a", "a:7", "a:b", '"a"', "é", "\ud800", "\ufffd", "\u{10000}", true, false, null],
  ...[undefined, {}, { a: 1 }, [], [1], new Date(0), "1970-01-01T00:00:00.000Z"],
];
/** Half of all values are one of these, so that documents meet in a value often. */
const FREQUENT: unknown[] = [1, "a"];
/** What only a foreign writer can store: JSON, but no document. */
const NO_DOCUMENTS = ["null", "0", "false", '""', '"a"', "[1]"];
/** What is asked for: every value that a predicate can hold. */
const QUESTIONS = VALUES.filter((value) => value !== undefined && !(value instanceof Date)) as JsonValue[];

/** What a reader gets for a field, found without the code under test. `document` is null
 * where a foreign writer stored that. */
function modelValue(document: Doc | null, field: string): JsonValue | undefined {
  if (field !== "n.v") return document?.[field];
  return (document?.["n"] as Doc | undefined)?.["v"];
}

/** Equality of JSON values, by a text in which 0 and -0 are one and an infinity, which a
 * raw `1e999` reads as, is itself. */
const textOf = (value: JsonValue | undefined): string =>
  value === undefined ? "missing" : value === Infinity ? "infinity" : JSON.stringify(value);

const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

interface Tally {
  indexed: number;
  stale: number;
  refused: number;
  late: number;
  /** Writes that the disk failed, or that came after one. */
  failed: number;
}

/** What one reader sees: the documents, and the fields whose index a foreign writer may
 * have left behind them. */
interface View {
  store: Store;
  model: ReadonlyMap<string, Doc>;
  suspect: ReadonlySet<string>;
}

function runSeed(seed: number, tally: Tally): void {
  const rng = mulberry32(seed ^ 0x51ed270b);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(rng() * from.length)] as T;
  const fs = new SimFS(seed);
  const model = new Map<string, Doc>();
  /** The fields whose index a foreign writer may have left behind the documents. */
  const suspect = new Set<string>();
  let db!: Database;
  let handles: DocCollection[] = [];
  const reopen = (): void => {
    db = open({ path: "wal", fs });
    const wrapped: Store = { transact: (run) => db.transact(run as (tx: Transaction) => never) };
    handles = [doc(db, "c"), doc(db, "c"), doc(wrapped, "c")];
    through = wrapped;
  };

  const randomValue = (): unknown => pick(rng() < 0.5 ? FREQUENT : VALUES);
  const randomDoc = (): { [key: string]: unknown } => {
    const document: { [key: string]: unknown } = {};
    if (rng() < 0.8) document["v"] = randomValue();
    if (rng() < 0.6) document["n"] = { v: randomValue() };
    if (rng() < 0.6) document["x.y"] = randomValue();
    if (rng() < 0.3) document["x"] = { y: pick(VALUES) }; // behind the literal name, which wins
    return document;
  };
  /** Where the catalog is read: the database, or the transaction that is running. */
  let through!: Store;
  /** A handle of a transaction that is over, and what it goes on seeing. */
  let late: (View & { handle: DocCollection }) | undefined;
  const definitions = (store = through): { field: string; unique: boolean }[] => [
    ...(catalog(store).get("c")?.indexes ?? []),
  ];
  /** The id that keeps `id` from having `document`, by the rules of a unique index. */
  const inTheWay = (id: string, document: Doc): boolean =>
    definitions().some(({ field, unique }) => {
      const value = modelValue(document, field) ?? null;
      if (!unique || value === null) return false;
      if (typeof value === "object") return true;
      return [...model].some(([other, held]) => other !== id && textOf(modelValue(held, field)) === textOf(value));
    });
  const codeOf = (body: () => unknown): string | undefined => {
    try {
      body();
      return undefined;
    } catch (error) {
      if (error instanceof LibreDbError && error.code !== "FAILED") return error.code;
      throw error;
    }
  };

  const put = (handle: DocCollection, at: string): void => {
    const id = pick(IDS);
    const handed = randomDoc();
    const stored = JSON.parse(JSON.stringify(handed)) as Doc;
    // The model says for `x.y` what a reader finds: the literal name, then the path.
    if (stored["x.y"] === undefined && (stored["x"] as Doc | undefined)?.["y"] !== undefined) {
      delete stored["x"];
      delete handed["x"];
    }
    const code = codeOf(() => handle.put(id, handed as Doc));
    const uniqueSuspect = definitions().some(({ field, unique }) => unique && suspect.has(field));
    if (code === undefined) {
      expect(inTheWay(id, stored), at).toBe(false);
      model.set(id, stored);
    } else {
      tally.refused++;
      // Refused for what the document would do, or because the index cannot tell.
      if (code === "STALE_INDEX") expect(uniqueSuspect, at).toBe(true);
      else
        expect([inTheWay(id, stored), code], at).toEqual([
          true,
          expect.stringMatching(/^(NOT_UNIQUE|INVALID_ARGUMENT)$/),
        ]);
    }
  };
  const remove = (handle: DocCollection, at: string): void => {
    const id = pick(IDS);
    const code = codeOf(() => expect(handle.delete(id), at).toEqual({ changed: model.has(id) ? 1 : 0 }));
    if (code === undefined) model.delete(id);
    else expect(suspect.size, at).toBeGreaterThan(0);
  };
  const index = (handle: DocCollection, at: string): void => {
    const field = pick(FIELDS);
    const unique = rng() < 0.4;
    const code = codeOf(() => handle.createIndex(field, { unique }));
    if (code === undefined) suspect.delete(field);
    else expect(["NOT_UNIQUE", "INVALID_ARGUMENT"], at).toContain(code);
  };
  const drop = (handle: DocCollection): void => {
    const field = pick(FIELDS);
    handle.dropIndex(field);
    suspect.delete(field);
  };
  /** What STALE_INDEX says to do. Where the documents break the promise of a unique index
   * there is only one other way. */
  const buildAgain = (broken: string): void => {
    const { unique } = definitions().find(({ field }) => field === broken) as { unique: boolean };
    if (codeOf(() => pick(handles).createIndex(broken, { unique })) !== undefined) pick(handles).dropIndex(broken);
    suspect.delete(broken);
  };
  /** Ask for every value in every field, and compare with the model. */
  const ask = (any: () => DocCollection, at: string, seen: View = { store: through, model, suspect }): void => {
    const indexed = new Set(definitions(seen.store).map(({ field }) => field));
    const sorted = [...seen.model].sort(([a], [b]) => byBytes(a, b));
    for (const field of FIELDS) {
      const handle = any();
      for (const value of QUESTIONS) {
        const expected = sorted.filter(([, held]) => textOf(modelValue(held, field)) === textOf(value));
        let answer: string[];
        try {
          answer = handle
            .find({ [field]: rng() < 0.5 ? value : { $eq: value } }) // one question, written in two ways
            .toArray()
            .map(({ id }) => id);
        } catch (error) {
          const { code } = error as LibreDbError;
          expect(code, `${at}: ${String(error)}`).toBe("STALE_INDEX");
          expect(seen.suspect.has(field), `${at}: ${field} is stale without a foreign writer`).toBe(true);
          tally.stale++;
          continue;
        }
        expect(answer, `${at}: ${field} = ${JSON.stringify(value)}`).toEqual(expected.map(([id]) => id));
        if (indexed.has(field) && answer.length > 0) tally.indexed++;
      }
    }
  };
  /** Note what the model says now, for a caller of the function that comes back to return to. */
  const remember = (): (() => void) => {
    const [documents, doubts] = [new Map(model), new Set(suspect)];
    return () => {
      model.clear();
      for (const [id, held] of documents) model.set(id, held);
      suspect.clear();
      for (const field of doubts) suspect.add(field);
    };
  };
  /** Several operations in one transaction of the caller, who catches what they throw and
   * goes on, and in the end sometimes gives the whole up. */
  const together = (at: string): void => {
    const takeBack = remember();
    const enough = new Error("the caller gives up");
    const outside = through;
    try {
      db.transact((tx) => {
        const inside: Store = { transact: (run) => run(tx), ...(rng() < 0.7 ? { within: db as Store } : {}) };
        through = inside;
        const handle = doc(inside, "c");
        for (let i = 0; i < 1 + Math.floor(rng() * 5); i++) {
          const dice = rng();
          if (dice < 0.6) put(handle, at);
          else if (dice < 0.75) remove(handle, at);
          else if (dice < 0.87) index(handle, at);
          else if (dice < 0.9) drop(handle);
          else ask(() => handle, at);
        }
        late = { handle, store: inside, model: new Map(model), suspect: new Set(suspect) };
        if (rng() < 0.4) throw enough;
      });
    } catch (error) {
      if (error !== enough) throw error;
      takeBack();
    } finally {
      through = outside;
    }
  };
  /** The disk fails a commit, and the program goes on with the open database: it reads, and tries other writes. All of
   * them are as if they had never been, for the indexes too. */
  const onFailingDisk = (at: string): void => {
    if (rng() < 0.5) fs.armAppendError();
    else fs.armFsyncError();
    let latched = false;
    for (let i = 0; i < 6; i++) {
      const takeBack = remember();
      const [broken] = suspect;
      const dice = rng();
      try {
        // The third one always writes something. The others may find nothing to do, and are then no failure.
        if (i === 2) kv(db).set(`c:${pick(IDS)}`, "{}");
        else if (broken !== undefined && rng() < 0.4) buildAgain(broken);
        else if (dice < 0.3) put(pick(handles), at);
        else if (dice < 0.45) remove(pick(handles), at);
        else if (dice < 0.7) index(pick(handles), at);
        else if (dice < 0.8) drop(pick(handles));
        else together(at);
        expect(i, at).not.toBe(2);
      } catch (error) {
        if (!(error instanceof LibreDbError) || error.code !== "FAILED") throw error;
        takeBack();
        latched = true;
        tally.failed++;
      }
      if (latched) ask(() => pick(handles), `${at}, try ${i} on a failing disk`);
    }
    if (rng() < 0.5) db.close();
    else fs.crash();
    reopen();
  };

  reopen();
  for (let step = 0; step < STEPS; step++) {
    const at = `seed ${seed}, step ${step}`;
    if (rng() < 0.05) onFailingDisk(at);
    const dice = rng();
    const [broken] = suspect;
    if (broken !== undefined && dice < 0.3) {
      buildAgain(broken);
    } else if (dice < 0.42) {
      put(pick(handles), at);
    } else if (dice < 0.5) {
      together(at);
    } else if (dice < 0.6) {
      remove(pick(handles), at);
    } else if (dice < 0.77) {
      index(pick(handles), at);
    } else if (dice < 0.82) {
      drop(pick(handles));
    } else if (dice < 0.86) {
      db.compact();
    } else {
      // Somebody writes past the lenses: with kv, or with transact() alone.
      const byKv = rng() < 0.6;
      if (dice < 0.95) {
        const raw = kv(db);
        for (let i = 0; i < 1 + Math.floor(rng() * 3); i++) {
          const id = pick(IDS);
          const literal = pick(["1e999", "1", '"a"', "null", "-0"]);
          const text = rng() < 0.2 ? pick(NO_DOCUMENTS) : `{"v":${literal}}`;
          const key = `c:${id}`;
          if (rng() < 0.3) {
            if (byKv) raw.delete(key);
            else db.transact((tx) => tx.delete(utf8.encode(key)));
            model.delete(id);
          } else {
            if (byKv) raw.set(key, text);
            else db.transact((tx) => tx.set(utf8.encode(key), utf8.encode(text)));
            model.set(id, JSON.parse(text) as Doc);
          }
        }
        for (const { field } of definitions()) suspect.add(field);
      }
      const goesOn = rng();
      if (goesOn < 0.3) {
        // In this process, and calls createIndex() afterwards, which can fail.
        for (const { field, unique } of definitions()) {
          if (codeOf(() => pick(handles).createIndex(field, { unique })) === undefined) suspect.delete(field);
        }
      } else if (goesOn < 0.8 || !byKv) {
        // In another process, which had the file in between: the CLI, an older version.
        if (rng() < 0.5) db.close();
        else fs.crash();
        reopen();
      } // else in this process and says nothing, which only kv may do
    }

    ask(() => pick(handles), at);
    if (late && rng() < 0.6) {
      const { handle } = late;
      ask(() => handle, `${at}, read after its transaction`, late);
      tally.late++;
    }
  }
}

test(
  `an indexed answer is the answer of a scan, whatever happened before (${SEED_COUNT} seeds)`,
  () => {
    const tally: Tally = { indexed: 0, stale: 0, refused: 0, late: 0, failed: 0 };
    for (let seed = SEED_BASE; seed < SEED_BASE + SEED_COUNT; seed++) runSeed(seed, tally);
    // The runs are only worth something if they met all of it.
    expect(tally.indexed).toBeGreaterThan(0);
    expect(tally.stale).toBeGreaterThan(0);
    expect(tally.refused).toBeGreaterThan(0);
    expect(tally.late).toBeGreaterThan(0);
    expect(tally.failed).toBeGreaterThan(0);
    if (process.env.LIBREDB_DST_TALLY) console.log(tally);
  },
  TIMEOUT,
);

/** A table that gains columns while it is used. The rows from before have no value in the
 * file for them, and an index on such a column has to know what a reader gets. One new
 * column has the name of a path, `m.k`, on which there may be an index already, and kv
 * writes rows without the column `a`, which may become nullable. */
function runTable(seed: number, tally: Tally): void {
  const rng = mulberry32(seed ^ 0x2f6e2b1);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(rng() * from.length)] as T;
  const fs = new SimFS(seed);
  let db = open({ path: "wal", fs });
  const model = new Map<string, Row>();
  const values: { readonly [type: string]: readonly Row[string][] } = {
    "string?": ["1", "a", null],
    "number?": [1, 0, null],
    "boolean?": [true, null],
    "object?": [{ k: "1" }, { k: 1 }, { k: null }, {}, null],
    string: ["1", "a"],
  };
  let columns: { [name: string]: ColumnType } = { id: "string", a: "string", m: "object?" };
  const schema = (): TableSchema => ({ primaryKey: "id", columns });
  let handle = table(db, "t", schema());
  const indexes = (): readonly IndexDefinition[] => catalog(db).get("t")?.indexes ?? [];
  /** What can be indexed and asked for: every column but the object, and the path into it. */
  const names = (): string[] => [...new Set([...Object.keys(columns), "m.k"])].filter((name) => name !== "m");
  /** Whether a stored value is a row at all, and not something else that kv put there. */
  const isRow = (row: unknown): row is Row => typeof row === "object" && row !== null && !Array.isArray(row);
  /** What a reader finds under a name, or undefined. */
  const held = (row: Row, name: string): unknown =>
    !isRow(row)
      ? undefined
      : Object.hasOwn(columns, name)
        ? (row[name] ?? (columns[name]?.endsWith("?") ? null : undefined))
        : (row["m"] as Row | null | undefined)?.["k"];
  /** The fields whose index may be behind the rows, because of kv or of an evolution. */
  const suspect = new Set<string>();

  for (let step = 0; step < STEPS; step++) {
    const at = `table, seed ${seed}, step ${step}`;
    const dice = rng();
    if (dice < 0.05) {
      const id = pick(IDS);
      const text = rng() < 0.3 ? pick(NO_DOCUMENTS) : JSON.stringify({ id });
      kv(db).set(`t:${id}`, text);
      model.set(id, JSON.parse(text) as Row);
      for (const { field } of indexes()) suspect.add(field);
    } else if (dice < 0.5) {
      const row: Row = { id: pick(IDS) };
      for (const [name, type] of Object.entries(columns)) {
        if (name !== "id" && (type === "string" || rng() < 0.7)) row[name] = pick(values[type] ?? []);
      }
      handle.insert(row);
      model.set(row["id"] as string, row);
    } else if (dice < 0.6) {
      const id = pick(IDS);
      expect(handle.delete(id), at).toEqual({ changed: model.delete(id) ? 1 : 0 });
    } else if (dice < 0.75) {
      const name = pick(names());
      handle.createIndex(name);
      suspect.delete(name);
    } else if (dice < 0.8) {
      const name = pick(names());
      handle.dropIndex(name);
      suspect.delete(name);
    } else if (dice < 0.9) {
      const [before, kept] = [handle, columns];
      const added: ColumnType = pick(["string?", "number?", "boolean?"]);
      const name = rng() < 0.3 ? "m.k" : `c${Object.keys(kept).length}`;
      columns = { ...kept, ...(rng() < 0.3 ? { a: "string?" } : { [name]: kept[name] ?? added }) };
      const changed = kept["a"] !== columns["a"] || Object.keys(kept).length < Object.keys(columns).length;
      const known = indexes();
      if (known.some(({ field }) => field === "a") && [...model.values()].some((row) => isRow(row) && !("a" in row)))
        suspect.add("a");
      const takesOver = !Object.hasOwn(kept, "m.k") && Object.hasOwn(columns, "m.k");
      if (rng() < 0.3) {
        // In a transaction of a caller who gives up. Nothing has happened then.
        const enough = new Error("the caller gives up");
        expect(() =>
          db.transact((tx) => {
            const inside = table({ transact: (run) => run(tx), within: db }, "t", schema(), { evolve: true });
            for (const one of names()) inside.createIndex(one);
            inside.insert({ id: "1", a: "a" });
            throw enough;
          }),
        ).toThrow(enough);
        columns = kept;
      } else {
        handle = table(db, "t", schema(), { evolve: true });
        // The index on the path is now asked for the column.
        if (takesOver && known.some(({ field }) => field === "m.k")) suspect.add("m.k");
        if (changed) expect(() => before.get("1"), at).toThrow("call table() again");
      }
      expect(indexes(), at).toEqual(known);
      expect(catalog(db).get("t")?.schema, at).toEqual(schema());
    } else {
      if (dice < 0.93) db.compact();
      else fs.crash();
      db = open({ path: "wal", fs });
      handle = table(db, "t", schema());
    }

    const sorted = [...model].sort(([a], [b]) => byBytes(a, b));
    for (const name of names()) {
      for (const value of ["1", "a", 1, 0, true, null]) {
        const what = `${at}: ${name} = ${JSON.stringify(value)}`;
        let found: Row[];
        try {
          found = handle.where({ [name]: value }).toArray();
        } catch (error) {
          expect([suspect.has(name), (error as LibreDbError).code], `${what}: ${String(error)}`).toEqual([
            true,
            "STALE_INDEX",
          ]);
          tally.stale++;
          continue;
        }
        const expected = sorted.filter(([, row]) => held(row, name) === value).map(([id]) => id);
        expect(
          found.map((row) => row["id"]),
          what,
        ).toEqual(expected);
        for (const row of found) {
          const without = model.get(row["id"] as string)?.["a"] === undefined && columns["a"] === "string";
          const has = Object.keys(columns).filter((column) => column !== "a" || !without);
          expect(Object.keys(row).sort(), what).toEqual(has.sort());
        }
        if (value === null && expected.length > 0 && indexes().some(({ field }) => field === name)) tally.indexed++;
      }
    }
  }
}

test(
  `an index on a column that is younger than the rows answers like a scan (${SEED_COUNT} seeds)`,
  () => {
    const tally: Tally = { indexed: 0, stale: 0, refused: 0, late: 0, failed: 0 };
    for (let seed = SEED_BASE; seed < SEED_BASE + SEED_COUNT; seed++) runTable(seed, tally);
    expect(tally.indexed).toBeGreaterThan(0);
    expect(tally.stale).toBeGreaterThan(0);
    if (process.env.LIBREDB_DST_TALLY) console.log(tally);
  },
  TIMEOUT,
);

test("a createIndex() cut short at any byte leaves no index or a whole one", () => {
  const bytesOf = (fs: SimFS): Uint8Array => {
    const file = fs.open("db");
    return file.read(0, file.size());
  };
  const fs = new SimFS(1);
  const db = open({ path: "db", fs });
  const rows = doc(db, "c");
  for (const [i, value] of [1, "1", null, "a:b", 1, undefined, [1]].entries()) {
    rows.put(String(i), (value === undefined ? {} : { v: value }) as Doc);
  }
  const before = bytesOf(fs).length;
  rows.createIndex("v");
  const whole = bytesOf(fs);
  let [without, withIndex] = [0, 0];
  for (let length = before; length <= whole.length; length++) {
    const cut = new SimFS(length);
    const file = cut.open("db");
    file.append(whole.slice(0, length));
    file.fsync();
    file.close();
    const again = open({ path: "db", fs: cut });
    const c = doc(again, "c");
    const entries = kv(again).prefix("\x00libredb:index:").toArray().length;
    const there = catalog(again).get("c")?.indexes !== undefined;
    expect(entries, `cut at ${length}`).toBe(there ? 5 : 0);
    if (there) withIndex++;
    else without++;
    const found = c.find({ v: 1 }).toArray();
    expect(found.map(({ id }) => id)).toEqual(["0", "4"]);
    expect(c.createIndex("v")).toEqual({ changed: there ? 0 : 5 });
  }
  expect([without, withIndex]).toEqual([whole.length - before, 1]);
});
