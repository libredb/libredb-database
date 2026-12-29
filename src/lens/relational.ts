/**
 * lens/relational.ts — the relational lens, LibreDB's reach lens.
 *
 * This is a deliberately minimal *relational view*, NOT a SQL engine (DESIGN.md
 * section 6.2): there is no SQL text, lexer, or planner. A table is a typed,
 * schema-validated collection of rows stored as JSON objects under a
 * `<table>:<pk>` kernel key — the exact storage scheme the document lens uses,
 * reusing its JSON codec. The relational value the lens adds over the document
 * lens is the *schema*: declared columns with declared types, enforced at insert.
 *
 * Schema validation lives here; row STORAGE is delegated to the document lens.
 * Because a validated row is just a JSON object stored at `<table>:<pk>` — the
 * exact key the document lens uses for `<collection>:<id>` — a table is literally
 * a schema-validated document collection. The relational lens holds a
 * {@link doc} handle for the same name and reads/writes rows through it, so it
 * inherits the document lens's codec and its collection-isolation-safe prefix
 * scan for free (a sibling like `users2` never leaks into `users`).
 *
 * On top of the schema/row vocabulary, the {@link table} handle, insert-time
 * validation, and by-pk CRUD (`get`/`delete`/`all`), this lens adds a small
 * chainable query surface: `where` (the predicates of the document lens's `find`:
 * values, operators and paths), `select` (projection to columns or paths), `orderBy`
 * (a sort by one column or path), and `join` (inner equi-join via nested loop, producing
 * rows with columns qualified as `table.column`). All of them read and compare fields
 * through query/match.ts. The kernel is unchanged.
 */
import { collectionHandle, type Doc, type DocEntry, type JsonValue } from "./document.ts";
import { assertUserName, type CatalogEntry, entryAt, recordRelational, schemasEqual, typeIn } from "./catalog.ts";
import { distrust } from "./index-store.ts";
import { result, type Result, type WriteResult } from "./types.ts";
import type { Store } from "../adapter/store.ts";
import { LibreDbError } from "../core.ts";
import { compare, deepEqual, isObject, matcher, valueAt, type Predicate } from "../query/match.ts";

/** The JSON shapes a column can hold: the three scalars, and an object. An array is no
 * column type. */
type ValueType = "string" | "number" | "boolean" | "object";

/**
 * A column's declared type (DESIGN.md section 6.2): one of the four shapes, with a `?`
 * behind it if the column is nullable. Such a column may hold null, an insert may leave
 * it out, and a row that does not have it reads as null there.
 */
export type ColumnType = ValueType | `${ValueType}?`;

/**
 * A table schema: the primary-key column name and the declared columns with
 * their types. `primaryKey` must name a declared column whose type is `"string"`
 * (it becomes the kernel key `<table>:<pk>`), checked when the {@link table}
 * handle is built.
 */
export interface TableSchema {
  /** The column whose value becomes the row's kernel key. Must name a
   * declared `"string"` column. */
  readonly primaryKey: string;
  /** The declared columns: a row carries these fields and no others, each matching its
   * {@link ColumnType}. Only a nullable one may be left out. */
  readonly columns: { readonly [name: string]: ColumnType };
}

/**
 * A table row: a JSON object whose fields are the schema's columns. The value
 * type mirrors {@link ColumnType} (string/number/boolean/object, and null in a
 * nullable column). A row is validated against the schema on insert before it is stored.
 */
export type Row = { [column: string]: string | number | boolean | object | null };

/** What a column would hold with `value` in it, in the words of a schema and of an error.
 * For an object, what JSON makes of it decides, as for a document: a Date is one for
 * typeof and is stored as a text. NaN and the infinities are numbers here, and encodeDoc
 * refuses them. */
function kindOf(value: Row[string] | undefined): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value !== "object") return typeof value;
  // undefined where toJSON() returns it, whatever the types say
  const json = JSON.stringify(value) as string | undefined;
  return json?.[0] === "{" ? "object" : "something that JSON does not write as an object";
}

const invalid = (message: string): LibreDbError => new LibreDbError("INVALID_ARGUMENT", message);

/**
 * Validate `row` against `schema`, throwing on the first violation (DESIGN.md
 * section 6.2: declared columns required, types checked, unknown fields
 * rejected). Strict by design — there is no silent coercion or dropping.
 */
