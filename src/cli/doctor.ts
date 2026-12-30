/**
 * cli/doctor.ts: what is wrong with a database file and its lock, found without
 * changing either.
 *
 * Nothing here knows the format of a record or the rules of recovery. The kernel
 * opens the file through the read-only filesystem and says what it makes of it, the
 * adapter says what it makes of the lock, and this file puts the two together.
 *
 * It may run beside a writer at work, whose half written commit looks like damage. So
 * what looks wrong counts only when a second look, a pause later, finds the same.
 */
import { statSync } from "node:fs";

import { type Liveness, type LockState, probeLock, probeRewrite } from "../adapter/node-fs.ts";
import { type Database, type ErrorCode, type FileSystem, LibreDbError, MAGIC } from "../core.ts";
import { open } from "../index.ts";
import { catalog, isReservedKey, textFrom } from "../lens/catalog.ts";
import { doc } from "../lens/document.ts";
import { table } from "../lens/relational.ts";
import { readonlyFileSystem } from "./readonly-fs.ts";

/** What there is to say, and the exit code: 0 when nothing is wrong, 1 when the file
 * opens and there is something to look at, 2 when it does not open. */
export interface Diagnosis {
  readonly lines: readonly string[];
  readonly code: 0 | 1 | 2;
}

/** What the kernel made of the file. */
interface Finding {
  readonly size: number;
  /** Why it refused the file. None of what follows counts then. */
  readonly refusal: LibreDbError | undefined;
  /** Whether the file begins as every log since v0.2.0 does. */
  readonly headed: boolean;
  /** Bytes behind the last whole record. */
  readonly torn: number;
  readonly keys: number;
  /** The size that compact() would give the file. */
  readonly compacted: number;
  readonly indexes: IndexFinding;
}

/** What the lenses make of the indexes. */
interface IndexFinding {
  readonly count: number;
  /** One text for each index that cannot be used, or for what kept them from being asked. */
  readonly complaints: readonly string[];
}

/** What lies beside the file. */
interface Surroundings {
  readonly lock: LockState;
  readonly rewrite: { readonly path: string; readonly size: number } | undefined;
}

const UNREADABLE =
  "could not be read to its end, which says nothing about the data; look at the disk and try again, " +
  "but do not stop a running application, which may still have the data";

/** What a refusal means to whoever has the file. The kernel's own words come behind
 * it, because they say where. */
const REFUSALS: Partial<Record<ErrorCode, string>> = {
  NOT_A_DATABASE: "not a libredb database, or one whose beginning is damaged; every open leaves it as it is",
  UNSUPPORTED_VERSION:
    "written by a newer libredb, damaged at its beginning, or taken out of a browser during a compaction; " +
    "this version does not open it",
  CORRUPT_WAL:
    "damaged; every open refuses it and leaves it as it is, so work on a copy, " +
    "and restore a backup only when no running application still has the data",
  INCOMPLETE_READ: UNREADABLE,
};

/** Above every key but one that begins with 64 KiB of 0xff, which no text does. */
const LAST_KEY = new Uint8Array(2 ** 16).fill(0xff);

/** Ask every index one question. The lenses compare an index with its documents before
 * its first answer, and say what they find. */
function examineIndexes(db: Database): IndexFinding {
  const complaints: string[] = [];
  let count = 0;
  const attempt = (what: string, body: () => void): void => {
    try {
      body();
    } catch (error) {
      const { message } = error as Error;
      complaints.push(
        error instanceof LibreDbError ? message.replace(/^libredb: /, "") : `${what} cannot be read: ${message}`,
      );
    }
  };
  attempt("the catalog", () => {
    for (const [name, { schema, indexes = [] }] of catalog(db)) {
      for (const { field } of indexes) {
        count++;
        attempt(`${JSON.stringify(name)}, which has an index,`, () => {
          const question = { [field]: { $eq: null } }; // a bare null would not do for every name, see match.ts
          if (schema === undefined) doc(db, name).find(question).toArray();
          else table(db, name, schema).where(question).toArray();
        });
      }
    }
  });
  return { count, complaints };
}

