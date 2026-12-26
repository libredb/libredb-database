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
 * Everything runs on one file descriptor opened in append mode: positional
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
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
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
 * while the system opens the one beside what the link leads to. */
const realpath = realpathSync.native;

/** The text of a Linux /proc file, or "" where there is none to read: another
 * platform, or the entry of a process that is gone. */
function readProc(file: string): string {
  try {
    return readFileSync(`/proc/${file}`, "utf8");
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
  if (stat === "") return "";
  // Field 2 is the command name in parentheses and may itself hold spaces and
  // parentheses, so count from the LAST one: the start is field 22, 20th after.
  const tick = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  return `${readProc("sys/kernel/random/boot_id").trim()} ${tick}`;
}

/** Stands for a container {@link containerOf} has no name for. No other process
 * has this one, so none takes itself to be in the same container. */
const UNNAMED = randomBytes(8).toString("hex");

/**
 * The container this process runs in, by a name it keeps when it is restarted
 * and that no container beside it has; "" outside a container. The id a runtime
 * mounts as /etc/hostname is not such a name: the containers of a pod share that
 * file, and so do two that share a network, each with its own pid 1.
 *
 *   - Kubernetes makes a new container at every restart, but puts it in the same
 *     place in the same pod, one at a time. The kubelet keeps the termination
 *     log under that place: the pod's uid and the container's name.
 *   - Docker starts the same container again, and with it the directory of its
 *     root's overlay that takes its writes.
 *
 * Exported, like its input, for the tests.
 */
export function containerOf(mountinfo: string = readProc("self/mountinfo")): string {
  // A line's 4th field is the mounted file's own path, its 5th where it appears,
  // and the options of its file system come last.
  if (!/ \/etc\/hostname /.test(mountinfo)) return "";
  const name =
    /\/(pods\/[^/ ]+\/containers\/[^/ ]+)\/[^/ ]+ \/dev\/termination-log /.exec(mountinfo) ??
    /^(?:\S+ ){4}\/ .*[ ,]upperdir=([^, ]+)/m.exec(mountinfo);
  return name?.[1] ?? UNNAMED;
}

/** Parse a lock file's contents. Returns undefined for an empty file or a
 * legacy sentinel-only lock (both are LibreDB artifacts with no liveness info)
 * and throws nothing — a FOREIGN file returns null. The sentinel test is an
 * EXACT first-line match: a file that merely begins with the sentinel text
 * ("libredb-locksmith...") is foreign, not ours. */
function parseLock(contents: string): LockOwner | undefined | null {
  if (contents === "") return undefined; // a create interrupted before the write
  const [first, pid, host, nonce, started = "", container] = contents.split("\n");
  if (first !== LOCK_SENTINEL) return null; // not ours
  if (pid === undefined || host === undefined || nonce === undefined || nonce === "") {
    return undefined; // sentinel-only legacy lock: ours, but anonymous
  }
  // The pid must be a real process id. A sentineled-but-mangled lock (partial
  // overwrite, corruption) would otherwise carry pid=NaN, which the liveness
  // probe reads as "dead" — and a LIVE holder's lock would be auto-reclaimed.
  // Unparseable owner info downgrades to anonymous: never auto-stale.
  const parsedPid = Number(pid);
  if (!Number.isInteger(parsedPid) || parsedPid <= 0) return undefined;
  return { pid: parsedPid, host, nonce, started, container };
}

/** Can the process behind `owner` be probed from HERE, and is it alive?
 * "verified dead" means same host, same container, and either signal-0 says the
 * pid is gone or the pid now belongs to a process that started at another time;
 * a holder on another host, or in another container, whose pids are numbered
 * apart from ours, is never verifiable either way. */
function livenessOf(owner: LockOwner): "alive" | "dead" | "unverifiable" {
  if (owner.host !== hostname()) return "unverifiable";
  if (owner.container !== undefined && owner.container !== containerOf()) return "unverifiable";
  try {
    process.kill(owner.pid, 0); // signal 0: existence probe, no signal sent
  } catch (error) {
    // ESRCH: no such process (dead). EPERM: exists but not ours.
    if ((error as { code?: string }).code !== "EPERM") return "dead";
  }
  const started = startOf(owner.pid);
  if (owner.started !== "" && started !== "" && owner.started !== started) return "dead";
  return "alive";
}

/**
 * Is the lock at `lockPath` stale — held by a LibreDB process that VERIFIABLY
 * no longer exists? Everything short of verified-dead is non-stale on purpose:
 * a foreign file is not a lock to steal; a holder on another host cannot be
 * probed and might be running; an anonymous lock (empty, or the sentinel-only
 * v0.1.x format) carries no liveness info — it may even be a concurrent
 * lock() between its exclusive create and its sentinel write, so auto-
 * reclaiming it could admit two live writers. A read failure other than
 * ENOENT (permissions, IO) is a real problem to surface, not staleness.
 * `--force` (see {@link forceUnlock}) is the explicit escape hatch for the
 * unverifiable cases, with the risk on the human who invoked it.
 */
export function isStaleLock(lockPath: string): boolean {
  let contents: string;
  try {
    contents = readFileSync(lockPath, "utf8");
  } catch (error) {
    // ENOENT: it vanished between the failed create and this read — retry.
    return (error as { code?: string }).code === "ENOENT";
  }
  const owner = parseLock(contents);
  if (owner === null || owner === undefined) return false;
  return livenessOf(owner) === "dead";
}

/**
 * The lock file of the database at `path`: beside the file itself and named
 * after it, also when `path` is a symbolic link. Named after the link, it would
 * let a writer in by each path. Where a link leads is for the system to say, so
 * a file that is not there yet is created first: empty, it is a new database.
 */
function lockPathOf(path: string): string {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return `${path}.lock`;
  closeSync(openSync(path, "a+"));
  return `${realpath(path)}.lock`;
}

/** One attempt to create `lockPath` exclusively. Returns false when it already
 * exists; any other failure (missing directory, permissions) propagates. */
function tryCreateLock(lockPath: string, contents: string): boolean {
  let fd: number;
  try {
    fd = openSync(lockPath, "wx"); // "wx": exclusive create, fails if it exists
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") throw error;
    return false;
  }
  let written = 0;
  const bytes = Buffer.from(contents, "utf8");
  try {
    // Loop: writeSync may legally write fewer bytes than asked, and a partial
    // sentinel would read as an anonymous stray instead of this holder's lock.
    while (written < bytes.length) written += writeSync(fd, bytes, written);
  } finally {
    closeSync(fd);
    // So would what a write that fails (a full disk) leaves: nobody holds it, and
    // it would refuse every later open, also once there is room again.
    if (written < bytes.length) rmSync(lockPath, { force: true });
  }
  return true;
}

/**
 * Atomically claim `lockPath` for removal by renaming it aside, then judge the
 * CLAIMED file's contents with `verdict`. Rename is the atomicity primitive:
 * of N racers, exactly one wins the rename (the rest see ENOENT and report
 * "gone") — so check-then-delete can never remove a lock a NEW writer created
 * between the check and the delete. If `verdict` refuses, the file is renamed
 * back so the refused lock keeps protecting its holder.
 *
 * Returns "removed" | "gone" (nothing to claim) | never (verdict threw).
 */
function claimAndRemoveLock(lockPath: string, verdict: (contents: string) => void): "removed" | "gone" {
  // Beside the lock but not named after it: a suffix would push the name of a
  // long-named database's lock past the file system's limit, and the rename fail.
  const claimed = join(dirname(lockPath), `.libredb-claim-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    renameSync(lockPath, claimed);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return "gone"; // another racer won
    throw error;
  }
  let contents: string;
  try {
    contents = readFileSync(claimed, "utf8");
    verdict(contents);
  } catch (error) {
    // Refused (or unreadable): put the lock back where it was so its holder
    // stays protected, then surface the refusal.
    renameSync(claimed, lockPath);
    throw error;
  }
  rmSync(claimed, { force: true });
  return "removed";
}

/**
 * Remove a lock file with `--force` semantics: a LibreDB lock is removed
 * unless its holder is VERIFIABLY alive (same host, pid exists); a foreign
 * file is always refused. An unverifiable holder (another host) is removed —
 * that is exactly the case force exists for — with the risk on the caller.
 * The claim is atomic (rename-aside), so force can never delete a lock a new
 * writer acquired after the stale one was observed. Exported for the CLI,
 * which offers this as its `--force` flag.
 */
export function forceUnlock(path: string): void {
  const lockPath = lockPathOf(path);
  if (!existsSync(lockPath)) return; // nothing to remove
  claimAndRemoveLock(lockPath, (contents) => {
    const owner = parseLock(contents);
    if (owner === null) {
      throw new LibreDbError("LOCKED", `refusing to remove ${lockPath}: not a libredb lock file`);
    }
    if (owner !== undefined && livenessOf(owner) === "alive") {
      throw new LibreDbError("LOCKED", `refusing to remove ${lockPath}: holder (pid ${owner.pid}) is alive`);
    }
  });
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

/** The {@link WalFile} open as `fd` at `path`, its real one. */
function walFile(fd: number, path: string): WalFile {
  return {
    size() {
      return fstatSync(fd).size;
    },
    read(offset, length) {
      // Positional reads on the WAL's own descriptor, looped because a
      // single readSync may legally return fewer bytes than asked. Fewer
      // bytes than the file holds would otherwise read as a torn tail and
      // truncate committed data; the kernel treats that as an IO fault.
      const out = new Uint8Array(length);
      let filled = 0;
      while (filled < length) {
        const count = readSync(fd, out, filled, length - filled, offset + filled);
        if (count === 0) break; // end of file
        filled += count;
      }
      return filled === length ? out : out.subarray(0, filled);
    },
    append(bytes) {
      for (let written = 0; written < bytes.length;) {
        written += writeSync(fd, bytes, written);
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

/**
 * Start the file that is to replace the one open as `fd`. It is written beside
 * that one, because a rename is a single step only within one file system, and
 * under a name nothing else uses, so that what a crash left there can go.
 */
function startRewrite(fd: number, path: string): RewriteFile {
  const beside = `${path}.libredb-compact`;
  rmSync(beside, { force: true });
  const freshFd = openSync(beside, "ax+", 0o600);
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
    const opened = fstatSync(fd);
    const found = statSync(path);
    if (found.ino !== opened.ino || found.dev !== opened.dev) {
      throw new Error(`${path} was replaced by another file since it was opened; refusing to overwrite that one`);
    }
    fchownSync(freshFd, opened.uid, opened.gid);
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
      const fd = openSync(path, "a+"); // read + append-only writes; creates if missing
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
      const lockPath = lockPathOf(path);
      const nonce = randomBytes(8).toString("hex");
      const owner = [LOCK_SENTINEL, process.pid, hostname(), nonce, startOf(process.pid), containerOf()];
      const contents = `${owner.join("\n")}\n`;
      // Two attempts: the second runs only after a stale lock (a crashed
      // holder's leftover) was reclaimed. A live holder never yields.
      for (let attempt = 0; attempt < 2; attempt++) {
        if (tryCreateLock(lockPath, contents)) {
          return () => {
            // Release only OUR lock — atomically. If someone force-removed it
            // and locked again, the claimed contents carry THEIR nonce; the
            // verdict throws, the rename puts their lock back, and we leave it
            // alone (a plain check-then-delete would race a fresh acquire).
            try {
              claimAndRemoveLock(lockPath, (c) => {
                if (parseLock(c)?.nonce !== nonce) throw new Error("not ours");
              });
            } catch {
              // Not ours or already gone: either way there is nothing to release.
            }
          };
        }
        if (!isStaleLock(lockPath)) break;
        // Reclaim the stale lock ATOMICALLY: rename-aside means that of N
        // processes racing this reclaim, exactly one removes the stale file —
        // the losers see it gone and retry the exclusive create, where again
        // exactly one wins. Two concurrent writers can never both acquire.
        // The verdict re-checks staleness on the claimed bytes: if a NEW
        // writer's lock slid in between the check and the claim, it is put
        // back untouched.
        try {
          // "removed" (we reclaimed it) and "gone" (another racer did) call
          // for the same next step: retry the exclusive create, where exactly
          // one contender wins. Only a refusal breaks out as locked.
          claimAndRemoveLock(lockPath, (c) => {
            const owner = parseLock(c);
            // Only a VERIFIED-dead holder is auto-reclaimed; anything else —
            // foreign bytes, an anonymous lock, an unverifiable host — stays.
            if (owner === null || owner === undefined) throw new Error("not verifiably stale");
            if (livenessOf(owner) !== "dead") throw new Error("holder not verifiably dead");
          });
        } catch {
          break; // the lock is not verifiably stale after all: locked
        }
      }
      throw new LibreDbError(
        "LOCKED",
        `${path} is locked (${lockPath}); another writer holds it — close it first, or use --force in the CLI`,
      );
    },
  };
}
