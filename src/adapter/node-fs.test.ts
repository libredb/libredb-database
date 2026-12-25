/**
 * node-fs.test.ts — the default node:fs adapter: fd-based IO, directory fsync,
 * and the exclusive open lock.
 *
 * The adapter is an edge (no durability logic of its own), but it carries two
 * platform facts the kernel's guarantees stand on: a created file's directory
 * entry must be fsync'd to be durable, and the `<path>.lock` file is what turns
 * a second writer into a loud LOCKED error. Both are pinned here, alongside the
 * read/append/truncate mechanics the WAL drives.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, expect, spyOn, test } from "bun:test";

import { LibreDbError } from "../core.ts";
import {
  containerOf,
  forceUnlock,
  fsyncDirectoryOf,
  isStaleLock,
  LOCK_SENTINEL,
  nodeFileSystem,
  startOf,
} from "./node-fs.ts";

const dirs: string[] = [];
const tempPath = (name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "libredb-nodefs-"));
  dirs.push(dir);
  return join(dir, name);
};

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

/** A pid above every default Linux pid_max: guaranteed not alive. */
const DEAD_PID = 4194304;
const liveLock = (): string => `${LOCK_SENTINEL}\n${process.pid}\n${hostname()}\nnonce\n`;
const deadLock = (): string => `${LOCK_SENTINEL}\n${DEAD_PID}\n${hostname()}\nnonce\n`;
const otherHostLock = (): string => `${LOCK_SENTINEL}\n${DEAD_PID}\nsome-other-host\nnonce\n`;

// --- file IO mechanics ---

