/**
 * lens/catalog.ts — the reserved catalog namespace and the user-name policy.
 *
 * The catalog (DESIGN.md section 6.3) lets a tool that opens a LibreDB file cold
 * — e.g. the LibreDB Studio provider — show faithful per-kind views: which lens
 * a namespace belongs to, and a relational table's schema. That interpretation
 * lives in application code, not on disk, so the lenses persist it as ordinary
 * KV entries under a reserved key prefix. It is a lens-level CONVENTION, not a
 * kernel feature: core.ts stays pure ordered-KV and unchanged (honesty
 * discipline — do not grow the core for this).
 *
 * This file establishes the namespace, the one correctness rule it depends on,
 * and the registry write/validate mechanics. The `catalog` read API for tools is
 * added in a later phase; here a `table` records its schema and a reopen
 * validates against it.
 *
 * The codec and comparison here are the catalog's OWN — it deliberately does not
 * import a lens. The dependency arrow points lenses -> catalog (the lenses call
 * {@link recordRelational}); the catalog never points back at a lens, so it stays
 * a leaf the lenses build on. The only lens reference is the type-level
 * {@link TableSchema} import, which is erased at runtime (`import type`), so it
 * adds no runtime coupling or import cycle.
 */
import { prefixRange } from "../query/range.ts";
import type { Store } from "../adapter/store.ts";
import { LibreDbError, type Transaction } from "../core.ts";
import type { TableSchema } from "./relational.ts";

/**
 * The reserved marker. It is U+0000, encoded as the single byte 0x00 — the
 * lowest byte, so it sorts before every byte a non-reserved UTF-8 name can begin
 * with. A user collection or table name may not start with it (see
 * {@link assertUserName}); that one rule keeps all user keys strictly above, and
 * therefore disjoint from, the catalog namespace below.
 */
export const RESERVED_MARKER = "\x00";

/**
 * The catalog key prefix: every catalog entry's key begins with this string. It
 * opens with the reserved marker, so the whole catalog namespace sorts before
 * any user-data key (which can never start with the marker). The readable
 * `libredb:catalog:` tail keeps the namespace self-describing if a raw-KV tool
 * dumps the file before it understands the catalog.
 */
export const CATALOG_PREFIX: string = `${RESERVED_MARKER}libredb:catalog:`;

const exactUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** The text that was encoded as `bytes`, all of it: a TextDecoder takes a U+FEFF at
 * the beginning for a byte order mark and drops it, unless it is told not to. */
export const textFrom = (bytes: Uint8Array): string => exactUtf8.decode(bytes);

/**
 * Reject a string that is not well-formed UTF-16 (it contains a lone
 * surrogate). Such a string cannot round-trip through the UTF-8 encoding the
 * lenses store keys in — every lone surrogate encodes to the same replacement
 * character, so two DISTINCT malformed strings silently collide on one key.
 * Rejecting at the lens boundary keeps "distinct strings are distinct keys"
 * true. Shared by the kv lens (keys) and the document lens (ids and names).
 */
export function assertWellFormedText(text: string, what: string): void {
  // A hand-rolled scan instead of String.prototype.isWellFormed(): this file
  // ships in the browser entry, and isWellFormed is too new to assume on every
  // engine the bundle may reach. The scan is the same O(n) as the UTF-8 encode
  // that follows it.
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1); // NaN at end-of-string: fails the test below
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw wellFormednessError(text, what); // high surrogate with no low mate
      }
      i++; // a valid pair: skip its low half
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw wellFormednessError(text, what); // low surrogate with no high mate
    }
  }
}

function wellFormednessError(text: string, what: string): LibreDbError {
  return new LibreDbError(
    "INVALID_ARGUMENT",
    `${what} ${JSON.stringify(text)} contains a lone surrogate and cannot round-trip through UTF-8`,
  );
}

/**
 * Reject a user namespace name the key layout cannot isolate — a loud error,
 * the same class of correctness rule as the prefix-soundness checks the lenses
 * already enforce. Three shapes are forbidden outright rather than silently
 * remapped, because each would let one namespace's keys collide with another's:
 *
 *   - a name starting with the reserved marker would place user keys inside the
 *     catalog namespace;
 *   - a name containing ":" breaks the `<name>:` byte boundary the lenses scan
 *     by — `doc(db, "tenant:1")` and id "x" would collide with `doc(db,
 *     "tenant")` id "1:x" (encode the tenant into the ID, not the name);
 *   - an empty name would make every id a bare `:<id>` key shared by all
 *     empty-named namespaces.
 *
 * Called by `doc` and `table` when a handle is built; the raw kv lens is
 * deliberately not guarded — it is the raw layer with full keyspace access
 * (DESIGN.md section 6.3).
 */
