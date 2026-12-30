/**
 * lens/index-store.ts: secondary indexes, for the document and the relational lens.
 *
 * An index is a second copy of the truth: for each document that has a value in one
 * field, an ordinary entry under the reserved prefix that leads from the value to
 * the id.
 *
 *   \x00libredb:index:<collection>:<field>:<length>:<value as JSON>:<id>   (no value)
 *
 * The length, in bytes, says where the value ends, so a value or an id may contain
 * anything. All entries of one value lie together in id order, which makes a lookup a
 * prefix scan that answers in the order of a full scan. The kernel knows nothing of it.
 *
 * What makes a copy dangerous is that it can disagree with the original, and then an
 * answer is wrong without a word. Two things keep it from that. The lenses change an
 * entry in the transaction that changes its document. And because whoever writes past
 * them (kv, transact(), the CLI, a version before indexes) leaves the entries as they
 * were, an index is compared with the documents once for each open database, before its
 * first answer. If they disagree it is an error, and createIndex() is the way out.
 */
import type { Store } from "../adapter/store.ts";
import { LibreDbError, type Transaction } from "../core.ts";
import { valueAt } from "../query/match.ts";
import { type KeyRange, prefixRange } from "../query/range.ts";
import { type IndexDefinition, RESERVED_MARKER, textFrom } from "./catalog.ts";
import type { Doc, DocEntry } from "./document.ts";

const utf8 = new TextEncoder();
const NOTHING = new Uint8Array();

/**
 * The text under which an index holds `value`: its JSON, so that `1` and `"1"` differ.
 * Undefined for what it does not hold. That is an object or an array, because two equal
 * ones can have different texts, and an infinity (a raw `1e999` reads as one), because
 * its JSON is that of null.
 */
export function indexText(value: unknown): string | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  return undefined;
}

/** What the keys of an index begin with, or those of its entries for one value. */
function prefixOf(collection: string, field: string, text?: string): string {
  const index = `${RESERVED_MARKER}libredb:index:${collection}:${field}:`;
  return text === undefined ? index : `${index}${utf8.encode(text).length}:${text}:`;
}

function rangeOf(prefix: string): KeyRange {
  return prefixRange(utf8.encode(prefix));
}

/** The ids of the documents that have the value `text` stands for, in id order. */
export function* idsUnder(tx: Transaction, collection: string, field: string, text: string): Iterable<string> {
  const prefix = prefixOf(collection, field, text);
  const { start, end } = rangeOf(prefix);
  for (const { key } of tx.getRange(start, end)) yield textFrom(key).slice(prefix.length);
}

/**
 * Refuse `document` as the one with `id` if a unique index has no place for it: another
 * document has the value, or it is one of which the index could not tell a second from
 * the first. Everything a write can be refused for is asked before its first change:
 * whoever catches the error inside a transaction of their own, and goes on, must find
 * entries that agree with the documents.
 */
export function assertUnique(
  tx: Transaction,
  collection: string,
  { field, unique }: IndexDefinition,
  id: string,
  document: Doc | undefined,
): void {
  const value = valueAt(document, field);
  // As in SQL, null is the absence of a value and no duplicate of another null.
  if (!unique || value === undefined || value === null) return;
  const text = indexText(value);
  const rule = `${JSON.stringify(field)} is unique in ${JSON.stringify(collection)}`;
  if (text === undefined) {
    throw new LibreDbError(
      "INVALID_ARGUMENT",
      `${rule}, and its value in ${JSON.stringify(id)} is no string, number, boolean or null`,
    );
  }
  for (const holder of idsUnder(tx, collection, field, text)) {
    if (holder === id) continue;
    // At most 100 characters of the value. The cut may halve an emoji: a `u` would prevent that,
    // and end in a RangeError on Node for a value of ten million characters.
    throw new LibreDbError(
      "NOT_UNIQUE",
      `${rule}: ${JSON.stringify(id)} cannot have ${text.replace(/(.{100}).+/s, "$1...")}, which ${JSON.stringify(holder)} has`,
    );
  }
}

/**
 * Bring the entry of one document from what it was (`before`) to what it is going to be
 * (`after`), undefined meaning that there is none. Both are documents as a reader gets
 * them, decoded from the stored bytes: what the caller handed in can differ (a Date is
 * stored as a string). Says how many entries it wrote.
 */
export function maintain(
  tx: Transaction,
  collection: string,
  field: string,
  id: string,
  before: Doc | undefined,
  after: Doc | undefined,
): 0 | 1 {
  const old = indexText(valueAt(before, field));
  const text = indexText(valueAt(after, field));
  if (old === text) return 0;
  if (old !== undefined) tx.delete(utf8.encode(prefixOf(collection, field, old) + id));
  if (text === undefined) return 0;
  tx.set(utf8.encode(prefixOf(collection, field, text) + id), NOTHING);
  return 1;
}