test("read() honors offset and length through the file descriptor", () => {
  const path = tempPath("io");
  const file = nodeFileSystem().open(path);
  file.append(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  expect(file.read(2, 4)).toEqual(new Uint8Array([3, 4, 5, 6]));
  expect(file.size()).toBe(8);
  file.close();
});

test("read() past the end returns only the bytes that exist", () => {
  const path = tempPath("short");
  const file = nodeFileSystem().open(path);
  file.append(new Uint8Array([1, 2, 3]));
  expect(file.read(1, 100)).toEqual(new Uint8Array([2, 3]));
  file.close();
});

test("truncate() shrinks the file through the same descriptor", () => {
  const path = tempPath("trunc");
  const file = nodeFileSystem().open(path);
  file.append(new Uint8Array([1, 2, 3, 4]));
  file.truncate(2);
  file.fsync();
  expect(file.size()).toBe(2);
  expect(file.read(0, 2)).toEqual(new Uint8Array([1, 2]));
  file.close();
  expect(new Uint8Array(readFileSync(path))).toEqual(new Uint8Array([1, 2]));
});

test("fsyncDirectoryOf tolerates a directory that cannot be opened", () => {
  // Platforms without directory fsync (Windows) throw on the open; the helper
  // must swallow that, since directory-entry durability is best-effort there.
  expect(() => fsyncDirectoryOf(join(tmpdir(), "libredb-no-such-dir-xyz", "file"))).not.toThrow();
});

test("fsyncDirectoryOf surfaces real IO failures and absorbs only unsupported-platform codes", () => {
  const fail = (code: string): never => {
    const error = new Error(code) as Error & { code: string };
    error.code = code;
    throw error;
  };
  const io = (fsyncCode: string) => ({
    openSync: () => 42,
    fsyncSync: () => fail(fsyncCode),
    closeSync: () => {},
  });
  // "This platform cannot fsync a directory" codes are tolerated...
  for (const code of ["EINVAL", "ENOTSUP", "EPERM", "EACCES", "EBADF", "EISDIR"]) {
    expect(() => fsyncDirectoryOf("/any/file", io(code))).not.toThrow();
  }
  // ...a real disk failure is not: the new directory entry may not be durable,
  // and silence here would be exactly the fsyncgate mistake.
  expect(() => fsyncDirectoryOf("/any/file", io("EIO"))).toThrow(/EIO/);
  // A codeless throw is treated as unsupported (UNKNOWN), not as a disk fault.
  const codeless = {
    openSync: () => 42,
    fsyncSync: () => {
      throw new Error("no code");
    },
    closeSync: () => {},
  };
  expect(() => fsyncDirectoryOf("/any/file", codeless)).not.toThrow();
});

test("fsyncDirectoryOf fsyncs an existing parent directory without error", () => {
  const path = tempPath("synced");
  writeFileSync(path, "x");
  expect(() => fsyncDirectoryOf(path)).not.toThrow();
});

// --- the exclusive open lock ---

test("lock() creates <path>.lock and the release function removes it", () => {
  const path = tempPath("db");
  const fs = nodeFileSystem();
  const release = fs.lock?.(path) as () => void;
  expect(existsSync(`${path}.lock`)).toBe(true);
  const contents = readFileSync(`${path}.lock`, "utf8");
  expect(contents.startsWith(LOCK_SENTINEL)).toBe(true);
  expect(contents).toContain(String(process.pid));
  release();
  expect(existsSync(`${path}.lock`)).toBe(false);
});

test("a second lock() against a live holder throws LOCKED", () => {
  const path = tempPath("db");
  const fs = nodeFileSystem();
  const release = fs.lock?.(path) as () => void;
  let caught: unknown;
  try {
    fs.lock?.(path);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(LibreDbError);
  expect((caught as LibreDbError).code).toBe("LOCKED");
  release();
});

test("a stale lock (dead pid) is reclaimed and locking proceeds", () => {
  const path = tempPath("db");
  writeFileSync(`${path}.lock`, deadLock());
  const release = nodeFileSystem().lock?.(path) as () => void;
  expect(readFileSync(`${path}.lock`, "utf8")).toContain(String(process.pid));
  release();
});

test("a legacy sentinel-only lock (no owner recorded) is NOT auto-reclaimed", () => {
  // It may belong to a live 0.1.x CLI (that format recorded no pid), or be a
  // concurrent lock() caught between create and write. No liveness info means
  // no automatic stealing; forceUnlock is the explicit escape hatch.
  const path = tempPath("db");
  writeFileSync(`${path}.lock`, `${LOCK_SENTINEL}\n`); // v0.1.x CLI format
  let caught: unknown;
  try {
    nodeFileSystem().lock?.(path);
  } catch (error) {
    caught = error;
  }
  expect((caught as LibreDbError).code).toBe("LOCKED");
  forceUnlock(path);
  expect(existsSync(`${path}.lock`)).toBe(false);
});

test("a sentineled lock with a mangled pid is anonymous, never auto-stale", () => {
  // Corruption that keeps the sentinel line but garbles the owner must not
  // read as a dead holder: pid=NaN would probe as "dead" and let a LIVE
  // holder's lock be auto-reclaimed. Unparseable owner info means no
  // liveness info — locked until --force.
  const path = tempPath("db");
  const lockPath = `${path}.lock`;
  for (const mangled of ["garbage", "-5", "3.14", ""]) {
    writeFileSync(lockPath, `${LOCK_SENTINEL}\n${mangled}\n${hostname()}\nnonce\n`);
    expect(isStaleLock(lockPath)).toBe(false);
  }
  let caught: unknown;
  try {
    nodeFileSystem().lock?.(path);
  } catch (error) {
    caught = error;
  }
  expect((caught as LibreDbError).code).toBe("LOCKED");
  forceUnlock(path); // the explicit escape hatch still works
  expect(existsSync(lockPath)).toBe(false);
});

test("a file that merely starts with the sentinel text is foreign, not a lock", () => {
  const path = tempPath("db");
  writeFileSync(`${path}.lock`, `${LOCK_SENTINEL}smith\ndata\n`); // "libredb-locksmith..."
  let caught: unknown;
  try {
    forceUnlock(path); // must refuse: exact first-line match required
  } catch (error) {
    caught = error;
  }
  expect((caught as LibreDbError).code).toBe("LOCKED");
  expect(readFileSync(`${path}.lock`, "utf8")).toBe(`${LOCK_SENTINEL}smith\ndata\n`);
});

test("a lock held on another host is not reclaimed (liveness unverifiable)", () => {
  const path = tempPath("db");
  writeFileSync(`${path}.lock`, otherHostLock());
  let caught: unknown;
  try {
    nodeFileSystem().lock?.(path);
  } catch (error) {
    caught = error;
  }
  expect((caught as LibreDbError).code).toBe("LOCKED");
  expect(existsSync(`${path}.lock`)).toBe(true);
});

test("a foreign file named <path>.lock is never treated as a stale lock", () => {
  const path = tempPath("db");
  writeFileSync(`${path}.lock`, "user data that merely shares the name");
  let caught: unknown;
  try {
    nodeFileSystem().lock?.(path);
  } catch (error) {
    caught = error;
  }
  expect((caught as LibreDbError).code).toBe("LOCKED");
  expect(readFileSync(`${path}.lock`, "utf8")).toBe("user data that merely shares the name");
});

test("a non-EEXIST failure creating the lock surfaces unchanged (not LOCKED)", () => {
  const bogus = join(tmpdir(), "libredb-no-such-dir-xyz", "db");
  let caught: unknown;
  try {
    nodeFileSystem().lock?.(bogus);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as { code?: string }).code).toBe("ENOENT");
});

test("a lock that turns out live at claim time (the reclaim race) is put back and refused", () => {
  // The race the double-check exists for: the holder looks dead at the
  // isStaleLock pre-check but is alive when the claimed bytes are re-judged
  // (in reality: a new writer's lock slid in between the two). Simulated
  // deterministically by desyncing the two liveness probes.
  const path = tempPath("db");
  const lockPath = `${path}.lock`;
  const contents = deadLock();
  writeFileSync(lockPath, contents);
  let probes = 0;
  const killSpy = spyOn(process, "kill").mockImplementation(() => {
    probes++;
    if (probes === 1) {
      const dead = new Error("ESRCH") as Error & { code: string };
      dead.code = "ESRCH";
      throw dead; // pre-check: verifiably dead
    }
    return true; // claim re-check: alive after all
  });
  try {
    let caught: unknown;
    try {
      nodeFileSystem().lock?.(path);
    } catch (error) {
      caught = error;
    }
    expect((caught as LibreDbError).code).toBe("LOCKED");
    // The refused lock was renamed back exactly as it was.
    expect(readFileSync(lockPath, "utf8")).toBe(contents);
    expect(probes).toBe(2);
  } finally {
    killSpy.mockRestore();
  }
});

test("a lock that cannot be claimed is left in place and the failure surfaces unchanged", () => {
  // The claim renames the lock to a longer path. With a lock path this close to the system's limit
  // that rename fails for every user; a permission error would not fail under root.
  const limit = process.platform === "darwin" ? 1024 : 4096; // PATH_MAX, its terminating zero included
  const room = limit - "/d.lock".length - 1;
  let dir = dirname(tempPath("d"));
  while (dir.length + 1 < room) dir = join(dir, "d".repeat(Math.min(200, room - dir.length - 1)));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "d");
  const lockPath = `${path}.lock`;
  writeFileSync(lockPath, deadLock());
  let caught: unknown;
  try {
    forceUnlock(path);
  } catch (error) {
    caught = error;
  }
  expect((caught as { code?: string }).code).toBe("ENAMETOOLONG");
  expect(readFileSync(lockPath, "utf8")).toBe(deadLock());
});