function validateRow(schema: TableSchema, row: Row): void {
  // Unknown fields: every row key must be a declared column.
  for (const key of Object.keys(row)) {
    if (!Object.hasOwn(schema.columns, key)) {
      throw invalid(`unknown column "${key}" (not declared in the schema of this handle)`);
    }
  }
  // Declared columns: each must be present, unless it is nullable, and match its type.
  for (const [name, type] of Object.entries(schema.columns)) {
    if (!Object.hasOwn(row, name)) {
      if (type.endsWith("?")) continue;
      throw invalid(`missing required column "${name}"`);
    }
    const kind = kindOf(row[name]);
    if (kind !== type.replace("?", "") && !(kind === "null" && type.endsWith("?"))) {
      throw invalid(`column "${name}" expected ${type}, got ${kind}`);
    }
  }
}

/**
 * A lazy, chainable query over a table's rows.
 *
 * A Query IS a {@link Result} (it is iterable and has `toArray`), so it can be
 * consumed directly; it additionally offers `where` and `select`, each returning
 * a new Query so operations compose (`table.where(...).select(...)`). Like every
 * lens read it stays lazy and re-iterable: nothing runs until iterated, and each
 * pass re-runs the underlying table scan against current state.
 */
export interface Query extends Result<Row> {
  /** Keep only the rows that `predicate` accepts: for each column or path a value
   * to be deeply equal to, or operators, exactly as in the document lens's `find`
   * ({@link Predicate}). Multiple predicate fields are an implicit AND; an empty
   * predicate keeps every row. Chained `where`s narrow further (also an AND). A
   * predicate that cannot be asked throws here, not at the first row. */
  where(predicate: Row | Predicate): Query;
  /** Project each row down to only the named `columns`. A column can be a path into
   * an object column (`address.city`), and the projected row has it under the text
   * that was asked for. What a row does not have is omitted from its projection. On
   * a joined result the columns are the qualified `table.column` names, so
   * projecting `"users.id"` works the same as any column. */
  select(...columns: string[]): Query;
  /** The rows sorted by `column`, which can be a path into an object column. Ascending
   * unless `direction` is `"desc"`, in the order of `$lt` and `$gt`, with null before
   * every value. Rows that are equal there keep the order they had, also with `"desc"`,
   * so the last `orderBy` of a chain is the first criterion.
   *
   * A row without a value there, an object or an array, and values of two types have no
   * order and are an error. Cost: O(n log n) over all rows, with or without an index. */
  orderBy(column: string, direction?: "asc" | "desc"): Query;
  /**
   * Inner equi-join this query's rows against `other`'s on `this[leftField]`
   * deeply equal to `other[rightField]`, returning a chainable {@link Query} of
   * the matched, combined rows. Each result row carries every column of both
   * sides, qualified as `table.column` (e.g. `users.id`, `orders.total`), so the
   * two sides never collide and `select`/`where` can name a column unambiguously.
   * Either field can be a path into an object column.
   *
   * Inner means unmatched rows on either side are dropped; one left key matching
   * several right rows fans out to several result rows (and vice versa). Joining
   * on a key that a row lacks, or that is null, never matches that row (as in SQL, the
   * absence of a value is no join value), so it cannot produce a cross product by accident.
   *
   * Cost: O(n*m) — a nested loop over this query's `n` rows and `other`'s `m`
   * rows, the honest minimal join with no indexes (DESIGN.md section 6.2).
   */
  join(other: Table, leftField: string, rightField: string): Query;
}

/** The value of a column of `row`, or of a path into an object column, read as every
 * predicate reads it. The cast is the same Row/Doc type-system artifact `table` uses
 * elsewhere (their value unions overlap but neither is a subtype of the other); the
 * runtime values are plain JSON. */
function columnAt(row: Row, field: string): JsonValue | undefined {
  return valueAt(row as unknown as Doc, field);
}

/** Give `row` a field of its own, whatever its name. Assigned to, `__proto__` is the
 * prototype of an object, and the column would be lost without a word. */
function setField(row: Row, column: string, value: Row[string]): void {
  if (column !== "__proto__") row[column] = value;
  else Object.defineProperty(row, column, { value, writable: true, enumerable: true, configurable: true });
}

/** A row containing only `columns` that are actually present on `row`. A row's
 * values are always defined (it comes from JSON, which has no `undefined`), so an
 * absent column reads as `undefined` and is omitted from the projection. */
function project(row: Row, columns: readonly string[]): Row {
  const out: Row = {};
  for (const column of columns) {
    const value = columnAt(row, column);
    if (value !== undefined) {
      setField(out, column, value as Row[string]);
    }
  }
  return out;
}

