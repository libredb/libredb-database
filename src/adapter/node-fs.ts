/**
 * adapter/node-fs.ts — the default {@link FileSystem} for Node and Bun.
 *
 * This is an edge, not the kernel (DESIGN.md section 5): it holds the one place
 * LibreDB touches `node:fs`. The kernel (`core.ts`) is runtime-agnostic and
 * imports nothing from `node:`; it reaches the disk only through the injected
 * {@link FileSystem} seam. Keeping the node dependency HERE — and out of the
 * kernel — is what lets the browser entry (`browser.ts`) ship without dragging
 * `node:fs` into its import graph. The default Node entry (`index.ts`) wires this
 * adapter in as the default `fs`, so production behaviour is unchanged.
 *
 * Everything runs on one file descriptor opened to read and write: positional
 * reads, appends, fsync and truncate all address the same inode, so a path
 * swapped out from under a live database cannot split reads from writes. Three
 * durability details live here because they are platform facts, not kernel
 * logic: opening the file fsyncs the PARENT DIRECTORY (POSIX does not make a
 * new directory entry durable until then), replacing it (compaction) renames a
 * finished file over it, the one way to do that a crash cannot split, and the
 * exclusive {@link FileSystem.lock} is a `<path>.lock` file so a second writer,
 * in this process or another one and by whatever symbolic link, fails loudly
 * instead of silently corrupting the log.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

import { LibreDbError, type FileSystem, type RewriteFile, type WalFile } from "../core.ts";

/** The first line of every LibreDB lock file, so tooling (and `--force`) can
 * tell a real lock from an unrelated file that merely shares the name. */
export const LOCK_SENTINEL = "libredb-lock";

/** What a lock file records about its holder. The other fields let a later
 * opener detect a stale lock (the holder died); `nonce` proves ownership on
 * release. */
interface LockOwner {
  readonly pid: number;
  readonly host: string;
  readonly nonce: string;
  /** When that pid's process started (see {@link startOf}); "" when unknown. */
  readonly started: string;
  /** The container it runs in (see {@link containerOf}); undefined in a lock
   * that 0.2.x or older wrote, which records neither. */
  readonly container: string | undefined;
}

/** The path without any link in it, as the system itself goes there. Node's own
 * realpathSync takes `..` as text: `link/../db` is then the db beside the link,
 * while the system opens the one beside what the link leads to. Windows takes it
 * as text too, and has drives on which its own call for this fails. */
const realpath = process.platform === "win32" ? realpathSync : realpathSync.native;

/** What a Linux /proc entry holds, or "" where there is none to read: another
 * platform, or the entry of a process that is gone. */
function readProc(entry: string, read: (path: string, encoding: "utf8") => string = readFileSync): string {
  try {
    return read(`/proc/${entry}`, "utf8");
  } catch {
    return "";
  }
}

/**
 * When process `pid` started: the machine's boot and the clock tick since it, or
 * "" where the platform does not say. A pid is reused, a (pid, start) pair is
 * not. In a container reuse is the rule, not the exception: killed and
 * restarted, it hands its first process pid 1 again, which then finds its
 * predecessor's lock naming its own pid. Exported, like its input, for the tests.
 */
export function startOf(pid: number, stat: string = readProc(`${pid}/stat`)): string {
  const boot = bootId();
  // A tick alone never equals one with its boot, so it would make the live holder
  // of a process that cannot see the boot a dead one.
  if (stat === "" || boot === "") return "";
  // Field 2 is the command name in parentheses and may itself hold spaces and
  // parentheses, so count from the LAST one: the start is field 22, 20th after.
  const tick = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  return `${boot} ${tick}`;
}

/** The machine's run since it was started; "" where the platform does not say. */
function bootId(): string {
  return readProc("sys/kernel/random/boot_id").trim();
}

