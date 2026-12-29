/**
 * index.ts — the public entry point of the LibreDB npm package.
 *
 * The public surface is the kv lens (DESIGN.md section 6): you `open` a kernel
 * database and put a lens over it — {@link kv} (strings) or {@link doc} (JSON
 * documents). The kernel's byte-level internals (and each lens's private codec)
 * stay unexported on purpose — the lens is the usable face. The relational lens
 * ({@link table}) completes the trio. {@link catalog} reads the registry of
 * namespaces a database holds, so a tool can render faithful per-kind views;
 * {@link isReservedKey} (with {@link RESERVED_MARKER} / {@link CATALOG_PREFIX})
 * lets a raw-KV tool hide engine-internal keys instead of hardcoding the layout.
 *
 * @module
 */
import { open as openKernel, type Database, type OpenOptions } from "./core.ts";
import { nodeFileSystem } from "./adapter/node-fs.ts";

export { version, LibreDbError } from "./core.ts";
export type {
  Database,
  Entry,
  ErrorCode,
  FileSystem,
  Key,
  Open,
  OpenOptions,
  RecoveryInfo,
  RewriteFile,
  Transaction,
  Value,
  WalFile,
} from "./core.ts";
export type { Store } from "./adapter/store.ts";

/**
 * Open a LibreDB database on Node or Bun. Identical to the kernel's
 * {@link import("./core.ts").open}, except a path-backed open with no `fs`
 * defaults to the real `node:fs` adapter — so `open({ path })` is durable out of
 * the box. A pathless open stays in-memory; an explicit `fs` is passed through.
 * The browser entry (`@libredb/libredb/browser`) omits this default so it never
 * imports `node:fs`.
 */
export const open = (options?: OpenOptions): Database =>
  options?.path !== undefined && options.fs === undefined
    ? openKernel({ ...options, fs: nodeFileSystem() })
    : openKernel(options);

// The adapters, exported so a tool can compose its own open: nodeFileSystem is
// the default durable adapter; readonlyFileSystem opens a database for
// INSPECTION — it never writes (recovery drops a torn tail in memory only) and
// takes no lock, so it can read a file a live writer holds open.
export { nodeFileSystem } from "./adapter/node-fs.ts";
export { readonlyFileSystem } from "./cli/readonly-fs.ts";

export { kv } from "./lens/kv.ts";
export type { Kv, KvEntry } from "./lens/kv.ts";

export { doc } from "./lens/document.ts";
export type { AddResult, DocCollection, DocOptions, Doc, DocEntry, JsonValue } from "./lens/document.ts";
export type { Operators, Predicate } from "./query/match.ts";

export { table } from "./lens/relational.ts";
export type { Table, TableOptions, TableSchema, Row, ColumnType, Query } from "./lens/relational.ts";

export { catalog, isReservedKey, CATALOG_PREFIX, RESERVED_MARKER } from "./lens/catalog.ts";
export type { CatalogEntry, CatalogRegistry, IndexDefinition } from "./lens/catalog.ts";

export type { Result, WriteResult } from "./lens/types.ts";