/** Remove every entry of an index, and say how many there were. */
export function clear(tx: Transaction, collection: string, field: string): number {
  const { start, end } = rangeOf(prefixOf(collection, field));
  let removed = 0;
  for (const { key } of tx.getRange(start, end)) {
    tx.delete(key);
    removed++;
  }
  return removed;
}

/** Whether an index has the entry of every document in `rows` and no other. */
function agrees(
  tx: Transaction,
  collection: string,
  { field, unique }: IndexDefinition,
  rows: Iterable<DocEntry>,
): boolean {
  const { start, end } = rangeOf(prefixOf(collection, field));
  let unmatched = 0;
  for (const _ of tx.getRange(start, end)) unmatched++;
  for (const { id, doc } of rows) {
    const value = valueAt(doc, field);
    const text = indexText(value);
    if (text === undefined && (!unique || value === undefined)) continue; // rightly without an entry
    if (text === undefined || tx.get(utf8.encode(prefixOf(collection, field, text) + id)) === undefined) return false;
    unmatched--;
  }
  return unmatched === 0;
}

/** For each namespace, the fields whose index agreed with the documents when somebody
 * looked, for each open database. From then on the lenses keep it so, and nobody has to
 * look again. What is seen inside a transaction counts for the store of that transaction
 * alone, because the transaction can be given up. */
const checked = new Map<string, WeakMap<Store, Set<string>>>();

/** Note that the indexes on `fields` agree with the documents, as `store` sees both. */
function trust(store: Store, collection: string, fields: Iterable<string>): void {
  const stores = checked.get(collection) ?? new WeakMap<Store, Set<string>>();
  checked.set(collection, stores.set(store, new Set([...(stores.get(store) ?? []), ...fields])));
}

/** Let a new handle over one running transaction begin with what is known of its database.
 * Then, and not at a lookup: an answer can be read after the transaction, and what is known
 * by that time is about a later state than the one it shows. */
export function inherit(store: Store, collection: string): void {
  const known = store.within && checked.get(collection)?.get(store.within);
  if (known) trust(store, collection, known);
}

/** Compare the indexes of a namespace with its documents again before they answer. For
 * whoever writes past them in this process, or finds that somebody did. */
export function distrust(collection: string): void {
  // Under the reserved marker are the entries and the catalog, which are of any namespace.
  if (collection.startsWith(RESERVED_MARKER)) checked.clear();
  else checked.delete(collection);
}

/** Change documents and entries of a namespace together. Until all of it is done nobody
 * trusts its indexes: a change can end half way, the stack can run out in it, and a
 * transaction may go on without it. Then the next lookup compares. */
export function changing<T>(collection: string, change: () => T): T {
  const looked = checked.get(collection);
  checked.delete(collection);
  const result = change();
  if (looked) checked.set(collection, looked);
  return result;
}

/** Compare an index with its documents, whatever an earlier look said. */
export function check(
  store: Store,
  tx: Transaction,
  collection: string,
  definition: IndexDefinition,
  rows: Iterable<DocEntry>,
): boolean {
  if (!agrees(tx, collection, definition, rows)) {
    // Somebody wrote past the lenses. Then no earlier look counts, at another index of
    // the same documents or through another store.
    distrust(collection);
    return false;
  }
  trust(store, collection, [definition.field]);
  return true;
}

/** Refuse to work with an index that does not agree with its documents. Looks at
 * them once for each open database. */
export function assertAgrees(
  store: Store,
  tx: Transaction,
  collection: string,
  definition: IndexDefinition,
  rows: Iterable<DocEntry>,
): void {
  if (checked.get(collection)?.get(store)?.has(definition.field)) return;
  if (!check(store, tx, collection, definition, rows)) throw staleIndex(collection, definition);
}

/** The error for an index that would give a wrong answer. */
export function staleIndex(collection: string, { field, unique }: IndexDefinition): LibreDbError {
  distrust(collection);
  const name = JSON.stringify(field);
  // The call has to be the whole one: without the option it would be refused.
  return new LibreDbError(
    "STALE_INDEX",
    `the index on ${name} of ${JSON.stringify(collection)} does not agree with its documents, ` +
      `which kv, transact(), the CLI, an older version or a new column can cause; ` +
      `createIndex(${name}${unique ? ", { unique: true }" : ""}) builds it again`,
  );
}