test("release() does not delete a lock someone else re-acquired after a force", () => {
  const path = tempPath("db");
  const fs = nodeFileSystem();
  const release = fs.lock?.(path) as () => void;
  // Simulate: our lock was force-removed and another writer locked the file.
  const theirs = `${LOCK_SENTINEL}\n${DEAD_PID}\n${hostname()}\ntheir-nonce\n`;
  writeFileSync(`${path}.lock`, theirs);
  release(); // must notice the nonce mismatch and leave their lock alone
  expect(readFileSync(`${path}.lock`, "utf8")).toBe(theirs);
});

test("release() removes the lock of a database whose name is as long as a lock allows", () => {
  // 250 + ".lock" is the 255-byte limit of a file name. The claim aside must fit too: when it did not, release()
  // failed without a word and the database stayed locked for the life of the process.
  const path = tempPath("d".repeat(250));
  const fs = nodeFileSystem();
  for (let open = 0; open < 2; open++) {
    const release = fs.lock?.(path) as () => void;
    expect(existsSync(`${path}.lock`)).toBe(true);
    release();
    expect(existsSync(`${path}.lock`)).toBe(false);
  }
});

test("release() tolerates the lock file already being gone", () => {
  const path = tempPath("db");
  const release = nodeFileSystem().lock?.(path) as () => void;
  rmSync(`${path}.lock`);
  expect(() => release()).not.toThrow();
});

