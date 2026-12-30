/**
 * lens/document.ts — the document lens, LibreDB's differentiator lens.
 *
 * Where kv (lens/kv.ts) is the *string* face over the byte kernel, document is
 * the *JSON* face: a document is a JSON-serializable object stored as UTF-8 JSON
 * bytes (the value) under a `<collection>:<id>` kernel key. The lens adds JSON
 * ergonomics and nothing else — no storage, transactions, or recovery live here;
 * those stay in core.ts (DESIGN.md section 6.1).
 *
 * The collection handle from {@link doc} adds by-id CRUD on top of that codec;
 * collection scans (`all`) and field matching (`find`) build on it in the
 * phases that follow.
 */
import { result, type Result, type WriteResult } from "./types.ts";
import { matcher, type Predicate } from "../query/match.ts";
import { prefixRange } from "../query/range.ts";
import {
  assertUserName,
  assertWellFormedText,
  type CatalogEntry,
  entryAt,
  type IndexDefinition,
  textFrom,
  writeEntry,
} from "./catalog.ts";
import {
  assertAgrees,
  assertUnique,
  changing,
  check,
  clear,
  idsUnder,
  indexText,
  inherit,
  maintain,
  staleIndex,
} from "./index-store.ts";
import { newId as sortableId } from "./new-id.ts";
import type { Store } from "../adapter/store.ts";
import { LibreDbError, type Transaction } from "../core.ts";

/**
 * Any value JSON can represent: the closure of the primitives under arrays and
 * objects. This is the honest type of "what survives a JSON round-trip" —
 * `undefined`, functions, and symbols are deliberately absent because JSON drops
 * them.
 */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * A document: a JSON object. Stored as one value in the kernel, keyed by its id
 * within a collection. The top level is always an object (the unit a collection
 * holds), while field values range over all of {@link JsonValue}.
 */
export type Doc = { [key: string]: JsonValue };

/**
 * One document from a collection scan: its `id` paired with the decoded `doc`.
 * This is the document-lens Row type — collection reads return
 * `Result<DocEntry>` (lens/types.ts), the same envelope the kv lens uses.
 */
export interface DocEntry {
  /** The document's id within its collection (the part of the kernel key
   * after the `<collection>:` prefix). */
  readonly id: string;
  /** The decoded document stored under {@link id}. */
  readonly doc: Doc;
}

/** What {@link DocCollection.add} reports: the write, and the id it chose. */
export interface AddResult extends WriteResult {
  /** The id under which the document is stored. */
  readonly id: string;
}

/** What {@link doc} can be told besides the collection's name. */
export interface DocOptions {
  /** Where `add()` gets its ids. By default they are 26 characters long, sort in the
   * order in which they were made, and do not repeat. */
  readonly newId?: () => string;
}

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/** Serialize a document to UTF-8 JSON bytes — the form the kernel stores. */
export function encodeDoc(doc: Doc): Uint8Array {
  // undefined for undefined, a function and a symbol, whatever the types say
  const json = JSON.stringify(doc) as string | undefined;
  if (json?.[0] !== "{") throw new LibreDbError("INVALID_ARGUMENT", "a document must be a JSON object");
  // JSON writes null for NaN and the infinities, and nobody would notice.
  if (json.includes("null")) JSON.stringify(doc, refuseWhatIsNoNumber);
  return utf8.encode(json);
}

/** A replacer that changes nothing. JSON.stringify calls it with each field, at any
 * depth and after `toJSON()`, and with the index as the field in a list. */
function refuseWhatIsNoNumber(field: string, value: unknown): unknown {
  if (typeof value !== "number" || Number.isFinite(value)) return value;
  throw new LibreDbError("INVALID_ARGUMENT", `field ${JSON.stringify(field)} is ${value}, which JSON cannot hold`);
}

/**
 * Parse UTF-8 JSON bytes back into a document. The inverse of {@link encodeDoc}:
 * bytes produced by it round-trip with full fidelity (numbers stay numbers,
 * nested objects and unicode survive), which the document lens relies on for
 * type-sensitive field matching.
 *
 * Unlike a key ({@link textFrom}), a document may begin with a byte order mark, which
 * is no part of its JSON: the text of a file, written through kv, can have one.
 */
