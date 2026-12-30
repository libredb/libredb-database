/**
 * worker.ts - the scenarios that need OPFS. Each runs in a dedicated Worker of its own, on a file of its own, and has
 * to leave nothing open. Expected values are written down here or come from a model beside the database, never from the
 * database itself.
 *
 * The page gives the Worker a name with the scenario's title and its arguments. Without a name it answers with the
 * titles, so a scenario that is written here cannot be forgotten in a list elsewhere.
 */
import {
  CATALOG_PREFIX,
  doc,
  isReservedKey,
  kv,
  LibreDbError,
  open,
  opfsFileSystem,
  RESERVED_MARKER,
  table,
  type BrowserOpenOptions,
  type Database,
} from "@libredb/libredb/browser";

import { check, everyLens, nameOf, run, same, thrownBy, type Args, type Order, type Scenario } from "./shared.ts";

const root = await navigator.storage.getDirectory();

/** A new handle on `name`. The file stays in a variable until the handle is there: see docs/BROWSER.md, section 6. */
const handleOf = async (name: string): Promise<FileSystemSyncAccessHandle> => {
  const file = await root.getFileHandle(name, { create: true });
  const handle = await file.createSyncAccessHandle();
  check(file.name === name, "the file has another name");
  return handle;
};

/** Do something to the file itself, while no database has it open. */
const withFile = async <T>(name: string, body: (handle: FileSystemSyncAccessHandle) => T): Promise<T> => {
  const handle = await handleOf(name);
  try {
    return body(handle);
  } finally {
    handle.close();
  }
};

const bytesOf = (handle: FileSystemSyncAccessHandle): Uint8Array => {
  const bytes = new Uint8Array(handle.getSize());
  check(handle.read(bytes, { at: 0 }) === bytes.length, "the test could not read the whole file");
  return bytes;
};

/** A database on `handle`, and what onRecovery was called with. */
const openOn = (handle: FileSystemSyncAccessHandle): { db: Database; recovered: number[] } => {
  const recovered: number[] = [];
  const onRecovery = (info: { truncatedBytes: number }): void => void recovered.push(info.truncatedBytes);
  return { db: open({ path: "e2e.libredb", fs: opfsFileSystem(handle), onRecovery }), recovered };
};

const utf8 = new TextEncoder();

/** The bytes as text with one character for each, which sorts as the kernel sorts the bytes. */
const textOf = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
};
const bytesFrom = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0));

/** Everything in the database, in its order. No key here is as long as the end of the range. */
const contents = (db: Database): [string, string][] =>
  db.transact((tx) =>
    [...tx.getRange(new Uint8Array(), new Uint8Array(1000).fill(0xff))].map(({ key, value }) => [
      textOf(key),
      textOf(value),
    ]),
  );

/** Compare the whole database with the model, the order included. */
const sameAsModel = (db: Database, model: ReadonlyMap<string, string>, when: string): void => {
  const should = [...model].toSorted(([a], [b]) => (a < b ? -1 : 1));
  const is = contents(db);
  same(is.length, should.length, `${when}, the number of entries`);
  for (const [i, [key, value]] of should.entries()) {
    const found = is[i];
    check(
      found?.[0] === key,
      `${when}, entry ${i} has the key ${JSON.stringify(found?.[0])}, not ${JSON.stringify(key)}`,
    );
    check(found[1] === value, `${when}, ${JSON.stringify(key)} has a wrong value of ${found[1].length} bytes`);
  }
};

