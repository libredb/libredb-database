/**
 * shared.ts - what the scenarios in the Worker and on the page have in common: how one says that it failed, and the
 * round trip through every lens, which runs in both places.
 */
import { catalog, doc, kv, table, type Database } from "@libredb/libredb/browser";

/** What a scenario ends with. The note is printed behind its line. */
export type Answer = { readonly note: string } | { readonly error: string };

/** What the driver gives a scenario that needs something from outside the browser. */
export interface Args {
  /** The cause that a refused commit has in this engine: a code of ours or the name of a browser's error. */
  readonly cause?: string;
  /** The sizes of files that use up most of the quota before the first commit. */
  readonly ballast?: readonly number[];
  /** After one refusal this engine lets the origin write nothing more, however small. */
  readonly fullForGood?: boolean;
  /** The last commit that the killed browser acknowledged. */
  readonly acknowledged?: number;
  /** Only look at what the last kill left. */
  readonly last?: boolean;
}

/** What a scenario asks of the driver, or tells it, while it runs. */
export type Order =
  | { readonly fill: number }
  | { readonly free: true }
  | { readonly acknowledged: number }
  | "compacting"
  | "compacted"
  | "cleared";

/** A scenario fails by throwing. */
export type Scenario = (file: string, args: Args) => string | void | Promise<string | void>;

export const run = async (scenario: Scenario, file: string, args: Args): Promise<Answer> => {
  try {
    return { note: (await scenario(file, args)) ?? "" };
  } catch (error) {
    return { error: describe(error) };
  }
};

/** The error with its causes. An engine's stack does not always begin with the message. */
const describe = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause === undefined ? "" : `\ncaused by ${describe(error.cause)}`;
  const stack = error.stack ?? "";
  return `${stack.includes(error.message) ? "" : `${nameOf(error)}: ${error.message}\n`}${stack}${cause}`;
};

/** The code of an error of ours, and the name of any other. */
export const nameOf = (error: unknown): string => {
  const { code, name } = error as { code?: unknown; name?: unknown };
  return typeof code === "string" ? code : String(name);
};

export function check(ok: boolean, what: string): asserts ok {
  if (!ok) throw new Error(what);
}

/** Compare two values that JSON can represent. */
export const same = (actual: unknown, expected: unknown, what: string): void => {
  const [is, should] = [JSON.stringify(actual), JSON.stringify(expected)];
  check(is === should, `${what}: ${is}, expected ${should}`);
};

/** The error that `body` throws. */
export const thrownBy = (body: () => unknown, what: string): Error => {
  try {
    body();
  } catch (error) {
    return error as Error;
  }
  throw new Error(`${what}: nothing was thrown`);
};

/** Write and read through every lens of an empty database. */
export const everyLens = (db: Database): void => {
  const store = kv(db);
  store.set("fruit:pear", "green");
  store.set("fruit:apple", "red");
  store.set("fruit:fig", "blue");
  store.set("vegetable:leek", "white");
  store.set("fruit:apple", "yellow");
  same(store.delete("fruit:fig"), { changed: 1 }, "kv delete");
  same(store.get("fruit:apple"), "yellow", "kv get");
  same(store.get("fruit:fig"), undefined, "kv get of a deleted key");
  const fruit = [
    { key: "fruit:apple", value: "yellow" },
    { key: "fruit:pear", value: "green" },
  ];
  same(store.prefix("fruit:").toArray(), fruit, "kv prefix");

  const notes = doc(db, "notes");
  notes.put("n1", { text: "gr\u00fc\u00dfe", tags: ["a", "b"], author: { name: "Ada" } });
  notes.put("n2", { text: "second", tags: [], author: { name: "Grace" } });
  same(notes.get("n1"), { text: "gr\u00fc\u00dfe", tags: ["a", "b"], author: { name: "Ada" } }, "doc get");
  const second = [{ id: "n2", doc: { text: "second", tags: [], author: { name: "Grace" } } }];
  same(notes.find({ "author.name": "Grace" }).toArray(), second, "doc find");
  same(notes.createIndex("author.name"), { changed: 2 }, "createIndex");
  same(notes.find({ "author.name": "Grace" }).toArray(), second, "doc find through the index");

  // The ids are made of the clock and the random bytes of this engine.
  const log = doc(db, "log");
  const added = ["one", "two", "three"].map((text) => ({ id: log.add({ text }).id, doc: { text } }));
  same(log.all().toArray(), added, "doc add keeps the order");

  const schema = { primaryKey: "id", columns: { id: "string", name: "string", age: "number" } } as const;
  const people = table(db, "people", schema);
  people.insert({ id: "p1", name: "Ada", age: 36 });
  people.insert({ id: "p2", name: "Grace", age: 85 });
  same(people.get("p1"), { id: "p1", name: "Ada", age: 36 }, "table get");
  const old = people.where({ age: { $gt: 40 } }).select("name");
  same(old.toArray(), [{ name: "Grace" }], "table where and select");
  people.createIndex("name", { unique: true });
  const taken = thrownBy(() => people.insert({ id: "p3", name: "Ada", age: 1 }), "a second row with a unique value");
  same(nameOf(taken), "NOT_UNIQUE", "a second row with a unique value");

  // A column that came later: the rows from before have null there, for a scan and for an index.
  const grown = { primaryKey: "id", columns: { ...schema.columns, nick: "string?" } } as const;
  const later = table(db, "people", grown, { evolve: true });
  later.insert({ id: "p4", name: "Edsger", age: 72, nick: "ewd" });
  const nameless = [{ name: "Grace" }, { name: "Ada" }];
  const byAge = () => later.where({ nick: null }).orderBy("age", "desc").select("name").toArray();
  same(byAge(), nameless, "rows without the later column, the oldest first");
  same(later.createIndex("nick"), { changed: 3 }, "createIndex on the later column");
  same(byAge(), nameless, "rows without the later column, through the index");

  const inPeople = [
    { field: "name", unique: true },
    { field: "nick", unique: false },
  ];
  const kinds = [
    ["log", { kind: "document" }],
    ["notes", { kind: "document", indexes: [{ field: "author.name", unique: false }] }],
    ["people", { kind: "relational", schema: grown, indexes: inPeople }],
  ];
  same([...catalog(db)], kinds, "catalog");
};
