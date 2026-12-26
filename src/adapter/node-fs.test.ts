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
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, expect, spyOn, test } from "bun:test";

import { LibreDbError, type RewriteFile, type WalFile } from "../core.ts";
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

/** Run `script`, an async function's body that has the adapter as `adapter`, in a process of its own, and return what it
 * printed: for what no test may do to the process all of them share, and for what could go on for ever. */
const inChild = (script: string, ...args: string[]): string => {
  const load = `const adapter = await import(${JSON.stringify(join(import.meta.dir, "node-fs.ts"))});`;
  const run = `(async (args) => { ${script.replace("LOAD;", load)} })(process.argv.slice(1))`;
  const child = Bun.spawnSync([process.execPath, "-e", run, ...args], { timeout: 4_000, killSignal: "SIGKILL" });
  expect(child.stderr.toString()).toBe("");
  expect(child.exitedDueToTimeout).toBeFalsy();
  return child.stdout.toString().trim();
};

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

test("every open makes the file's directory entry durable, not only the one that creates the file", () => {
  // Whoever created the file, or put a compacted one in its place, may have been killed before it could. A link's own
  // directory is not the one that names the file.
  const path = tempPath("db");
  mkdirSync(join(dirname(path), "links"));
  symlinkSync("../db", join(dirname(path), "links", "link"));
  const directories = inChild(
    `const fs = { ...await import("node:fs") };
     const opened = new Map();
     const synced = [];
     const openSync = (path, ...how) => { const fd = fs.openSync(path, ...how); opened.set(fd, path); return fd; };
     const fsyncSync = (fd) => { synced.push(opened.get(fd)); fs.fsyncSync(fd); };
     (await import("bun:test")).mock.module("node:fs", () => ({ ...fs, default: fs, openSync, fsyncSync }));
     LOAD;
     for (const path of args) adapter.nodeFileSystem().open(path).close();
     console.log(synced.join("\\n"));`,
    path,
    path,
    join(dirname(path), "links", "link"),
  );
  expect(directories.split("\n")).toEqual(Array(3).fill(realpathSync(dirname(path))));
});

test.if(existsSync("/proc/self/fd"))("an open that fails after the file was opened closes it again", () => {
  // The system follows the link, and the path the file then has is longer than any call takes.
  const link = tempPath("link");
  const half = Array(11).fill("d".repeat(200)).join("/");
  const cwd = process.cwd();
  try {
    for (const step of [dirname(link), half]) {
      process.chdir(step);
      mkdirSync(half, { recursive: true });
    }
  } finally {
    process.chdir(cwd);
  }
  symlinkSync(join(half, "link"), link);
  symlinkSync(join(half, "db"), join(dirname(link), half, "link"));
  const before = readdirSync("/proc/self/fd").length;
  expect(() => nodeFileSystem().open(link)).toThrow(/ENAMETOOLONG/);
  expect(readdirSync("/proc/self/fd").length).toBe(before);
});

// --- replacing the file (compaction) ---

const bytes = (contents: string): Uint8Array => new TextEncoder().encode(contents);
const rewrite = (file: WalFile): RewriteFile => (file.rewrite as () => RewriteFile)();

/** Go through a whole replacement the way the kernel does. */
const replaceWith = (file: WalFile, contents: string): RewriteFile => {
  const fresh = rewrite(file);
  fresh.append(bytes(contents));
  fresh.fsync();
  file.close();
  fresh.commit();
  return fresh;
};

test("commit() puts the new file at the path with the old one's permissions, and leaves nothing beside it", () => {
  for (const mode of [0o600, 0o666]) {
    const path = tempPath("db");
    const file = nodeFileSystem().open(path);
    chmodSync(path, mode);
    file.append(bytes("old contents"));
    const fresh = rewrite(file);
    fresh.append(bytes("new"));
    fresh.fsync();
    expect(readFileSync(path, "utf8")).toBe("old contents"); // untouched until commit()
    file.close();
    fresh.commit();
    fresh.append(bytes(", and on")); // the handle is the file's from here on
    expect(fresh.read(0, 100)).toEqual(bytes("new, and on"));
    replaceWith(fresh, "newer").close(); // and can be replaced in its turn
    expect(readFileSync(path, "utf8")).toBe("newer");
    expect(statSync(path).mode & 0o777).toBe(mode);
    expect(readdirSync(dirname(path))).toEqual(["db"]);
  }
});

test("closing a rewrite before commit() discards it and leaves the file as it is", () => {
  const path = tempPath("db");
  const file = nodeFileSystem().open(path);
  file.append(bytes("old contents"));
  const fresh = rewrite(file);
  fresh.append(bytes("half of a ne"));
  fresh.close();
  file.append(bytes(", and on"));
  file.close();
  expect(readFileSync(path, "utf8")).toBe("old contents, and on");
  expect(readdirSync(dirname(path))).toEqual(["db"]);
});