export function decodeDoc(bytes: Uint8Array): Doc {
  return JSON.parse(fromUtf8.decode(bytes)) as Doc;
}

/**
 * The kernel key for one document: `<collection>:<id>`, UTF-8 encoded (DESIGN.md
 * section 6.1). Prefixing every id with the collection name is what scopes a
 * collection to a contiguous byte range, so a later `<collection>:` prefix scan
 * (D3) selects exactly that collection. For a point operation it just makes the
 * key deterministic: the same `(collection, id)` always maps to the same bytes.
 */
function keyOf(collection: string, id: string): Uint8Array {
  return utf8.encode(`${collection}:${id}`);
}

/**
 * A handle on one collection: by-id CRUD over the kernel.
 *
 * Each operation auto-commits in its own kernel transaction, so the collection
 * behaves like a durable map of documents — a write is atomic and, on a
 * file-backed database, fsync'd before it returns. Multi-document atomicity is a
 * conscious omission (DESIGN.md section 6.1): a caller that needs it drops to the
 * kernel's `transact`, with this lens inside it (see {@link Store.within}). The handle
 * is a view: it depends only on the {@link Store} seam and never touches the store's
 * lifecycle.
 */
export interface DocCollection {
  /** Store `document` under `id`, overwriting any existing document at that id.
   * Always reports one changed entry. Refuses what JSON does not write as an object. */
  put(id: string, document: Doc): WriteResult;
  /** Store `document` under a new id, and report the id. Unlike `put` it never
   * overwrites: if the id is taken it throws with code NOT_UNIQUE. */
  add(document: Doc): AddResult;
  /** The document stored at `id`, decoded, or `undefined` if none is set. */
  get(id: string): Doc | undefined;
  /** Remove the document at `id`. Reports one changed entry if it existed, zero
   * if it did not. */
  delete(id: string): WriteResult;
  /** Every document in the collection, as {@link DocEntry} rows in ascending id
   * order (the kernel's byte order over the `<collection>:<id>` keys). The
   * {@link Result} is lazy and re-iterable: each pass re-runs the scan against
   * the current state. A scan sees only this collection's documents — the
   * `<collection>:` prefix is a byte boundary, so a sibling whose name shares a
   * prefix (`users` vs `users2`) is never included. */
  all(): Result<DocEntry>;
  /** Every document that `predicate` accepts: for each field or path it names, a
   * value to be deeply equal to, or operators ({@link Predicate}). Multiple fields
   * are an implicit AND, and an empty predicate matches everything (so `find({})`
   * equals `all()`). Returns the same lazy, re-iterable {@link Result} as `all`,
   * scoped to this collection. A predicate that cannot be asked throws here, not at
   * the first row, and changing it afterwards does not change the result.
   *
   * Cost: a predicate that asks one field for one string, number, boolean or null uses
   * the index on that field, if there is one. Every other one is a full scan: each
   * document is decoded and tested on each pass. The first use of an index after an
   * open compares it with all documents, and throws STALE_INDEX if they disagree. */
  find(predicate: Predicate): Result<DocEntry>;
  /** Index `field` (a top-level name, or a path like `address.city`), and from then on
   * keep the index in step with every write through `doc()` and `table()`. With
   * `unique`, no two documents may have the same value in the field: a `put` that
   * would make it so is refused with code NOT_UNIQUE. A missing value and null are no
   * duplicates.
   *
   * When it returns, the index is there and agrees with the documents, so it is also
   * the way out of STALE_INDEX. Reports how many index entries it removed and wrote, 0
   * when they were right. It reads every document, in one transaction. */
  createIndex(field: string, options?: { readonly unique?: boolean }): WriteResult;
  /** Remove the index on `field`. Reports how many entries it had. */
  dropIndex(field: string): WriteResult;
}

/**
 * Build a {@link DocCollection} handle scoped to `collection` over a
 * {@link Store} (the kernel's `Database` satisfies it, as does any object that
 * can run a transaction). Refuses a name the catalog records as a RELATIONAL
 * table: its rows are schema-validated, and a doc() handle would write around
 * that validation and break the catalog's faithful-view contract — use
 * {@link import("./relational.ts").table} for it instead.
 */