// --- staleness rules, pinned directly ---

test("isStaleLock: a vanished lock file counts as stale (retryable)", () => {
  expect(isStaleLock(join(tmpdir(), "libredb-vanished-xyz.lock"))).toBe(true);
});

test("isStaleLock: ONLY a verifiably dead holder is stale", () => {
  const path = tempPath("db");
  const lockPath = `${path}.lock`;
  writeFileSync(lockPath, deadLock());
  expect(isStaleLock(lockPath)).toBe(true); // same host, pid verifiably gone
  // Everything without verified death is non-stale: anonymity carries no
  // liveness info (and could be a concurrent create-then-write in flight).
  writeFileSync(lockPath, "");
  expect(isStaleLock(lockPath)).toBe(false);
  writeFileSync(lockPath, `${LOCK_SENTINEL}\n`);
  expect(isStaleLock(lockPath)).toBe(false);
  writeFileSync(lockPath, liveLock());
  expect(isStaleLock(lockPath)).toBe(false);
  writeFileSync(lockPath, otherHostLock());
  expect(isStaleLock(lockPath)).toBe(false);
  writeFileSync(lockPath, "not a lock at all");
  expect(isStaleLock(lockPath)).toBe(false);
});

// --- a pid names a process only within one container and one run ---

/** The lock this process takes, read back from a real lock() call: the format as written, not as retyped here. */
function ownLock(): string {
  const path = tempPath("own");
  const release = nodeFileSystem().lock?.(path) as () => void;
  const contents = readFileSync(`${path}.lock`, "utf8");
  release();
  return contents;
}

/** `ownLock()` with one line replaced, as another holder would have written it. */
function lockWith(line: number, value: string): string {
  const lines = ownLock().split("\n");
  lines[line] = value;
  return lines.join("\n");
}
const PID = 1;
const STARTED = 4;
const CONTAINER = 5;

// Linux tells when a process started and which container it runs in; elsewhere both lines are empty and the pid
// alone decides, as it did before they existed.
const onLinux = test.if(existsSync("/proc/self/stat"));

onLinux("a lock an earlier process with our own pid left is reclaimed", () => {
  // A container restarts with the same host name and hands out the same pids, so after a SIGKILL the leftover lock
  // names the very process that finds it. That process did not take it: its start time says so.
  const path = tempPath("db");
  writeFileSync(`${path}.lock`, lockWith(STARTED, "an-earlier-boot 1"));
  const release = nodeFileSystem().lock?.(path) as () => void;
  expect(readFileSync(`${path}.lock`, "utf8")).not.toContain("an-earlier-boot");
  release();
  expect(existsSync(`${path}.lock`)).toBe(false);
});