test("what a crash left of an earlier rewrite is not carried into the next one", () => {
  const path = tempPath("db");
  const file = nodeFileSystem().open(path);
  rewrite(file).append(bytes("half of a ne")); // never closed, as when the process is killed
  expect(readdirSync(dirname(path)).sort()).toEqual(["db", "db.libredb-compact"]);
  replaceWith(file, "new").close();
  expect(readFileSync(path, "utf8")).toBe("new");
  expect(readdirSync(dirname(path))).toEqual(["db"]);
});

test("a file opened through a symbolic link is replaced where it lies, and the link stays", () => {
  const path = tempPath("db");
  const link = join(dirname(path), "link");
  writeFileSync(path, "old contents");
  symlinkSync("db", link);
  replaceWith(nodeFileSystem().open(link), "new").close();
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readFileSync(path, "utf8")).toBe("new");
});

test("a relative path means the file it named when it was opened, not where the process is by now", () => {
  const [here, there] = [tempPath("db"), tempPath("db")];
  writeFileSync(here, "ours");
  writeFileSync(there, "another database");
  const cwd = process.cwd();
  try {
    process.chdir(dirname(here));
    const file = nodeFileSystem().open("db");
    process.chdir(dirname(there));
    replaceWith(file, "ours, new").close();
  } finally {
    process.chdir(cwd);
  }
  expect(readFileSync(here, "utf8")).toBe("ours, new");
  expect(readFileSync(there, "utf8")).toBe("another database");
});

test("a file put in the opened one's place meanwhile is not ours to replace", () => {
  // What a restored backup or a sync tool does: rename another file over a live database.
  const path = tempPath("db");
  const file = nodeFileSystem().open(path);
  const restored = join(dirname(path), "restored");
  writeFileSync(restored, "a backup somebody restored");
  renameSync(restored, path);
  expect(() => rewrite(file)).toThrow(/replaced/);
  expect(readFileSync(path, "utf8")).toBe("a backup somebody restored");
  expect(readdirSync(dirname(path))).toEqual(["db"]);
  file.close();
});

