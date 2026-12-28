/**
 * cli/doctor.ts: what is wrong with a database file and its lock, found without
 * changing either.
 *
 * Nothing here knows the format of a record or the rules of recovery. The kernel
 * opens the file through the read-only filesystem and says what it makes of it, the
 * adapter says what it makes of the lock, and this file puts the two together. It
 * takes both to tell a commit that a crash cut short from one that is being written
 * right now.
 */
import { statSync } from "node:fs";

import { type Liveness, type LockState, probeLock, probeRewrite } from "../adapter/node-fs.ts";
import { type ErrorCode, type FileSystem, LibreDbError, MAGIC } from "../core.ts";
import { open } from "../index.ts";
import { isReservedKey } from "../lens/catalog.ts";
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
}

/** What lies beside the file, and what a writer cannot help changing about it. */
interface Surroundings {
  readonly stamp: string;
  readonly lock: LockState;
  readonly rewrite: { readonly path: string; readonly size: number } | undefined;
}

/** What a refusal means to whoever has the file. The kernel's own words come behind
 * it, because they say where. */
const REFUSALS: Partial<Record<ErrorCode, string>> = {
  NOT_A_DATABASE: "not a libredb database; every open leaves it as it is",
  UNSUPPORTED_VERSION: "in a format that this libredb does not read; the one that wrote it opens it",
  CORRUPT_WAL: "damaged; every open refuses it and leaves it as it is, so restore a backup or work on a copy",
  INCOMPLETE_READ: "could not be read to its end, which says nothing about the data; look at the disk and try again",
};

/** Above every key but one that begins with 64 KiB of 0xff, which no text does. */
const LAST_KEY = new Uint8Array(2 ** 16).fill(0xff);

/** The plain one drops a leading U+FEFF, which is a part of a key like any other. */
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** Let the kernel open the file. What compact() would leave of it, the kernel says as
 * well, by writing that into nothing. */
function examine(path: string, fs: FileSystem): Finding {
  const found = { size: 0, headed: false, torn: 0, keys: 0, compacted: 0 };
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
        if (!isReservedKey(decoder.decode(key))) found.keys++;
      }
    });
    db.compact();
    db.close();
    return { ...found, refusal: undefined };
  } catch (error) {
    if (error instanceof LibreDbError && error.code in REFUSALS) return { ...found, refusal: error };
    throw error;
  }
}

function surroundingsOf(path: string): Surroundings {
  const file = statSync(path, { bigint: true });
  if (!file.isFile()) throw new Error(`libredb: ${path} is not a file`);
  return {
    stamp: [file.dev, file.ino, file.size, file.mtimeNs].join(" "),
    lock: probeLock(path),
    rewrite: probeRewrite(path),
  };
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

function describeLock(lock: LockState): string {
  switch (lock.state) {
    case "free":
      return "not held";
    case "held":
      return `held by pid ${lock.pid}, which is running`;
    case "stale":
      return `stale: pid ${lock.pid}, which held it, ${ENDED[lock.holder]}; the next writable open removes it`;
    case "unverifiable":
      return (
        `held by pid ${lock.pid} ${lock.holder}${lock.holder === "on another host" ? ` (${lock.host})` : ""}, ` +
        `which cannot be checked from here; if it is gone, a write command with --force removes the lock`
      );
    case "anonymous":
      return "names no holder; if nothing has the file open, a write command with --force removes it";
    case "foreign":
      return "the file in its place is not a libredb lock, and keeps every writable open out until you move it";
  }
}

function describeTail(torn: number, end: number, lock: LockState): string {
  if (torn === 0) return "none";
  const where = `${torn} bytes from byte ${end} on, `;
  if (lock.state === "held") return `${where}the commit that pid ${lock.pid} is writing`;
  if (mayBeInUse(lock)) return `${where}a commit that is being written, or that a crash cut short`;
  return (
    `${where}a commit that a crash cut short; the next writable open cuts them off, ` +
    `so copy the file first if that is more than one commit can be`
  );
}

function describe(path: string, found: Finding, { lock, rewrite }: Surroundings): string[] {
  const end = found.size - found.torn;
  const dead = end - found.compacted;
  const line = (what: string, text: string): string => `  ${`${what}:`.padEnd(11)} ${text}`;
  const lines: string[] = [];
  if (found.refusal !== undefined) {
    const { code, message } = found.refusal;
    lines.push(
      `${path}  ${found.size} bytes`,
      line("integrity", `${REFUSALS[code]} (${code}: ${message.replace(/^libredb: /, "")})`),
    );
  } else if (found.size === 0) {
    lines.push(`${path}  0 bytes`, line("integrity", "empty, which every open takes for a new database"));
  } else {
    lines.push(
      `${path}  ${found.size} bytes  format ${found.headed ? "v1" : "v0.1.x, which db.compact() turns into v1"}`,
      line("integrity", `ok, ${found.keys} keys`),
      line("torn tail", describeTail(found.torn, end, lock)),
      line("dead bytes", dead > 0 ? `${dead}, which db.compact() frees` : "none that db.compact() could free"),
    );
  }
  lines.push(line("lock", describeLock(lock)));
  if (rewrite !== undefined) {
    const from = mayBeInUse(lock)
      ? "of a compaction that is under way, or that a crash cut short; leave it while the lock is held"
      : "of a compaction that a crash cut short; you can delete it";
    lines.push(line("leftover", `${rewrite.path}, ${rewrite.size} bytes, ${from}`));
  }
  return lines;
}

function codeOf(found: Finding, { lock, rewrite }: Surroundings): 0 | 1 | 2 {
  if (found.refusal !== undefined) return 2;
  const inTheWay = lock.state !== "free" && lock.state !== "held";
  const leftBehind = !mayBeInUse(lock) && (found.torn > 0 || rewrite !== undefined);
  return inTheWay || leftBehind ? 1 : 0;
}

/** One reading of the file and of what lies beside it. */
interface Look {
  readonly diagnosis: Diagnosis;
  /** Whether anything about them changed meanwhile. */
  readonly moved: boolean;
  /** What is wrong with the file itself, if anything is: the part that a writer at
   * work can make look so. */
  readonly complaint: string | undefined;
}

function look(path: string, fs: FileSystem): Look {
  const before = surroundingsOf(path);
  const found = examine(path, fs);
  const after = surroundingsOf(path);
  const torn = found.torn > 0 && !mayBeInUse(after.lock) ? `torn from ${found.size - found.torn} on` : undefined;
  return {
    diagnosis: { lines: describe(path, found, after), code: codeOf(found, after) },
    moved: JSON.stringify(before) !== JSON.stringify(after),
    complaint: found.refusal?.message ?? torn,
  };
}

/**
 * Diagnose the database at `path`.
 *
 * A live writer may append, cut a failed commit off again, or put a compacted file
 * in place while this reads, and a healthy database read in the middle of that can
 * look like anything. So whatever is wrong with a file that did not hold still is
 * looked at once more, and it counts when the file held still then, or when it is
 * the same again: no writer changes what is behind it.
 */
export function diagnose(path: string, fs: FileSystem = readonlyFileSystem()): Diagnosis {
  const first = look(path, fs);
  if (first.diagnosis.code === 0 || !first.moved) return first.diagnosis;
  const second = look(path, fs);
  if (!second.moved || second.complaint === undefined || second.complaint === first.complaint) return second.diagnosis;
  return {
    lines: [`${path}  was written to all the while it was read, so there is nothing to say; ask again`],
    code: 2,
  };
}