/**
 * The container this process runs in, by a name that it keeps when it is
 * restarted and that no other one has, on this machine or another. Two that seem
 * to be one would each take the other's pid 1 for a dead run of itself, and its
 * lock.
 *
 *   - Kubernetes makes a new container at every restart, but puts it in the same
 *     place in the same pod, one at a time. The kubelet keeps the termination
 *     log under that place: the pod's uid and the container's name.
 *   - Docker starts the same container again, whose id is in the path of the file
 *     it mounts as /etc/hostname. One that shares its network has that file as
 *     well, but not the overlay directory that takes its writes. That one alone
 *     is a mere number, which another machine gives out too, so it takes both.
 *   - The pid namespace stands in for what is missing: another storage driver has
 *     no such directory, another runtime says nothing. It is new at every restart,
 *     so then no lock names a container that has been restarted.
 *
 * A pid namespace made inside a container that has a name goes unseen.
 * "" is the machine itself, outside any container. Exported, like its input, for
 * the tests.
 */
export function containerOf(
  mountinfo: string = readProc("self/mountinfo"),
  pidNamespace: string = readProc("self/ns/pid", readlinkSync),
): string {
  // A line's 4th field is the mounted file's own path, its 5th where it appears,
  // and the options of its file system come last.
  const [, place] = /\/(pods\/[^/ ]+\/containers\/[^/ ]+)\/[^/ ]+ \/dev\/termination-log /.exec(mountinfo) ?? [];
  if (place !== undefined) return place;
  const [, id] = /\/([0-9a-f]{64})\/\S+ \/etc\/hostname /.exec(mountinfo) ?? [];
  const [, writes = pidNamespace] = /^(?:\S+ ){4}\/ .*[ ,]upperdir=([^, ]+)/m.exec(mountinfo) ?? [];
  if (id !== undefined) return `${id} ${writes}`;
  // The machine's own has this number on every Linux.
  return pidNamespace === "" || pidNamespace === "pid:[4026531836]" ? "" : ` ${pidNamespace}`;
}

/** Parse a lock file's contents. Returns undefined for an empty file or a
 * legacy sentinel-only lock (both are LibreDB artifacts with no liveness info)
 * and throws nothing — a FOREIGN file returns null. The sentinel test is an
 * EXACT first-line match: a file that merely begins with the sentinel text
 * ("libredb-locksmith...") is foreign, not ours. Exported for the tests. */
export function parseLock(contents: string): LockOwner | undefined | null {
  if (contents === "") return undefined; // a create interrupted before the write
  const [first, pid, host = "", nonce = "", started = "", container] = contents.split("\n");
  if (first !== LOCK_SENTINEL) return null; // not ours
  // A sentinel-only legacy lock: ours, but anonymous. The nonce also has to do as
  // part of a file's name (see takeLock).
  if (!/^\w+$/.test(nonce)) return undefined;
  // The pid must be a real process id. A sentineled-but-mangled lock (partial
  // overwrite, corruption) would otherwise carry pid=NaN, which the liveness
  // probe reads as "dead" — and a LIVE holder's lock would be auto-reclaimed.
  // Unparseable owner info downgrades to anonymous: never auto-stale.
  const parsedPid = Number(pid);
  if (!Number.isInteger(parsedPid) || parsedPid <= 0) return undefined;
  return { pid: parsedPid, host, nonce, started, container };
}

/** What can be said from HERE about the process behind a lock. */
export type Liveness = "alive" | "gone" | "reused" | "restarted" | "in another container" | "on another host";

/** The answers that mean it is verified dead. */
const DEAD: readonly Liveness[] = ["gone", "reused", "restarted"];

/** Can the process behind `owner` be probed from HERE, and is it alive?
 * "verified dead" means same host, same container, and either signal-0 says the
 * pid is gone or the pid now belongs to a process that started at another time;
 * a holder on another host, or in another container, whose pids are numbered
 * apart from ours, is never verifiable by its pid. Only a restart of the machine
 * ends every container on it, and that ours is the same machine is certain where
 * the id is the same, the first word of both names. Where neither has one, the
 * host name says so, as it does outside of containers. An LXC container is such a
 * machine: it has a host name and a boot of its own. */