/** `rows` in the order of `column`; see {@link Query.orderBy}. */
function sortRows(rows: readonly Row[], column: string, sign: 1 | -1): Row[] {
  const refuse = (what: string): never => {
    throw new LibreDbError("INVALID_ARGUMENT", `cannot order by ${JSON.stringify(column)}: ${what}`);
  };
  let type: string | undefined;
  const keyed = rows.map((row) => {
    const key = columnAt(row, column);
    if (key !== null) {
      if (compare(key, key) !== 0) refuse("a row has no string, number, boolean or null there");
      type ??= typeof key;
      if (type !== typeof key) refuse(`it holds a ${type} and a ${typeof key}`);
    }
    return { row, key };
  });
  keyed.sort(
    ({ key: a }, { key: b }) =>
      sign * (a === null || b === null ? Number(a !== null) - Number(b !== null) : compare(a, b)),
  );
  return keyed.map(({ row }) => row);
}

/** Combine a matched left/right pair into one row whose columns are qualified by
 * their table name (`<table>.<column>`), so columns of the same name on the two
 * sides stay distinct and a later `select`/`where` can name either unambiguously. */
function qualify(leftName: string, left: Row, rightName: string, right: Row): Row {
  const out: Row = {};
  for (const [column, value] of Object.entries(left)) out[`${leftName}.${column}`] = value;
  for (const [column, value] of Object.entries(right)) out[`${rightName}.${column}`] = value;
  return out;
}

/** The inner equi-join itself: a nested loop pairing each left row with each
 * right row that shares the join key, emitting qualified rows in left-major order
 * (every match for the first left row, then the second, ...). O(n*m).
 *
 * The keys are compared as values and not through a predicate, which would carry out
 * a stored `{ $gt: 5 }` as an operator. A left row without the field, or with null in
 * it, joins to nothing, as in SQL: the absence of a value is nothing that two rows can
 * share, so there is no cross product. */
function joinRows(
  leftName: string,
  leftRows: readonly Row[],
  other: Table,
  leftField: string,
  rightField: string,
): Row[] {
  const rightRows = other.all().toArray();
  const out: Row[] = [];
  for (const left of leftRows) {
    const key = columnAt(left, leftField);
    if (key === undefined || key === null) continue;
    for (const right of rightRows) {
      if (deepEqual(key, columnAt(right, rightField))) {
        out.push(qualify(leftName, left, other.name, right));
      }
    }
  }
  return out;
}

/**
 * Wrap a lazy row source as a {@link Query}. `where`/`select`/`join` build new
 * Queries over the materialized rows of this one, so they re-run the source each
 * pass (laziness and re-iterability carry through the whole chain). All filtering,
 * projection, and joining happen in-engine over the rows, so a `where` is O(n) in
 * their number and a `join` is O(n*m). `narrow` is there while the rows are those of
 * the whole table: it gives the ones a predicate accepts, and it knows about indexes.
 *
 * `name` is the qualifier the rows belong to — the table name. It is carried so
 * a later `join` can prefix this side's columns as `<name>.<column>`; `where` and
 * `select` do not use it (they find a column by the name it has in the row), so it
 * rides through them unchanged.
 */
function query(
  name: string,
  source: () => Iterable<Row>,
  narrow?: (predicate: Predicate) => () => Iterable<Row>,
): Query {
  const base = result(source);
  return {
    [Symbol.iterator]() {
      return base[Symbol.iterator]();
    },
    toArray() {
      return base.toArray();
    },
    where(predicate) {
      if (narrow !== undefined) return query(name, narrow(predicate as Predicate));
      // Checked and copied at the call, as in the document lens's find().
      const { accepts } = matcher(predicate as Predicate);
      return query(name, () => base.toArray().filter((row) => accepts(row as unknown as Doc)));
    },
    select(...columns) {
      return query(name, () => base.toArray().map((row) => project(row, columns)));
    },
    orderBy(column, direction = "asc") {
      // whatever the types say
      // oxlint-disable-next-line typescript/no-unnecessary-condition
      if (direction !== "asc" && direction !== "desc") {
        throw new LibreDbError("INVALID_ARGUMENT", `orderBy() takes "asc" or "desc", not ${JSON.stringify(direction)}`);
      }
      return query(name, () => sortRows(base.toArray(), column, direction === "asc" ? 1 : -1));
    },
    join(other, leftField, rightField) {
      return query(name, () => joinRows(name, base.toArray(), other, leftField, rightField));
    },
  };
}