export function assertUserName(name: string, what = "namespace name"): void {
  if (name.startsWith(RESERVED_MARKER)) {
    throw new LibreDbError(
      "INVALID_ARGUMENT",
      `${what} ${JSON.stringify(name)} may not start with the reserved catalog marker (U+0000)`,
    );
  }
  if (name === "") {
    throw new LibreDbError("INVALID_ARGUMENT", `${what} may not be empty`);
  }
  if (name.includes(":")) {
    throw new LibreDbError(
      "INVALID_ARGUMENT",
      `${what} ${JSON.stringify(name)} may not contain ":" (it delimits the names in the key layout)`,
    );
  }
  assertWellFormedText(name, what);
}

/**
 * Whether `key` lies in LibreDB's reserved internal namespace — that is, whether
 * it begins with the {@link RESERVED_MARKER}. This is the public contract a tool
 * that renders RAW key-value data (e.g. the LibreDB Studio provider) uses to HIDE
 * engine-internal keys: the catalog today, and any further reserved sub-namespace
 * added under the marker later. Testing the marker rather than the specific
 * {@link CATALOG_PREFIX} is deliberate — a tool that depends on this stays correct
 * if the reserved namespace grows, so it never has to track the byte layout.
 *
 * {@link assertUserName} guarantees no user namespace name begins with the marker,
 * so this predicate partitions reserved keys from user keys with no overlap.
 */
export function isReservedKey(key: string): boolean {
  return key.startsWith(RESERVED_MARKER);
}

/**
 * The lens a cataloged namespace belongs to, plus (for a relational table) its
 * schema — the otherwise-unrecoverable interpretation a cold-opening tool needs
 * (DESIGN.md section 6.3). `kv` namespaces are never cataloged (kv is the raw
 * layer); a `document` entry carries only `kind` (documents are schemaless).
 */
export interface CatalogEntry {
  /** Which lens the namespace belongs to — the interpretation a cold-opening
   * tool needs to render a faithful view. */
  readonly kind: "kv" | "document" | "relational";
  /** A relational table's declared schema; absent for the schemaless kinds. */
  readonly schema?: TableSchema;
  /** The secondary indexes on the namespace. Absent until the first one is created. */
  readonly indexes?: readonly IndexDefinition[];
}

/** One secondary index, as `createIndex()` was asked for it. */
export interface IndexDefinition {
  /** The indexed field: a top-level name, or a path into nested objects. */
  readonly field: string;
  /** Whether no two documents may have the same value in it. */
  readonly unique: boolean;
}

/**
 * The whole catalog as a snapshot, keyed by namespace name (the `<collection>`
 * or `<table>`, with the reserved prefix stripped). It is the registry a tool
 * that opens a LibreDB file cold reads to render faithful per-kind views
 * (DESIGN.md section 6.3): for each namespace, which lens it belongs to and, for
 * a relational table, its schema.
 */
export type CatalogRegistry = ReadonlyMap<string, CatalogEntry>;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/** The kernel key for one namespace's catalog entry: the reserved prefix plus
 * the namespace name, UTF-8 encoded. Because the prefix opens with the reserved
 * low byte, this key always sorts outside every user-data range. */
function catalogKey(name: string): Uint8Array {
  return utf8.encode(CATALOG_PREFIX + name);
}

/** What the catalog says of `name`, or undefined when it is not cataloged. It is read
 * inside the caller's own transaction (the kernel forbids nesting a fresh one) and by
 * every operation again: another handle can have made the name a table, or created an
 * index on it, since this one last looked. */
export function entryAt(tx: Transaction, name: string): CatalogEntry | undefined {
  const bytes = tx.get(catalogKey(name));
  return bytes === undefined ? undefined : (JSON.parse(fromUtf8.decode(bytes)) as CatalogEntry);
}

/** Record `entry` as what the catalog says of `name`. */
export function writeEntry(tx: Transaction, name: string, entry: CatalogEntry): void {
  tx.set(catalogKey(name), utf8.encode(JSON.stringify(entry)));
}

/** The type `schema` declares for `column`, or undefined if it declares none: a column
 * may be called `toString`, and what every object inherits is no column. */
export function typeIn(schema: TableSchema, column: string): string | undefined {
  return Object.hasOwn(schema.columns, column) ? schema.columns[column] : undefined;
}

/**
 * Throw unless a table can go from the schema `from` to `to` with every row it has: the
 * same primary key, every column still there with its type or that type made nullable,
 * and only nullable columns added. What has no such type, from JavaScript, is refused
 * too: a column can never be taken back.
 */