/** Let the kernel open the file. What compact() would leave of it, the kernel says as
 * well, by writing that into nothing. */
function examine(path: string, fs: FileSystem): Finding {
  const found = {
    size: 0,
    headed: false,
    torn: 0,
    keys: 0,
    compacted: 0,
    indexes: { count: 0, complaints: [] } as IndexFinding,
  };
  const watched: FileSystem = {
    open(name) {
      const file = fs.open(name);
      found.size = file.size();
      const start = file.read(0, MAGIC.length);
      found.headed = MAGIC.every((byte, i) => byte === start[i]);
      const nothing = {
        ...file,
        append: (bytes: Uint8Array) => void (found.compacted += bytes.length),
        fsync: () => {},
        commit: () => {},
        close: () => {},
      };
      return { ...file, rewrite: () => nothing };
    },
  };
  try {
    const db = open({ path, fs: watched, onRecovery: ({ truncatedBytes }) => (found.torn = truncatedBytes) });
    db.transact((tx) => {
      for (const { key } of tx.getRange(new Uint8Array(), LAST_KEY)) {
        if (!isReservedKey(textFrom(key))) found.keys++;
      }
    });
    found.indexes = examineIndexes(db);
    db.compact();
    db.close();
    return { ...found, refusal: undefined };
  } catch (error) {
    if (error instanceof LibreDbError && error.code in REFUSALS) return { ...found, refusal: error };
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "EIO") throw new Error(`${path} ${UNREADABLE} (${message})`, { cause: error });
    throw error;
  }
}

/** How often something in doubt is looked at before that is the verdict. */
const LOOKS = 5;

/** Half a second. Linux makes a writer wait for up to 200 ms at a time when the disk
 * cannot keep up, and a commit that stands still for so long is still being written. */
function halfASecond(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
}

/** What was seen in the end and at every look, and whether it is settled: nothing about
 * it was in doubt, or the same doubt was there twice in a row. */
interface Settled<Seen> {
  readonly seen: Seen;
  readonly all: readonly Seen[];
  readonly settled: boolean;
}

/**
 * Look until nothing is in doubt, or until two looks in a row, a pause apart, find the
 * same: a writer at work would have changed it. An error is a doubt like any other,
 * because a file that is replaced meanwhile can cause one (on Bun, realpath fails now
 * and then).
 */
function settle<Seen>(look: () => Seen, doubtOf: (seen: Seen) => string | undefined, pause: () => void): Settled<Seen> {
  const all: Seen[] = [];
  let before: string | undefined;
  for (let looks = 1; ; looks++) {
    let doubt: string | undefined;
    let result: () => Seen;
    try {
      const seen = look();
      all.push(seen);
      doubt = doubtOf(seen);
      result = () => seen;
    } catch (error) {
      doubt = String(error);
      result = () => {
        throw error;
      };
    }
    const settled = doubt === undefined || doubt === before;
    if (settled || looks === LOOKS) return { seen: result(), all, settled };
    before = doubt;
    pause();
  }
}

/** What about the file itself a writer at work may be the cause of. */
function doubtOfFile({ refusal, size, torn }: Finding): string | undefined {
  if (refusal !== undefined) return refusal.message;
  if (size === 0) return "empty";
  return torn > 0 ? `${torn} bytes from byte ${size - torn} on` : undefined;
}

/** The same of what lies beside it. */
function doubtOfSurroundings({ lock, rewrite }: Surroundings): string | undefined {
  const left = mayBeInUse(lock) ? undefined : rewrite;
  if (!isInTheWay(lock) && left === undefined) return undefined;
  return JSON.stringify([lock, left]);
}

/** How the holder of a stale lock ended. */
const ENDED: Partial<Record<Liveness, string>> = {
  gone: "is gone",
  reused: "is another process by now",
  restarted: "ran before the machine was started again",
};