function livenessOf(owner: LockOwner, container: string = containerOf()): Liveness {
  if (owner.host !== hostname()) return "on another host";
  const theirs = owner.container ?? container; // 0.2.x recorded none: taken for ours
  if (theirs !== container) {
    const restarted = owner.started !== "" && !owner.started.startsWith(bootId());
    return restarted && theirs.split(" ")[0] === container.split(" ")[0] ? "restarted" : "in another container";
  }
  try {
    process.kill(owner.pid, 0); // signal 0: existence probe, no signal sent
  } catch (error) {
    // ESRCH: no such process (dead). EPERM: exists but not ours.
    if ((error as { code?: string }).code !== "EPERM") return "gone";
  }
  const started = startOf(owner.pid);
  if (owner.started !== "" && started !== "" && owner.started !== started) return "reused";
  return "alive";
}

/**
 * Is this the lock of a LibreDB process that VERIFIABLY no longer exists?
 * Everything short of verified-dead is non-stale on purpose: a foreign file is
 * not a lock to steal; a holder on another host cannot be probed and might be
 * running; an anonymous lock (empty, or the sentinel-only v0.1.x format) carries
 * no liveness info - it may even be a concurrent lock() between its exclusive
 * create and its sentinel write, so auto-reclaiming it could admit two live
 * writers. `--force` (see {@link forceUnlock}) is the explicit escape hatch for
 * the unverifiable cases, with the risk on the human who invoked it. The
 * container is a parameter for the tests.
 */
export function isStaleLock(owner: LockOwner | undefined | null, container?: string): boolean {
  return owner ? DEAD.includes(livenessOf(owner, container)) : false;
}

/** Create the file at `path` when there is none. Empty, it is a new database. */
function createFile(path: string): void {
  if (!existsSync(path)) closeSync(openSync(path, "a"));
}

/**
 * The lock file of the database at `path`: beside the file itself and named
 * after it, also when `path` is a symbolic link. Named after the link, it would
 * let a writer in by each path. Where a link leads is for the system to say, so
 * whoever locks a file that is not there yet creates it first, also when the lock
 * is then refused.
 */
function lockPathOf(path: string): string {
  return `${realpath(path)}.lock`;
}

/** The lock under which the one at `lockPath` that `owner` left is removed (see
 * {@link takeLock}). Not named after the database as well: that would push the name
 * of a long-named one past the file system's limit. */
function claimPathOf(lockPath: string, owner: LockOwner): string {
  return join(dirname(lockPath), `.libredb-claim-${owner.nonce}`);
}

/** The contents of the lock at `lockPath`, or undefined when there is none. Any
 * other failure (permissions, IO) is a real problem to surface. */