/** Numbers in [0, 1) that are the same for the same seed (mulberry32, as in src/sim/prng.ts, which is not in dist/). */
const randomFrom = (seed: number): (() => number) => {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Tell the driver something, or ask it to do something, and wait until it has. The page answers every order alike, so
 * after orders that were posted without waiting this can return on the answer to one of them. */
const ask = (order: Order): Promise<void> =>
  new Promise((resolve) => {
    self.onmessage = () => resolve();
    self.postMessage({ order });
  });

/** Commit values of these sizes under new keys until one is refused, and return the error. The model gets the others,
 * and the file has to be as long as before the refused one. */
const commitUntilRefused = (
  { db, handle }: { db: Database; handle: FileSystemSyncAccessHandle },
  model: Map<string, string>,
  sizes: readonly number[],
): Error => {
  for (const [i, size] of sizes.entries()) {
    const [key, value] = [`big${String(i).padStart(2, "0")}`, String(i % 10).repeat(size)];
    const before = handle.getSize();
    try {
      kv(db).set(key, value);
    } catch (error) {
      same(handle.getSize(), before, "the length of the file after the refused commit");
      return error as Error;
    }
    model.set(key, value);
  }
  throw new Error(`all ${sizes.length} commits went through`);
};

/** A refused commit says FAILED with the engine's cause, and so does every write after it until close(). Reads go on. */
const sameRefusal = (db: Database, error: Error, cause: string | undefined): void => {
  check(error instanceof LibreDbError, `the refused commit throws ${nameOf(error)}`);
  same([error.code, nameOf(error.cause)], ["FAILED", cause], "the refused commit and its cause");
  same(kv(db).get("kept"), "yes", "a read after the refused commit");
  const next = thrownBy(() => kv(db).set("kept", "no"), "a write after the refused commit");
  same(nameOf(next), "FAILED", "a write after the refused commit");
  check(next !== error && next.cause === error.cause, "a write after the refused commit has not the cause of that one");
  check(next.message.includes("a previous write failed"), `a write after the refused commit says ${next.message}`);
  same(kv(db).get("kept"), "yes", "a read after the refused write");
};

const scenarios: Record<string, Scenario> = {
  async "round trip through every lens"(file) {
    const { db } = openOn(await handleOf(file));
    everyLens(db);
    db.close();

    // An index is compared with the documents again after each open, and then it answers.
    const again = openOn(await handleOf(file));
    const found = doc(again.db, "notes").find({ "author.name": "Grace" }).toArray();
    same(
      found.map(({ id }) => id),
      ["n2"],
      "doc find through the index after a reopen",
    );
    again.db.close();
  },

  async "what was committed is there after a reopen"(file) {
    const { db } = openOn(await handleOf(file));
    const random = randomFrom(10);
    const below = (n: number): number => Math.floor(random() * n);
    const bytes = (length: number): string => textOf(Uint8Array.from({ length }, () => below(256)));
    const everyByte = textOf(Uint8Array.from({ length: 256 }, (_, i) => i));
    const keys = [everyByte, "\xff\xff", "\x00", ...Array.from({ length: 60 }, () => bytes(1 + below(12)))];
    const model = new Map<string, string>();
    const done = { set: 0, overwritten: 0, deleted: 0 };
    for (let commit = 0; commit < 400; commit++) {
      db.transact((tx) => {
        for (let n = below(4); n >= 0; n--) {
          const key = keys[below(keys.length)] as string;
          if (random() < 0.3) {
            if (model.delete(key)) done.deleted++;
            tx.delete(bytesFrom(key));
          } else {
            const value = bytes(below(300));
            done[model.has(key) ? "overwritten" : "set"]++;
            model.set(key, value);
            tx.set(bytesFrom(key), bytesFrom(value));
          }
        }
      });
    }
    for (const [key, value] of [
      [everyByte, everyByte],
      ["empty", ""],
    ] as const) {
      db.transact((tx) => tx.set(bytesFrom(key), bytesFrom(value)));
      model.set(key, value);
    }
    check(Math.min(...Object.values(done)) > 50, `too few of one kind: ${JSON.stringify(done)}`);
    sameAsModel(db, model, "before the reopen");
    db.close();

    const again = openOn(await handleOf(file));
    sameAsModel(again.db, model, "after the reopen");
    same(again.recovered, [], "onRecovery");
    again.db.close();
  },

  async "records longer than one read of recovery"(file) {
    const { db } = openOn(await handleOf(file));
    const sizes = [1_000_000, 5_000_000, 20_000_000];
    /** Bytes that say where they are, so that a piece in the wrong place shows. */
    const valueOf = (size: number): Uint8Array => {
      const words = new Uint32Array(size / 4);
      for (let i = 0; i < words.length; i++) words[i] = Math.imul(i + size, 0x9e3779b1);
      return new Uint8Array(words.buffer);
    };
    for (const size of sizes) {
      kv(db).set(`before ${size}`, "small");
      db.transact((tx) => tx.set(utf8.encode(`big ${size}`), valueOf(size)));
      kv(db).set(`after ${size}`, "small too");
    }
    db.close();

    const again = openOn(await handleOf(file));
    for (const size of sizes) {
      const found = again.db.transact((tx) => tx.get(utf8.encode(`big ${size}`)));
      const should = valueOf(size);
      check(found?.length === size, `the value of ${size} bytes has ${found?.length}`);
      check(
        found.every((byte, i) => byte === should[i]),
        `the value of ${size} bytes is another one`,
      );
      same(kv(again.db).get(`before ${size}`), "small", "the commit before a long one");
      same(kv(again.db).get(`after ${size}`), "small too", "the commit after a long one");
    }
    same(contents(again.db).length, 9, "the number of entries");
    same(again.recovered, [], "onRecovery");
    again.db.close();
  },

  async "a torn end is cut off, damage in the middle is refused"(file) {
    const handle = await handleOf(file);
    const { db } = openOn(handle);
    const model = new Map<string, string>();
    let middle = 0;
    for (let i = 0; i < 20; i++) {
      kv(db).set(`k${i}`, `value ${i}`);
      model.set(`k${i}`, `value ${i}`);
      if (i === 9) middle = handle.getSize();
    }
    const whole = handle.getSize();
    kv(db).set("last", "the commit that is torn");
    const torn = handle.getSize() - 3;
    db.close();
    await withFile(file, (raw) => raw.truncate(torn));

    const again = openOn(await handleOf(file));
    sameAsModel(again.db, model, "without its last 3 bytes");
    same(again.recovered, [torn - whole], "onRecovery");
    again.db.close();

    // The last byte of one record, which is data, and the first of the next, which belongs to its length.
    for (const at of [middle - 1, middle]) {
      const flip = (raw: FileSystemSyncAccessHandle): Uint8Array => {
        same(raw.getSize(), whole, "the length of the file");
        raw.write(Uint8Array.of(~(bytesOf(raw)[at] as number)), { at });
        raw.flush();
        return bytesOf(raw);
      };
      const damaged = await withFile(file, flip);
      const damagedHandle = await handleOf(file);
      same(nameOf(thrownBy(() => openOn(damagedHandle), "open() of a damaged file")), "CORRUPT_WAL", `byte ${at}`);
      check(textOf(await withFile(file, bytesOf)) === textOf(damaged), "the refused file was changed");
      await withFile(file, flip);
    }
  },

  async "reserved keys are kept apart as in Node"(file) {
    const { db } = openOn(await handleOf(file));
    const name = `${RESERVED_MARKER}mine`;
    const schema = { primaryKey: "id", columns: { id: "string" } } as const;
    same(nameOf(thrownBy(() => doc(db, name), "doc() with a reserved name")), "INVALID_ARGUMENT", "doc()");
    same(
      nameOf(thrownBy(() => table(db, name, schema), "table() with a reserved name")),
      "INVALID_ARGUMENT",
      "table()",
    );
    table(db, "people", schema);
    // The kv lens is the raw layer: it reads the catalog, and isReservedKey() tells a tool what to hide.
    const key = "\x00libredb:catalog:people";
    same(
      [CATALOG_PREFIX, isReservedKey(key), isReservedKey("people")],
      ["\x00libredb:catalog:", true, false],
      "the prefix",
    );
    same(JSON.parse(kv(db).get(key) ?? "null"), { kind: "relational", schema }, "the entry in the catalog");
    db.close();
  },

  async "compact() shrinks the file"(file) {
    const handle = await handleOf(file);
    const { db } = openOn(handle);
    const model = new Map<string, string>();
    for (let i = 0; i < 300; i++) {
      const [key, value] = [`k${i % 30}`, `${i} `.repeat(200)];
      kv(db).set(key, value);
      model.set(key, value);
    }
    kv(db).delete("k7");
    model.delete("k7");
    const before = handle.getSize();
    db.compact();
    const after = handle.getSize();
    check(after < before / 2, `the file went from ${before} to ${after} bytes`);
    sameAsModel(db, model, "after compact()");
    kv(db).set("later", "too");
    model.set("later", "too");
    db.close();

    const again = openOn(await handleOf(file));
    sameAsModel(again.db, model, "after compact() and a reopen");
    same(again.recovered, [], "onRecovery");
    again.db.close();
  },

  async "one handle at a time"(file) {
    const { db } = openOn(await handleOf(file));
    kv(db).set("a", "b");
    let second = "a second handle";
    try {
      (await handleOf(file)).close();
    } catch (error) {
      second = nameOf(error);
    }
    // WebKit has another name for it than the standard.
    check(/^(NoModificationAllowed|InvalidState)Error$/.test(second), `while the database is open: ${second}`);
    db.close();
    const again = openOn(await handleOf(file));
    same(kv(again.db).get("a"), "b", "after close()");
    again.db.close();
  },

  "a path without a file system is refused"() {
    const error = thrownBy(() => open({ path: "e2e.libredb" } as unknown as BrowserOpenOptions), "open() without fs");
    const should = ["INVALID_ARGUMENT", "libredb: open({ path }) requires a filesystem; none was provided"];
    same([nameOf(error), error.message], should, "open() without fs");
  },

  async "the browser offers a Worker what the guide says"() {
    const storage: Partial<StorageManager> = navigator.storage;
    const kinds = [typeof storage.persisted, typeof storage.estimate, typeof storage.persist];
    same(kinds, ["function", "function", "undefined"], "persisted, estimate and persist");
    same(typeof (await navigator.storage.persisted()), "boolean", "what persisted() resolves to");
    const { usage, quota } = await navigator.storage.estimate();
    same([typeof usage, typeof quota], ["number", "number"], "what estimate() resolves to");
  },
};

/** The scenarios that the driver starts by themselves, because they need more than a browser with an empty profile. */
const fromOutside: Record<string, Scenario> = {
  // docs/BROWSER.md, 7.4 and 7.5.
  async "a commit past the quota is taken back"(file, { cause, ballast = [], fullForGood }) {
    for (const [i, size] of ballast.entries()) await withFile(`ballast${i}`, (handle) => handle.truncate(size));
    const first = await handleOf(file);
    const { db } = openOn(first);
    kv(db).set("kept", "yes");
    const model = new Map([["kept", "yes"]]);
    const refused = commitUntilRefused({ db, handle: first }, model, Array<number>(40).fill(1_000_000));
    sameRefusal(db, refused, cause);
    const commits = model.size;
    check(commits > 5, `only ${commits} commits went through`);
    db.close();

    const handle = await handleOf(file);
    const again = openOn(handle);
    sameAsModel(again.db, model, "after the reopen");
    same(again.recovered, [], "onRecovery");
    const size = handle.getSize();
    const error = thrownBy(() => again.db.compact(), "compact() without room for a second copy");
    same(nameOf(error), cause, "compact() without room");
    same(handle.getSize(), size, "the length of the file after compact() without room");
    sameAsModel(again.db, model, "after compact() without room");
    if (fullForGood !== true) {
      kv(again.db).set("later", "too");
      model.set("later", "too");
    }
    again.db.close();
    const last = openOn(await handleOf(file));
    sameAsModel(last.db, model, "after a commit behind the refused compact()");
    last.db.close();
    return `commit ${commits + 1} was refused`;
  },

  // A full disk is not a used up quota: engines report it in another way.
  async "a commit that finds the disk full is taken back"(file, { cause }) {
    const first = await handleOf(file);
    const { db } = openOn(first);
    kv(db).set("kept", "yes");
    const model = new Map([["kept", "yes"]]);
    await ask({ fill: 8192 });
    // The first ones may still go through. What was acknowledged on a disk that is nearly full counts like the rest.
    const refused = commitUntilRefused({ db, handle: first }, model, [100, 2000, 20_000, 3_000_000]);
    sameRefusal(db, refused, cause);
    await ask({ free: true });
    db.close();

    const again = openOn(await handleOf(file));
    sameAsModel(again.db, model, "after the reopen");
    same(again.recovered, [], "onRecovery");
    kv(again.db).set("later", "l".repeat(20_000));
    model.set("later", "l".repeat(20_000));
    again.db.close();
    const last = openOn(await handleOf(file));
    sameAsModel(last.db, model, "after a commit with room again");
    same(last.recovered, [], "onRecovery after a commit with room again");
    last.db.close();
    return `${model.size - 2} commits went through on the full disk`;
  },

  // Commit i sets the counter and one of the keys to i, so the counter says what everything else has to be. The browser
  // is killed while this runs, and started again on the same profile.
  async "nothing acknowledged is lost when the browser is killed"(file, { acknowledged = 0, last }) {
    const KEYS = 3000;
    const textFor = (i: number): string => `${i}`.padEnd(400, "x");
    const handle = await handleOf(file);
    const found = handle.getSize();
    const { db } = openOn(handle);
    let i = Number(kv(db).get("counter") ?? 0);
    check(i >= acknowledged, `commit ${acknowledged} was acknowledged, and the file has only ${i}`);
    const model = new Map(i === 0 ? [] : [["counter", `${i}`]]);
    for (let j = Math.max(1, i - KEYS + 1); j <= i; j++) model.set(`k${j % KEYS}`, textFor(j));
    sameAsModel(db, model, `at commit ${i}`);
    if (handle.getSize() !== found) await ask("cleared");
    if (last) {
      db.close();
      return;
    }
    const commit = (writes: number): void => {
      db.transact((tx) => {
        for (let n = 0; n < writes; n++) {
          i++;
          tx.set(utf8.encode(`k${i % KEYS}`), utf8.encode(textFor(i)));
        }
        tx.set(utf8.encode("counter"), utf8.encode(`${i}`));
      });
      self.postMessage({ order: { acknowledged: i } });
    };
    for (;;) {
      // The pause is where a commit shows that says it is done and has not been written yet. One that is written and not
      // flushed does not show: the operating system has it, and only a power cut would lose it.
      for (let n = 0; n < 20; n++) {
        commit(1);
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      commit(300);
      self.postMessage({ order: "compacting" });
      db.compact();
      await ask("compacted");
    }
  },
};

/** By title. In a map, because an object would also find a "constructor". */
const byTitle = new Map(Object.entries({ ...scenarios, ...fromOutside }));

/** What the page's run() gave this Worker. */
const task = (self as unknown as { name: string }).name;
if (task === "") {
  self.postMessage({ titles: Object.keys(scenarios) });
} else {
  const [title, args] = JSON.parse(task) as [string, Args];
  const body: Scenario = async (file) => {
    const scenario = byTitle.get(title);
    if (typeof scenario !== "function") throw new Error(`there is no scenario "${title}"`);
    const note = await scenario(file, args);
    // This throws if the scenario left the file open.
    await withFile(file, () => {});
    await root.removeEntry(file);
    return note;
  };
  self.postMessage({ answer: await run(body, title.replaceAll(/\W/g, "-"), args) });
}