/**
 * A handle on one typed table over a {@link Store}.
 *
 * Like the other lenses, the handle is a view: it depends only on the `Store`
 * seam and never touches lifecycle. `insert` auto-commits in its own kernel
 * transaction (a file-backed write is fsync'd before it returns). Read-side
 * operations are added in later phases.
 */
export interface Table {
  /** This table's name — the qualifier its columns take in a join
   * (`<name>.<column>`). A join reads it off the right-hand table. */
  readonly name: string;
  /**
   * Validate `row` against the schema and store it under `<table>:<pk>`,
   * overwriting any existing row at that primary key. Throws if the row is
   * invalid (missing/wrong-typed column, or an unknown field). Reports one
   * changed entry.
   */
  insert(row: Row): WriteResult;
  /** The row stored under primary key `pk`, or `undefined` if none exists. The
   * returned row is the whole stored object, including the primary-key column. */
  get(pk: string): Row | undefined;
  /** Remove the row at primary key `pk`. Reports one changed entry if it
   * existed, zero if it did not. */
  delete(pk: string): WriteResult;
  /** Every row in the table, in ascending primary-key (byte) order, as a
   * chainable {@link Query}. Each row is the whole stored object (the primary key
   * is a declared column, so it is part of the row — there is no separate id).
   * The Query is lazy and re-iterable: each pass re-runs the scan against current
   * state. The scan sees only this table's rows — the `<table>:` byte prefix is a
   * sound boundary, so a sibling whose name shares a prefix (`users` vs `users2`)
   * is never included. */
  all(): Query;
  /** The rows that `predicate` accepts: values, operators and paths, see
   * {@link Query.where}. Sugar for `all().where(predicate)`; returns a chainable
   * {@link Query}. */
  where(predicate: Row | Predicate): Query;
  /** Every row projected to only `columns`. Sugar for `all().select(...columns)`;
   * returns a chainable {@link Query}. */
  select(...columns: string[]): Query;
  /** Every row, sorted. Sugar for `all().orderBy(column, direction)`; returns a
   * chainable {@link Query}. */
  orderBy(column: string, direction?: "asc" | "desc"): Query;
  /** Inner equi-join every row of this table against `other` on
   * `this[leftField]` equal to `other[rightField]`. Sugar for
   * `all().join(other, leftField, rightField)`; returns a chainable {@link Query}
   * of qualified `table.column` rows. */
  join(other: Table, leftField: string, rightField: string): Query;
  /** Index a column, or a path into an object column. As
   * {@link import("./document.ts").DocCollection.createIndex}. */
  createIndex(column: string, options?: { readonly unique?: boolean }): WriteResult;
  /** Remove the index on `column`. Reports how many entries it had. */
  dropIndex(column: string): WriteResult;
}

/** How {@link table} treats a schema that is not the persisted one. */
export interface TableOptions {
  /** Change the persisted schema to the given one, if every row fits it as it is: new
   * columns must be nullable, and a column may become nullable. No row is rewritten.
   * Without it, or with any other difference, `table()` throws. */
  readonly evolve?: boolean;
}

/**
 * Build a {@link Table} handle for `name` with `schema` over a {@link Store}
 * (the kernel's `Database` satisfies it). The schema is validated immediately:
 * the `primaryKey` must name a declared column whose type is `"string"`, since
 * the primary key becomes the string kernel key. The handle is good for this schema: it
 * throws at every operation once the table has another one.
 */