onLinux("a lock whose pid now belongs to an unrelated process is reclaimed", () => {
  // Pid 1 always runs and is never the holder here: a reused pid is not a live holder.
  const path = tempPath("db");
  const lines = lockWith(STARTED, "an-earlier-boot 1").split("\n");
  lines[PID] = "1";
  writeFileSync(`${path}.lock`, lines.join("\n"));
  expect(isStaleLock(`${path}.lock`)).toBe(true);
});

onLinux("a holder in another container is never judged by its pid", () => {
  // Two containers on the host's network share its host name, and each has its own pid 1: neither "no such pid" nor
  // "started at another time" says anything about a process this container cannot see.
  const path = tempPath("db");
  const elsewhere = lockWith(CONTAINER, "/var/lib/docker/containers/another/hostname").split("\n");
  elsewhere[STARTED] = "an-earlier-boot 1";
  for (const pid of [String(process.pid), String(DEAD_PID)]) {
    elsewhere[PID] = pid;
    writeFileSync(`${path}.lock`, elsewhere.join("\n"));
    let caught: unknown;
    try {
      nodeFileSystem().lock?.(path);
    } catch (error) {
      caught = error;
    }
    expect((caught as LibreDbError).code).toBe("LOCKED");
  }
  forceUnlock(path); // the explicit escape hatch for a holder nobody here can probe
  expect(existsSync(`${path}.lock`)).toBe(false);
});

test("containerOf() reads the container's id from its /etc/hostname mount, and nothing outside one", () => {
  // Two lines as Docker mounts them, ids shortened: the same path after a restart, another one per container.
  const inDocker = [
    "843 790 0:71 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
    "856 790 259:10 /var/lib/docker/containers/c014ee81/hostname /etc/hostname rw,relatime - ext4 /dev/nvme0n1p10 rw",
    "",
  ].join("\n");
  expect(containerOf(inDocker)).toBe("/var/lib/docker/containers/c014ee81/hostname");
  expect(containerOf("22 1 259:8 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p8 rw\n")).toBe("");
  expect(containerOf("")).toBe(""); // no /proc: macOS, Windows
});

test("startOf() counts fields past a command name that holds spaces and parentheses", () => {
  const after = Array.from({ length: 49 }, (_, i) => String(i + 3)); // field n holds the number n
  expect(startOf(7, `7 (a b) (c) ${after.join(" ")}`)).toEndWith(" 22");
  expect(startOf(7, "")).toBe("");
});

test("our own live lock is not stale, however it was read", () => {
  const path = tempPath("db");
  writeFileSync(`${path}.lock`, ownLock());
  expect(isStaleLock(`${path}.lock`)).toBe(false);
});

// --- forceUnlock: the CLI's --force ---

test("forceUnlock removes dead-holder and unverifiable locks, refuses live and foreign ones", () => {
  const path = tempPath("db");
  const lockPath = `${path}.lock`;

  forceUnlock(path); // no lock at all: a quiet no-op

  writeFileSync(lockPath, deadLock());
  forceUnlock(path);
  expect(existsSync(lockPath)).toBe(false);

  writeFileSync(lockPath, otherHostLock());
  forceUnlock(path); // unverifiable holder: force takes it, risk on the caller
  expect(existsSync(lockPath)).toBe(false);

  writeFileSync(lockPath, liveLock());
  let live: unknown;
  try {
    forceUnlock(path);
  } catch (error) {
    live = error;
  }
  expect((live as LibreDbError).code).toBe("LOCKED");
  expect(existsSync(lockPath)).toBe(true);

  writeFileSync(lockPath, "the user's own bytes");
  let foreign: unknown;
  try {
    forceUnlock(path);
  } catch (error) {
    foreign = error;
  }
  expect((foreign as LibreDbError).code).toBe("LOCKED");
  expect(readFileSync(lockPath, "utf8")).toBe("the user's own bytes");
});