export function doc(store: Store, collection: string, { newId = sortableId }: DocOptions = {}): DocCollection {
  // A collection name may not intrude on the reserved catalog namespace and
  // must be isolatable in the key layout — reject it before any key is derived.
  assertUserName(collection);
  // Asked inside each operation's own transaction rather than here: a check at
  // construction would need a transaction of its own, and handles are built inside
  // transact() bodies too. Asked every time, because a later table() can take a name
  // that nobody had used yet.
  const rows = collectionHandle(store, collection, (entry) => {
    if (entry?.kind === "relational") {
      throw new LibreDbError(
        "INVALID_ARGUMENT",
        `${JSON.stringify(collection)} is a relational table; use table() instead of doc()`,
      );
    }
  });
  return {
    ...rows,
    // Without the third argument of rows.put(), which JavaScript could hand on.
    put: (id, document) => rows.put(id, document),
    add(document) {
      const id = newId();
      return { ...rows.put(id, document, true), id };
    },
  };
}

/** What {@link collectionHandle} builds: a collection without generated ids, whose `put`
 * can be told to refuse an id that is taken. */
export interface Rows extends Omit<DocCollection, "add" | "put"> {
  /** As {@link DocCollection.put}, and with `fresh` only where no document has the id. */
  put(id: string, document: Doc, fresh?: boolean): WriteResult;
}

/**
 * The collection builder behind {@link doc} and the relational lens: a table IS this
 * handle plus schema validation. `guard` sees what the catalog says of the collection
 * at the start of every operation, and throws if the handle is not the one for it.
 * `complete` makes what is stored into what a reader gets.
 */