export function table(store: Store, name: string, declared: TableSchema, { evolve = false }: TableOptions = {}): Table {
  // A table name may not intrude on the reserved catalog namespace (DESIGN.md
  // section 6.3) — reject it before validating the schema or deriving any key.
  assertUserName(name);

  // A copy: the caller may change the object, and pass it again to evolve the table. This
  // handle would then take the new schema for its own, and know nothing of its columns.
  const schema = { ...declared, columns: { ...declared.columns } };

  const pkType = typeIn(schema, schema.primaryKey);
  if (pkType === undefined) {
    throw invalid(`primaryKey "${schema.primaryKey}" is not a declared column`);
  }
  if (pkType !== "string") {
    throw invalid(`primaryKey "${schema.primaryKey}" must be a string column, but is ${pkType}`);
  }
  // Recorded, a wrong type would stay for good. As JSON, because a RegExp takes the list ["string"] for "string".
  for (const [column, type] of Object.entries(schema.columns)) {
    if (!/^"(string|number|boolean|object)\??"$/.test(JSON.stringify(type))) {
      throw invalid(`column "${column}" has an unknown type: ${type}`);
    }
  }

  // Record this table's schema in the catalog (DESIGN.md section 6.3) so a tool
  // opening the file cold can show a faithful relational view, or, if the name is
  // already cataloged, hold the schema against the persisted one. Runs after the schema
  // is structurally valid, so a broken schema never reaches the catalog. The kernel
  // stays unchanged: this is just a KV write under the reserved prefix.
  //
  // A new column can take over a name that was a path into an object column until now,
  // `meta.city`, and a row that kv wrote without a required column reads as null once the
  // column is nullable. So the indexes are compared with the rows again.
  recordRelational(store, name, schema, evolve ? () => distrust(name) : undefined);

  // A handle knows one schema. Under another one it would refuse good rows, or store
  // and index rows without the columns it has not heard of.
  const guard = (entry: CatalogEntry | undefined): void => {
    if (entry?.schema === undefined || !schemasEqual(entry.schema, schema)) {
      throw invalid(
        `table ${JSON.stringify(name)} does not have the schema of this handle any more; ` +
          `call table() again with the current one`,
      );
    }
  };

  // A table is a schema-validated document collection: rows are stored, read,
  // deleted, and scanned through the document lens at `<table>:<pk>`. This is
  // what reuses the document codec and the collection-isolation-safe prefix scan;
  // a row is a Doc whose fields happen to be the declared columns. The Row/Doc
  // casts are type-system artifacts (their value unions overlap but neither is a
  // subtype of the other); validation guarantees what crosses the boundary.
  // collectionHandle, not doc(): doc() refuses relational names to protect
  // OUTSIDE callers from writing around the schema — this lens IS the schema.
  // A nullable column that a row does not have, because it was left out or is younger
  // than the row, is null for every reader, and an index is a reader. What kv stored here
  // and is no object is no row: it has no columns, as in a table without nullable ones.
  const nullable = Object.keys(schema.columns).filter((column) => schema.columns[column]?.endsWith("?"));
  const rows = collectionHandle(store, name, guard, (row) => {
    if (isObject(row)) for (const column of nullable) if (!Object.hasOwn(row, column)) setField(row, column, null);
    return row;
  });

  // Every read starts from the full table scan re-wrapped as a chainable Query:
  // drop the document lens's DocEntry id wrapper (the pk lives in the row), then
  // let where/select compose over it. Each call rebuilds the Query so laziness
  // and re-iterability carry through from the document scan.
  const rowsOf = (found: Result<DocEntry>) => (): Row[] => found.toArray().map((entry) => entry.doc as unknown as Row);
  const allRows = (): Query => query(name, rowsOf(rows.all()), (predicate) => rowsOf(rows.find(predicate)));

  return {
    name,
    insert(handed) {
      // A copy, so that what is checked is what is stored: a getter can say something else
      // the second time, and a class can have a toJSON() of its own.
      const row = { ...handed };
      validateRow(schema, row);
      // The primary-key column is validated as a string above and required, so
      // this read is a checked string, safe as the document id.
      const pk = row[schema.primaryKey] as string;
      return rows.put(pk, row as unknown as Doc);
    },
    get(pk) {
      return rows.get(pk) as Row | undefined;
    },
    delete(pk) {
      return rows.delete(pk);
    },
    all() {
      return allRows();
    },
    where(predicate) {
      return allRows().where(predicate);
    },
    select(...columns) {
      return allRows().select(...columns);
    },
    orderBy(column, direction) {
      return allRows().orderBy(column, direction);
    },
    join(other, leftField, rightField) {
      return allRows().join(other, leftField, rightField);
    },
    createIndex(column, options) {
      // A column nobody declared would be an index without entries, and with `unique` a
      // promise that nothing keeps. An object column has no value that an index holds.
      const type = typeIn(schema, column);
      const inside = Object.entries(schema.columns).some(
        ([name, t]) => t.startsWith("object") && column.startsWith(`${name}.`),
      );
      if (type?.startsWith("object") ?? !inside) {
        // An index on a path stays when a new object column takes its name.
        const isThere = store.transact((tx) => {
          const entry = entryAt(tx, name);
          guard(entry);
          return entry?.indexes?.some(({ field }) => field === column);
        });
        const quoted = JSON.stringify(column);
        throw new LibreDbError(
          "INVALID_ARGUMENT",
          `${quoted} cannot be indexed: it is no string, number or boolean column and no path into an object column` +
            (isThere ? `; dropIndex(${quoted}) removes its old index` : ""),
        );
      }
      return rows.createIndex(column, options);
    },
    dropIndex(column) {
      return rows.dropIndex(column);
    },
  };
}