/** Whether somebody may have the database open for writing. */
function mayBeInUse({ state }: LockState): boolean {
  return state === "held" || state === "unverifiable" || state === "anonymous";
}

/** Whether the lock is something to look at: neither free nor held by a living process. */
function isInTheWay({ state }: LockState): boolean {
  return state !== "free" && state !== "held";
}

/** What the file has lost can still be in the memory of an application, and only there:
 * started again, it reads the file. One that was started after the loss has nothing. */
const IN_MEMORY =
  "had the file open before this happened, what the file held then is still in its memory, so do not stop it";
const COMPACT = "call db.compact(), which writes a whole file or says why it cannot";

/** Who has the lock, and what to do about it. When something is wrong with the file, the
 * copy comes first: a write command cuts a torn tail off, and db.compact() deletes the
 * file that another compaction left. */
function describeLock(lock: LockState, wrong: boolean): string {
  switch (lock.state) {
    case "free":
      return "not held";
    case "held":
      return (
        `held by pid ${lock.pid}, which is running` +
        (wrong ? `: if it ${IN_MEMORY}; copy the file and any leftover elsewhere, then let it ${COMPACT}` : "")
      );
    case "stale":
      return `stale: pid ${lock.pid}, which held it, ${ENDED[lock.holder]}; the next writable open removes it`;
    case "unverifiable":
      return (
        `held by pid ${lock.pid} ${lock.holder}${lock.holder === "on another host" ? ` (${lock.host})` : ""}, ` +
        "which cannot be checked from here" +
        (wrong
          ? ": copy the file and any leftover elsewhere first; if it is gone, a write command with --force then " +
            `removes the lock; if it runs and ${IN_MEMORY}, but let it then ${COMPACT}`
          : "; if it is gone, a write command with --force removes the lock")
      );
    case "anonymous":
      return wrong
        ? "names no holder; copy the file and any leftover elsewhere first; if nothing has the file open, " +
            "a write command with --force then removes it"
        : "names no holder; if nothing has the file open, a write command with --force removes it";
    case "foreign":
      return "the file in its place is not a libredb lock, and keeps every writable open out until you move it";
  }
}

/** What a tail means. A writer that works gets from one commit to the next, and the
 * first byte of the tail moves with it. Behind damage that stays where it is, while the
 * commits of an application land behind it. */
function describeTail({ seen: { torn, size }, settled }: Settled<Finding>, wrong: boolean): string {
  if (torn === 0) return "none";
  const where = `${torn} bytes from byte ${size - torn} on`;
  if (!wrong) return `${where}, a commit that is being written`;
  if (settled) {
    return (
      `${where}: everything behind the last commit that can be read, cut short or damaged; ` +
      `the next writable open cuts it off, so copy the file first`
    );
  }
  return (
    `${where}, and changing: a commit that is very large or fails again and again, or damage with later commits ` +
    `behind it; copy the file before the next writable open, and ask again when nothing is being written`
  );
}

/** What to do with the file of a compaction. The only whole copy may be the one that
 * looks like rubbish, also beside a database that reads whole: an open that cut a damaged
 * end off left it so, or a backup. Whether commits are missing, only its reader knows. */
function describeLeftover(wrong: boolean, lock: LockState): string {
  if (wrong) {
    return (
      "of a compaction; it may hold what the database has lost, and db.compact() deletes it, " +
      "so copy it elsewhere first, and run doctor on the copy"
    );
  }
  const ask =
    "if something is missing from the database it may be in there, so copy it elsewhere before the next " +
    "db.compact(), which deletes it, and run doctor on the copy";
  if (mayBeInUse(lock)) {
    return `of a compaction that is under way, or that a crash cut short; leave it while the lock is held; ${ask}`;
  }
  return `of a compaction that a crash cut short; ${ask}; if nothing is missing, you can delete it`;
}