function readLock(lockPath: string): string | undefined {
  try {
    return readFileSync(lockPath, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Remove the lock at `lockPath` if it is the one that holds `contents`. */
function removeLock(lockPath: string, contents: string): void {
  if (readLock(lockPath) === contents) rmSync(lockPath);
}

/** One attempt to create `lockPath` exclusively. Returns what releases it again,
 * or undefined when it already exists; any other failure (missing directory,
 * permissions) propagates. */
function tryCreateLock(lockPath: string): (() => void) | undefined {
  // Before the file is there: a process that ends between creating it and writing it
  // leaves a lock that names nobody.
  const nonce = randomBytes(8).toString("hex");
  const owner = [LOCK_SENTINEL, process.pid, hostname(), nonce, startOf(process.pid), containerOf()];
  const contents = `${owner.join("\n")}\n`;
  let fd: number;
  try {
    fd = openSync(lockPath, "wx"); // "wx": exclusive create, fails if it exists
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") return undefined;
    throw error;
  }
  let held = false;
  try {
    try {
      writeFileSync(fd, contents);
      // The open goes on to make the directory durable, and this lock's name with
      // it. Text still in memory when the power goes would leave an empty lock.
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    held = true;
  } finally {
    // Nobody holds what a failure (a full disk) leaves. Empty or cut short it names
    // nobody, and would refuse every later open, also once there is room again.
    if (!held) rmSync(lockPath, { force: true });
  }
  return () => {
    // Release only OUR lock: if someone force-removed it and locked again, the
    // file holds THEIR nonce.
    try {
      removeLock(lockPath, contents);
    } catch {
      // Out of reach by now: there is nothing we can release.
    }
  };
}

/**
 * Take the lock at `lockPath`. If there is one already, it goes first when `mayGo`
 * says so about what it holds. Returns what releases the lock, or undefined when
 * somebody else has it or is about to.
 *
 * No call deletes a file only if it still is the one that was read, and a lock
 * put aside to be looked at leaves its path free meanwhile: the next opener takes
 * it, and two write. So a lock goes only under another lock, which is named after
 * the nonce of the one to go. Who holds that knows that what it reads is what it
 * deletes: nobody else may remove it, and nobody can create one over it. The lock
 * of a process killed at this goes the same way. Only one it had created and not
 * yet written keeps the next opener out, as at any open.
 */
function takeLock(lockPath: string, mayGo: (owner: LockOwner | undefined | null) => boolean): (() => void) | undefined {
  const release = tryCreateLock(lockPath);
  if (release !== undefined) return release;
  const found = readLock(lockPath);
  if (found !== undefined) {
    const owner = parseLock(found);
    if (!mayGo(owner)) return undefined;
    // An anonymous lock has nothing to name a claim after: only --force gets here
    // with one, at its caller's risk.
    const releaseClaim = owner ? takeLock(claimPathOf(lockPath, owner), mayGo) : () => {};
    if (releaseClaim === undefined) return undefined;
    try {
      removeLock(lockPath, found);
    } finally {
      releaseClaim();
    }
  }
  return tryCreateLock(lockPath);
}

/**
 * Remove a lock file with `--force` semantics: a LibreDB lock is removed
 * unless its holder is VERIFIABLY alive (same host, pid exists); a foreign
 * file is always refused. An unverifiable holder (another host) is removed -
 * that is exactly the case force exists for - with the risk on the caller.
 * The lock is taken over and released, so force cannot delete one that a new
 * writer took after the old one was read. An anonymous lock may be the exception:
 * nothing tells whether its writer is only about to write it. Exported for the
 * CLI, which offers this as its `--force` flag.
 */
export function forceUnlock(path: string): void {
  createFile(path);
  const lockPath = lockPathOf(path);
  const release = takeLock(lockPath, (owner) => {
    if (owner === null) {
      throw new LibreDbError("LOCKED", `refusing to remove ${lockPath}: not a libredb lock file`);
    }
    if (owner && livenessOf(owner) === "alive") {
      throw new LibreDbError("LOCKED", `refusing to remove ${lockPath}: holder (pid ${owner.pid}) is alive`);
    }
    return true;
  });
  release?.();
}

/**
 * What a lock says to whoever wants to write to its database. The next open takes a
 * `stale` one away by itself; at every other one but `free` it is refused, and the
 * state says what to do about it: wait for the holder (`held`), look for it where it
 * runs (`unverifiable`), or see to a file that names no holder (`anonymous`) or is no
 * lock of ours (`foreign`).
 */
export type LockState =
  | { readonly state: "free" | "anonymous" | "foreign" }
  | {
      readonly state: "held" | "stale" | "unverifiable";
      readonly pid: number;
      readonly host: string;
      readonly holder: Liveness;
    };

/**
 * What {@link FileSystem.lock} would find at the database at `path`, by the same
 * rules and without taking, creating or removing anything. For whoever wants to
 * know, not for whoever wants to write: a moment later it can be otherwise.
 */
export function probeLock(path: string): LockState {
  return probeLockAt(lockPathOf(path));
}

function probeLockAt(lockPath: string): LockState {
  const contents = readLock(lockPath);
  if (contents === undefined) return { state: "free" };
  const owner = parseLock(contents);
  if (!owner) return { state: owner === null ? "foreign" : "anonymous" };
  const { pid, host } = owner;
  const holder = livenessOf(owner);
  if (!DEAD.includes(holder)) return { state: holder === "alive" ? "held" : "unverifiable", pid, host, holder };
  // A stale lock goes under another one. Where somebody else has that, or was killed
  // before it was written, it is what keeps the next open out.
  const claim = probeLockAt(claimPathOf(lockPath, owner));
  return claim.state === "free" || claim.state === "stale" ? { state: "stale", pid, host, holder } : claim;
}

/** The file that a compaction of the database at `path` is writing, or that one cut
 * short by a crash has left: its path and its size. Undefined when there is none. */
export function probeRewrite(path: string): { path: string; size: number } | undefined {
  const beside = rewritePathOf(realpath(path));
  const found = statSync(beside, { throwIfNoEntry: false });
  return found && { path: beside, size: found.size };
}

/** Error codes that mean "this platform cannot fsync a directory" (Windows
 * refuses to open one; some filesystems refuse the fsync) — the only failures
 * a directory fsync may silently absorb. ENOENT is included for the caller
 * that probes a path whose directory is already gone. A code outside this set
 * (EIO above all) is a REAL failure: the new directory entry may not be
 * durable, and pretending otherwise would be the exact silence the fsyncgate
 * lesson warns about. */
const DIR_FSYNC_UNSUPPORTED = new Set(["EACCES", "EBADF", "EINVAL", "EISDIR", "ENOENT", "ENOTSUP", "EPERM", "UNKNOWN"]);

/** The syscalls {@link fsyncDirectoryOf} performs, injectable so a test can
 * exercise the failure classification without a faulty real disk. */
interface DirSyncIo {
  openSync(path: string, flags: string): number;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
}

/**
 * Fsync the directory containing `path`, making the file's directory entry
 * durable. POSIX leaves a new entry volatile until the directory itself is
 * fsync'd: without this, a freshly created or compacted database (and every
 * commit in it) can vanish wholesale on power loss. Platforms that cannot fsync a
 * directory are tolerated (see {@link DIR_FSYNC_UNSUPPORTED}); any other
 * failure — an EIO from the disk — propagates, because a database that cannot
 * make its own existence durable must say so rather than carry on. Exported
 * for the tests that pin it.
 */
export function fsyncDirectoryOf(path: string, io: DirSyncIo = { openSync, fsyncSync, closeSync }): void {
  try {
    const dirFd = io.openSync(dirname(path), "r");
    try {
      io.fsyncSync(dirFd);
    } finally {
      io.closeSync(dirFd);
    }
  } catch (error) {
    const code = (error as { code?: string }).code ?? "UNKNOWN";
    if (!DIR_FSYNC_UNSUPPORTED.has(code)) throw error;
  }
}

/**
 * The `length` bytes at `offset` of the file open as `fd`, or as many as there
 * are. Looped, because a single readSync may legally return fewer bytes than
 * asked. Fewer bytes than the file holds would otherwise read as a torn tail and
 * truncate committed data; the kernel treats that as an IO fault. In steps,
 * because Node refuses to read 2 GiB at once, and a single record may be longer.
 * Exported for the read-only adapter and, like its call, for the tests.
 */
export function readAt(
  fd: number,
  offset: number,
  length: number,
  read: (fd: number, out: Uint8Array, filled: number, length: number, offset: number) => number = readSync,
): Uint8Array {
  const out = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const count = read(fd, out, filled, Math.min(length - filled, 2 ** 30), offset + filled);
    if (count === 0) break; // end of file
    filled += count;
  }
  return filled === length ? out : out.subarray(0, filled);
}

/** The {@link WalFile} open as `fd` at `path`, its real one. */
function walFile(fd: number, path: string): WalFile {
  return {
    size() {
      return fstatSync(fd).size;
    },
    read(offset, length) {
      return readAt(fd, offset, length);
    },
    append(bytes) {
      // At the end by its offset, as in the OPFS adapter, and not by append mode: on
      // Windows a file opened in that mode cannot be truncated, so a database whose
      // last record a crash cut short would never open again.
      for (let written = 0; written < bytes.length;) {
        written += writeSync(fd, bytes, written, bytes.length - written, fstatSync(fd).size);
      }
    },
    fsync() {
      fsyncSync(fd);
    },
    truncate(length) {
      ftruncateSync(fd, length);
    },
    close() {
      closeSync(fd);
    },
    rewrite() {
      return startRewrite(fd, path);
    },
  };
}

/** Where the file that is to replace the one at `path`, its real one, is written:
 * beside it, because a rename is a single step only within one file system, and
 * under a name nothing else uses, so that what a crash left there can go. */
function rewritePathOf(path: string): string {
  return `${path}.libredb-compact`;
}

/** Start the file that is to replace the one open as `fd` (see {@link rewritePathOf}).
 * `chown` is a parameter for the tests: it fails when the file is another user's. Its
 * type is written out: `typeof fchownSync` would ask every user for Node's types. */
export function startRewrite(
  fd: number,
  path: string,
  chown: (fd: number, uid: number, gid: number) => void = fchownSync,
): RewriteFile {
  const opened = fstatSync(fd); // the check comes first, so that a refusal deletes nothing
  const found = statSync(path);
  if (found.ino !== opened.ino || found.dev !== opened.dev) {
    throw new Error(`${path} was replaced by another file since it was opened; refusing to overwrite that one`);
  }
  const beside = rewritePathOf(path);
  rmSync(beside, { force: true });
  const freshFd = openSync(beside, "wx+", 0o600);
  let committed = false;
  const fresh: RewriteFile = {
    ...walFile(freshFd, path),
    commit() {
      renameSync(beside, path);
      committed = true; // the path names it now: whatever follows, close() must not delete it
      fsyncDirectoryOf(path);
    },
    close() {
      closeSync(freshFd);
      if (!committed) rmSync(beside);
    },
  };
  try {
    chown(freshFd, opened.uid, opened.gid);
    fchmodSync(freshFd, opened.mode);
    return fresh;
  } catch (error) {
    fresh.close();
    throw error;
  }
}

/** Build the default node:fs-backed {@link FileSystem}. */
export function nodeFileSystem(): FileSystem {
  return {
    open(path) {
      createFile(path);
      const fd = openSync(path, "r+"); // read + write; empties nothing
      try {
        // Its own path, which no link leads astray and no change of the working
        // directory: a rewrite goes there.
        const file = realpath(path);
        // Not only when this call created it: a process killed before it could
        // do this, at a creation or a rewrite, left it to whoever builds on it.
        fsyncDirectoryOf(file);
        return walFile(fd, file);
      } catch (error) {
        closeSync(fd);
        throw error;
      }
    },
    lock(path) {
      createFile(path);
      const lockPath = lockPathOf(path);
      // Only a VERIFIED-dead holder is auto-reclaimed; anything else - foreign
      // bytes, an anonymous lock, an unverifiable host - stays.
      const release = takeLock(lockPath, isStaleLock);
      if (release !== undefined) return release;
      throw new LibreDbError(
        "LOCKED",
        `${path} is locked (${lockPath}); another writer holds it — close it first, or use --force in the CLI`,
      );
    },
  };
}