function assertEvolves(name: string, from: TableSchema, to: TableSchema): void {
  const refuse = (what: string): never => {
    throw new LibreDbError(
      "INVALID_ARGUMENT",
      `table ${JSON.stringify(name)} cannot evolve: ${what}; ` +
        `possible are a new nullable column ("string?") and a column that becomes nullable`,
    );
  };
  if (from.primaryKey !== to.primaryKey) refuse(`its primary key is ${JSON.stringify(from.primaryKey)}`);
  for (const column of Object.keys({ ...from.columns, ...to.columns })) {
    const before = typeIn(from, column);
    const after = typeIn(to, column);
    if (after !== undefined) {
      if (after === before) continue;
      const isNullable = /^(string|number|boolean|object)\?$/.test(after);
      if (isNullable && (before === undefined || after === `${before}?`)) continue;
    }
    refuse(`column ${JSON.stringify(column)} is ${before ?? "not declared"} so far and ${after ?? "not declared"} now`);
  }
}

/** Whether two table schemas are equal by structure: same primary key and the
 * same columns mapped to the same types. Declared column ORDER is irrelevant
 * (the comparison is over the key set), so reopening with the same schema
 * written differently still validates. Specialized to the schema shape on
 * purpose — the catalog has no arbitrary-JSON entries to compare. */
export function schemasEqual(a: TableSchema, b: TableSchema): boolean {
  const aColumns = Object.keys(a.columns);
  const bColumns = Object.keys(b.columns);
  return (
    a.primaryKey === b.primaryKey &&
    aColumns.length === bColumns.length &&
    aColumns.every((column) => typeIn(a, column) === typeIn(b, column))
  );
}

/**
 * Record a relational table's schema in the catalog on first creation. If the
 * namespace is already cataloged, the passed schema has to equal the persisted one, or,
 * with `evolve`, to be one that the table can evolve to, which is then recorded
 * (DESIGN.md section 6.3). `evolve` is called in front of that write, so that whatever
 * it takes back is taken back even if the transaction ends right behind the write.
 * Called by {@link table} when a handle is built.
 *
 * The read and the conditional write run in ONE kernel transaction, so the
 * check-then-record is atomic and, on a file-backed database, the entry is
 * fsync'd through the WAL before `table()` returns (it survives a reopen). The
 * value is JSON of a {@link CatalogEntry} — an ordinary KV value under the
 * reserved key, so the kv lens (the raw layer) can also read it.
 */
export function recordRelational(store: Store, name: string, schema: TableSchema, evolve?: () => void): void {
  store.transact((tx) => {
    const persisted = entryAt(tx, name);
    if (persisted === undefined) {
      writeEntry(tx, name, { kind: "relational", schema });
      return;
    }
    if (persisted.kind !== "relational") {
      throw new LibreDbError(
        "INVALID_ARGUMENT",
        `${JSON.stringify(name)} is a ${persisted.kind} namespace; use its own lens instead of table()`,
      );
    }
    if (persisted.schema === undefined) {
      throw new LibreDbError(
        "INVALID_ARGUMENT",
        `the catalog entry of table ${JSON.stringify(name)} has no schema, so there is none to compare with: ` +
          `something has written to the catalog past the lenses (kv, transact())`,
      );
    }
    if (schemasEqual(persisted.schema, schema)) return;
    if (evolve === undefined) {
      throw new LibreDbError(
        "INVALID_ARGUMENT",
        `table ${JSON.stringify(name)} was reopened with a schema that does not match the persisted one; ` +
          `add nullable columns or make columns nullable with table(db, name, schema, { evolve: true })`,
      );
    }
    assertEvolves(name, persisted.schema, schema);
    evolve();
    writeEntry(tx, name, { ...persisted, schema });
  });
}

/**
 * Read the whole catalog as a {@link CatalogRegistry} snapshot — the public
 * read API a tool uses to enumerate a database's namespaces and their kinds
 * (DESIGN.md section 6.3). Each entry's key has the reserved prefix stripped, so
 * callers see plain namespace names (`users`, not `\x00libredb:catalog:users`).
 *
 * It scans only `[CATALOG_PREFIX, upperBound)` — the same byte-level prefix
 * range the lenses use, computed by {@link prefixRange}. Because the prefix
 * opens with the reserved low byte and {@link assertUserName} keeps user keys
 * above it, that range is disjoint from all user data: catalog entries never
 * leak into a `doc`/`table`/user-`kv` scan, and no user row leaks into the
 * registry.
 *
 * The result is an EAGER snapshot, not a lazy {@link import("./types.ts").Result}
 * like a lens read: the catalog is small metadata (one entry per namespace), and
 * a `Map` gives a tool direct lookup and enumeration. The single read
 * transaction sees one consistent committed state.
 */
export function catalog(store: Store): CatalogRegistry {
  const { start, end } = prefixRange(utf8.encode(CATALOG_PREFIX));
  return store.transact((tx) => {
    const registry = new Map<string, CatalogEntry>();
    for (const entry of tx.getRange(start, end)) {
      const name = fromUtf8.decode(entry.key).slice(CATALOG_PREFIX.length);
      registry.set(name, JSON.parse(fromUtf8.decode(entry.value)) as CatalogEntry);
    }
    return registry;
  });
}