export function collectionHandle(
  store: Store,
  collection: string,
  guard?: (entry: CatalogEntry | undefined) => void,
  complete: (document: Doc) => Doc = (document) => document,
): Rows {
  // The byte range covering every `<collection>:` key. prefixRange computes the
  // [start, end) bound on raw bytes so it agrees with the kernel's order, which
  // is what makes the colon a sound collection boundary (a sibling like "users2"
  // sorts outside ["users:", "users;") and is never seen). The prefix string
  // length is also where every key's id begins, so stripping it recovers the id.
  const prefix = `${collection}:`;
  const { start, end } = prefixRange(utf8.encode(prefix));
  inherit(store, collection);

  const run = <T>(body: (tx: Transaction, indexes: readonly IndexDefinition[], entry?: CatalogEntry) => T): T =>
    store.transact((tx) => {
      const entry = entryAt(tx, collection);
      guard?.(entry);
      return body(tx, entry?.indexes ?? [], entry);
    });

  const decode = (bytes: Uint8Array): Doc => complete(decodeDoc(bytes));

  /** The collection's documents in id (byte) order. */
  function* rows(tx: Transaction): Iterable<DocEntry> {
    for (const { key, value } of tx.getRange(start, end)) {
      yield { id: textFrom(key).slice(prefix.length), doc: decode(value) };
    }
  }

  const read = (tx: Transaction, id: string): Doc | undefined => {
    const bytes = tx.get(keyOf(collection, id));
    return bytes === undefined ? undefined : decode(bytes);
  };

  // Rows are materialized inside the transaction because the kernel's getRange is
  // only valid in the tx body.
  const scan = (tx: Transaction, accepts: (document: Doc) => boolean): DocEntry[] => {
    const found: DocEntry[] = [];
    for (const row of rows(tx)) if (accepts(row.doc)) found.push(row);
    return found;
  };

  return {
    put(id, document, fresh) {
      // An id with a lone surrogate cannot round-trip through the UTF-8 key
      // encoding — two distinct malformed ids would silently share one key.
      assertWellFormedText(id, "document id");
      const bytes = encodeDoc(document); // in front of every write, so a document that is refused leaves nothing behind
      run((tx, indexes, entry) => {
        const key = keyOf(collection, id);
        if (fresh && tx.get(key) !== undefined) {
          throw new LibreDbError(
            "NOT_UNIQUE",
            `the new id ${JSON.stringify(id)} is taken in ${JSON.stringify(collection)}`,
          );
        }
        // Read once for all indexes, and not at all without one. A stored document that
        // cannot be read stops the write here.
        const [before, after] = indexes.length > 0 ? [read(tx, id), decode(bytes)] : [];
        for (const index of indexes) {
          // A plain index can be wrong here and is only not made worse. A unique one
          // would let a duplicate through.
          if (index.unique) assertAgrees(store, tx, collection, index, rows(tx));
          assertUnique(tx, collection, index, id, after);
        }
        // Nothing is refused from here on.
        changing(collection, () => {
          for (const { field } of indexes) maintain(tx, collection, field, id, before, after);
          // Register this collection in the catalog on its first write (DESIGN.md
          // section 6.3), inside the write's own transaction, so the registration and
          // the document are durable together.
          if (entry === undefined) writeEntry(tx, collection, { kind: "document" });
          tx.set(key, bytes);
        });
      });
      return { changed: 1 };
    },
    get(id) {
      // Validated like put(): a lone-surrogate id encodes to the replacement
      // character's bytes, which would silently ALIAS a document legitimately
      // stored under "\ufffd" — reading (and below, deleting) someone else's
      // document instead of failing loudly.
      assertWellFormedText(id, "document id");
      return run((tx) => read(tx, id));
    },
    delete(id) {
      // Read-before-delete in one transaction: the kernel's delete is a silent
      // no-op on a missing key, so this is how the lens tells 1 from 0 changes.
      assertWellFormedText(id, "document id"); // same aliasing hazard as get()
      return run((tx, indexes) => {
        const key = keyOf(collection, id);
        if (tx.get(key) === undefined) return { changed: 0 };
        const before = indexes.length > 0 ? read(tx, id) : undefined;
        return changing(collection, () => {
          for (const { field } of indexes) maintain(tx, collection, field, id, before, undefined);
          tx.delete(key);
          return { changed: 1 };
        });
      });
    },
    all() {
      return result(() => run((tx) => scan(tx, () => true)));
    },
    find(predicate) {
      // Checked and copied here, outside the lazy scan, so a mistake fails at the
      // call site and not at the first row.
      const { accepts, equality: [asked, value] = [] } = matcher(predicate);
      // The one rule for indexes: one field is asked for one value that an index can hold.
      const text = indexText(value);
      return result(() =>
        run((tx, indexes) => {
          const index = indexes.find(({ field }) => field === asked);
          if (index === undefined || text === undefined) return scan(tx, accepts);
          assertAgrees(store, tx, collection, index, rows(tx));
          return Array.from(idsUnder(tx, collection, index.field, text), (id) => {
            const found = read(tx, id);
            // Cheap to ask, and the one sign of a raw write since the comparison.
            if (found === undefined || !accepts(found)) throw staleIndex(collection, index);
            return { id, doc: found };
          });
        }),
      );
    },
    createIndex(field, { unique = false } = {}) {
      assertUserName(field, "index field"); // the same place in a key as a collection's name
      if (typeof unique !== "boolean") throw new LibreDbError("INVALID_ARGUMENT", "unique is no boolean");
      return run((tx, indexes, entry) => {
        const definition = { field, unique };
        const existing = indexes.find((index) => index.field === field);
        if (existing !== undefined) {
          // Not compared as they are: up to 0.4.0 the catalog took a 1 for true from JavaScript.
          if (Boolean(existing.unique) !== unique) {
            const name = JSON.stringify(field);
            throw new LibreDbError(
              "INVALID_ARGUMENT",
              `the index on ${name} is there with { unique: ${!unique} }: pass that, or call dropIndex(${name}) first`,
            );
          }
          if (check(store, tx, collection, definition, rows(tx))) return { changed: 0 };
        }
        // Emptied first: an entry left from an earlier state would lead to a document
        // that no longer has the value.
        let changed = clear(tx, collection, field);
        for (const { id, doc } of rows(tx)) {
          assertUnique(tx, collection, definition, id, doc);
          changed += maintain(tx, collection, field, id, undefined, doc);
        }
        const others = indexes.filter((index) => index.field !== field);
        writeEntry(tx, collection, { kind: "document", ...entry, indexes: [...others, definition] });
        return { changed };
      });
    },
    dropIndex(field) {
      return run((tx, indexes, entry) => {
        const rest = indexes.filter((index) => index.field !== field);
        if (entry === undefined || rest.length === indexes.length) return { changed: 0 };
        // The definition first: should this end half way, entries without one mislead nobody.
        writeEntry(tx, collection, { ...entry, indexes: rest });
        return { changed: clear(tx, collection, field) };
      });
    },
  };
}