test("a commit() that fails leaves what is at the path, and close() still discards the new file", () => {
  const path = tempPath("db");
  const file = nodeFileSystem().open(path);
  const fresh = rewrite(file);
  file.close();
  rmSync(path);
  mkdirSync(path); // a file cannot be renamed over a directory
  expect(() => fresh.commit()).toThrow();
  fresh.close();
  expect(statSync(path).isDirectory()).toBe(true);
  expect(readdirSync(dirname(path))).toEqual(["db"]);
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

test("a database and a symbolic link to it take one lock, beside the file", () => {
  const path = tempPath("db");
  const link = join(dirname(path), "link");
  writeFileSync(path, "");
  symlinkSync("db", link);
  for (const [first, second] of [[path, link] as const, [link, path] as const]) {
    const release = nodeFileSystem().lock?.(first) as () => void;
    expect(readdirSync(dirname(path)).sort()).toEqual(["db", "db.lock", "link"]);
    expect(() => nodeFileSystem().lock?.(second)).toThrow(/is locked/);
    release();
    expect(readdirSync(dirname(path)).sort()).toEqual(["db", "link"]);
  }
});

test("links to a database that is not there yet take the lock it will have", () => {
  // As an operator prepares a volume: the link first, and the database at its first open.
  const path = tempPath("new.libredb");
  const dir = dirname(path);
  mkdirSync(join(dir, "volume"));
  symlinkSync("volume", join(dir, "mount"));
  symlinkSync("../new.libredb", join(dir, "volume", "inner"));
  symlinkSync(join(dir, "mount", "inner"), join(dir, "outer"));
  const release = nodeFileSystem().lock?.(join(dir, "outer")) as () => void;
  expect(existsSync(`${path}.lock`)).toBe(true);
  nodeFileSystem().open(join(dir, "outer")).close();
  expect(existsSync(path)).toBe(true);
  expect(() => nodeFileSystem().lock?.(path)).toThrow(/is locked/);
  release();
  expect(readdirSync(dir).sort()).toEqual(["mount", "new.libredb", "outer", "volume"]);
});

test("links that lead in a circle are refused with the platform's own error", () => {
  const path = tempPath("a");
  symlinkSync("b", path);
  symlinkSync("a", join(dirname(path), "b"));
  let caught: unknown;
  try {
    nodeFileSystem().lock?.(path);
  } catch (error) {
    caught = error;
  }
  expect((caught as { code?: string }).code).toBe("ELOOP");
  expect(readdirSync(dirname(path)).sort()).toEqual(["a", "b"]);
});

test("a link that leads back to itself through a directory that is not there is refused as the system refuses it", () => {
  // The system looks for `missing` and stops. Taken as text, `missing/..` is nothing at all and the link its own target.
  const path = tempPath("link");
  symlinkSync("missing/../link", path);
  const code = inChild(
    `LOAD;
     for (const step of ["lock", "open"])
       try { adapter.nodeFileSystem()[step](args[0]); } catch (error) { console.log(error.code); }`,
    path,
  );
  expect(code.split("\n")).toEqual(["ENOENT", "ENOENT"]);
  expect(readdirSync(dirname(path))).toEqual(["link"]);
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

test("a lock that cannot be written, as on a full disk, leaves no file to refuse the next open", () => {
  // A child that may not write to any file creates the lock and fails to fill it: what a full disk does, but on
  // every disk and for every user.
  const path = tempPath("db");
  const attempt = `require(${JSON.stringify(join(import.meta.dir, "node-fs.ts"))}).nodeFileSystem().lock(process.argv[1])`;
  const child = Bun.spawnSync(["sh", "-c", 'ulimit -f 0; exec "$@"', "sh", process.execPath, "-e", attempt, path]);
  expect(child.stderr.toString()).toContain("EFBIG");
  expect(existsSync(`${path}.lock`)).toBe(false);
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
  // Two containers on the host's network, or in one pod, share a host name, and each has its own pid 1: neither "no such
  // pid" nor "started at another time" says anything about a process this container cannot see.
  const path = tempPath("db");
  const elsewhere = lockWith(CONTAINER, "/snapshots/80805/fs").split("\n");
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

/** /proc/self/mountinfo as a container has it, ids shortened: its root, with the overlay directory its writes go to, and
 * what the runtime mounts into it. */
const mountinfo = (layer: string, ...mounted: string[]): string =>
  [
    `6395 6331 0:113 / / rw,relatime - overlay overlay rw,lowerdir=/snapshots/7/fs:/snapshots/6/fs${layer},nouserxattr`,
    "6396 6395 0:71 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
    ...mounted.map((mount) => `6404 6395 259:7 ${mount} rw,relatime - ext4 /dev/nvme0n1p7 rw`),
    "",
  ].join("\n");

test("containerOf() tells a container from the one that shares its network", () => {
  // As Docker mounts them. Both have the first one's host name and its file.
  const hostname = "/var/lib/docker/containers/614590b6/hostname /etc/hostname";
  const first = containerOf(mountinfo(",upperdir=/snapshots/80803/fs,workdir=/snapshots/80803/work", hostname));
  const beside = containerOf(mountinfo(",upperdir=/snapshots/80805/fs,workdir=/snapshots/80805/work", hostname));
  expect(first).toBe("/snapshots/80803/fs");
  expect(beside).toBe("/snapshots/80805/fs");
});

test("containerOf() knows a container in a Kubernetes pod by its place there, whatever is made anew with it", () => {
  // A container that is started again has another layer, and after the node went down another sandbox as well.
  const inPod = (name: string, run: number): string =>
    containerOf(
      mountinfo(
        `,upperdir=/snapshots/${run}/fs,workdir=/snapshots/${run}/work`,
        `/k3s/sandboxes/${run}/hostname /etc/hostname`,
        `/kubelet/pods/359048b2-5366/containers/${name}/a0f2472${run} /dev/termination-log`,
      ),
    );
  expect(inPod("studio", 1)).toBe("pods/359048b2-5366/containers/studio");
  expect(inPod("studio", 2)).toBe(inPod("studio", 1));
  expect(inPod("backup", 1)).not.toBe(inPod("studio", 1));
});

test("containerOf() gives a container it has no name for one that no other process gives it", () => {
  const unnamed = mountinfo("", "/containers/614590b6/hostname /etc/hostname");
  const name = containerOf(unnamed);
  expect(name).not.toBe("");
  expect(containerOf(unnamed)).toBe(name); // this process still knows its own lock
  expect(inChild("LOAD; console.log(adapter.containerOf(args[0]));", unnamed)).not.toBe(name);
});

test("containerOf() is empty outside a container", () => {
  expect(containerOf("22 1 259:8 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p8 rw\n")).toBe("");
  expect(containerOf(mountinfo(",upperdir=/writes,workdir=/work"))).toBe(""); // a live system's root is an overlay too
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

  const link = join(dirname(path), "link");
  symlinkSync("db", link);
  writeFileSync(lockPath, deadLock());
  forceUnlock(link); // the lock is the file's, whatever leads to it
  expect(existsSync(lockPath)).toBe(false);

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