/** What there is to say of the indexes, a text for each line. */
function describeIndexes({ count, complaints }: IndexFinding, wrong: boolean): string[] {
  if (complaints.length === 0) return [count === 0 ? "none" : `${count}, in step with the documents`];
  // createIndex() needs an open that can write, and such an open cuts a torn tail off.
  return complaints.map((complaint) => (wrong ? `copy the file first; ${complaint}` : complaint));
}

function describe(path: string, file: Settled<Finding>, wrong: boolean, { lock, rewrite }: Surroundings): string[] {
  const { size, refusal, headed, torn, keys, compacted, indexes } = file.seen;
  const dead = size - torn - compacted;
  const line = (what: string, text: string): string => `  ${`${what}:`.padEnd(11)} ${text}`;
  // What db.compact() is good for is said only where nothing has to be copied before it. For
  // a v0.1.x file the first line says it, with what it does to an application of that time.
  const mayCompact = !wrong && rewrite === undefined;
  const upgrade = "; db.compact() turns it into v1, which libredb 0.1.3 and older cut to nothing when they open it";
  const hint = (text: string): string => (mayCompact && headed ? text : "");
  const lines: string[] = [];
  if (refusal !== undefined) {
    const { code, message } = refusal;
    lines.push(
      `${path}  ${size} bytes`,
      line("integrity", `${REFUSALS[code]} (${code}: ${message.replace(/^libredb: /, "")})`),
    );
  } else if (size === 0) {
    lines.push(
      `${path}  0 bytes`,
      line(
        "integrity",
        "empty: a new database that nothing was written to, or one that was emptied; if it held data, " +
          "restore a backup, but only when no running application still has it",
      ),
    );
  } else {
    lines.push(
      `${path}  ${size} bytes  format ${headed ? "v1" : `v0.1.x${mayCompact ? upgrade : ""}`}`,
      line("integrity", `ok, ${keys} keys`),
      line("torn tail", describeTail(file, wrong)),
      ...describeIndexes(indexes, wrong).map((text) => line("indexes", text)),
      line(
        "dead bytes",
        dead > 0 ? `${dead}${hint(", which db.compact() frees")}` : `none${hint(" that db.compact() could free")}`,
      ),
    );
  }
  lines.push(line("lock", describeLock(lock, wrong)));
  if (rewrite !== undefined) {
    lines.push(line("leftover", `${rewrite.path}, ${rewrite.size} bytes, ${describeLeftover(wrong, lock)}`));
  }
  return lines;
}

/**
 * Diagnose the database at `path`.
 *
 * The file and what lies beside it are settled one after the other, so that a large
 * file is read a second time only when it looks wrong itself, and a healthy database is
 * read once and without a pause. The filesystem and the pause are parameters for the
 * tests.
 */
export function diagnose(
  path: string,
  fs: FileSystem = readonlyFileSystem(),
  pause: () => void = halfASecond,
): Diagnosis {
  // Once and before all else: nothing that a writer does makes a mistyped path right.
  if (!statSync(path).isFile()) throw new Error(`libredb: ${path} is not a file`);
  const file = settle(() => examine(path, fs), doubtOfFile, pause);
  const { seen: beside } = settle(
    () => ({ lock: probeLock(path), rewrite: probeRewrite(path) }),
    doubtOfSurroundings,
    pause,
  );
  const { refusal, torn, indexes } = file.seen;
  if (!file.settled && (torn === 0 || !mayBeInUse(beside.lock))) {
    return { lines: [`${path}  kept changing while it was read, so there is nothing to say; ask again`], code: 2 };
  }
  // Not settled, it is a tail while somebody may be writing: a commit at work if it moves on.
  const places = new Set(file.all.filter((seen) => seen.torn > 0).map((seen) => seen.size - seen.torn));
  const wrong = file.settled ? doubtOfFile(file.seen) !== undefined : places.size === 1;
  return {
    lines: describe(path, file, wrong, beside),
    code:
      refusal !== undefined
        ? 2
        : wrong || indexes.complaints.length > 0 || doubtOfSurroundings(beside) !== undefined
          ? 1
          : 0,
  };
}
