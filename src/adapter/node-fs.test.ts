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
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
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

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";

import { LibreDbError, type RewriteFile, type WalFile } from "../core.ts";
import {
  containerOf,
  forceUnlock,
  fsyncDirectoryOf,
  isStaleLock,
  LOCK_SENTINEL,
  type LockState,
  nodeFileSystem,
  parseLock,
  probeLock,
  probeRewrite,
  readAt,
  startOf,
  startRewrite,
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

// Above the 30 seconds after which `inChild` kills its process: at a limit below them Bun would end the child itself, and
// fail a test whose child is only slow.
setDefaultTimeout(60_000);

/** Run `script`, an async function's body that has the adapter as `adapter`, in a process of its own, and return what it
 * printed: for what no test may do to the process all of them share, and for what could go on for ever. */
const inChild = (script: string, ...args: string[]): string => {
  const load = `const adapter = await import(${JSON.stringify(join(import.meta.dir, "node-fs.ts"))});`;
  const run = `(async (args) => { ${script.replace("LOAD;", load)} })(process.argv.slice(1))`;
  const child = Bun.spawnSync([process.execPath, "-e", run, ...args], { timeout: 30_000, killSignal: "SIGKILL" });
  expect(child.stderr.toString()).toBe("");
  expect(child.exitedDueToTimeout).toBeFalsy();
  return child.stdout.toString().trim();
};

/** For what the test needs of the system and Windows has not: `ulimit`, PATH_MAX, another file at an open one's path. */
const onPosix = test.skipIf(process.platform === "win32");

/** A pid above every default Linux pid_max: guaranteed not alive. */
const DEAD_PID = 4194304;
const liveLock = (): string => `${LOCK_SENTINEL}\n${process.pid}\n${hostname()}\nnonce\n`;
const deadLock = (): string => `${LOCK_SENTINEL}\n${DEAD_PID}\n${hostname()}\nnonce\n`;
const otherHostLock = (): string => `${LOCK_SENTINEL}\n${DEAD_PID}\nsome-other-host\nnonce\n`;

/** Whether a process in the container `here`, this one's own by default, may take the lock with these contents away. */
const isStale = (contents: string, here?: string): boolean => isStaleLock(parseLock(contents), here);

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

test("a read never asks for more in one call than Node takes", () => {
  // Bun takes more, so a real file would show nothing here. The array costs no memory, since nothing is written to it.
  const calls: number[][] = [];
  const bytes = readAt(3, 5, 2 ** 31, (...[, , filled, length, offset]) => {
    calls.push([filled, length, offset]);
    return length;
  });
  expect(bytes.length).toBe(2 ** 31);
  let expected = 0;
  for (const [filled = -1, length = -1, offset = -1] of calls) {
    expect(filled).toBe(expected);
    expect(offset).toBe(5 + expected);
    expect(length).toBeLessThan(2 ** 31);
    expected += length;
  }
  expect(expected).toBe(2 ** 31);
});

test("truncate() shrinks the file through the same descriptor, and the next append goes on from there", () => {
  const path = tempPath("trunc");
  const file = nodeFileSystem().open(path);
  file.append(new Uint8Array([1, 2, 3, 4]));
  file.truncate(2);
  file.fsync();
  expect(file.size()).toBe(2);
  expect(file.read(0, 2)).toEqual(new Uint8Array([1, 2]));
  file.append(new Uint8Array([5]));
  file.close();
  expect(new Uint8Array(readFileSync(path))).toEqual(new Uint8Array([1, 2, 5]));
});

test("what the system takes in pieces is appended whole and in order", () => {
  const contents = inChild(
    `const fs = { ...await import("node:fs") };
     const writeSync = (fd, bytes, from, length = bytes.length - from, at) =>
       fs.writeSync(fd, bytes, from, Math.min(length, 3), at);
     (await import("bun:test")).mock.module("node:fs", () => ({ ...fs, default: fs, writeSync }));
     LOAD;
     const file = adapter.nodeFileSystem().open(args[0]);
     for (const text of ["0123456789", "abcde"]) file.append(new TextEncoder().encode(text));
     console.log(fs.readFileSync(args[0], "utf8"));`,
    tempPath("db"),
  );
  expect(contents).toBe("0123456789abcde");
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
  expect(() => nodeFileSystem().open(link)).toThrow(/ENAMETOOLONG/);
  // Only a descriptor of this file counts: the process may close others at any moment, such as the pipes of a child.
  const { dev, ino } = statSync(link);
  const left = readdirSync("/proc/self/fd").filter((fd) => {
    const open = statSync(`/proc/self/fd/${fd}`, { throwIfNoEntry: false });
    return open?.dev === dev && open.ino === ino;
  });
  expect(left).toEqual([]);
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
  for (const permissions of [0o600, 0o666]) {
    const path = tempPath("db");
    const file = nodeFileSystem().open(path);
    chmodSync(path, permissions);
    const { mode } = statSync(path); // Windows knows no more than whether the file may be written
    file.append(bytes("old contents"));
    const fresh = rewrite(file);
    fresh.append(bytes("new"));
    fresh.fsync();
    expect(readFileSync(path, "utf8")).toBe("old contents"); // untouched until commit()
    file.close();
    fresh.commit();
    fresh.append(bytes(", and on")); // the handle is the file's from here on
    expect(fresh.read(0, 100)).toEqual(bytes("new, and on"));
    fresh.truncate(3);
    expect(readFileSync(path, "utf8")).toBe("new");
    replaceWith(fresh, "newer").close(); // and can be replaced in its turn
    expect(readFileSync(path, "utf8")).toBe("newer");
    expect(statSync(path).mode).toBe(mode);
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

// Windows lets no file take the place of an open one.
onPosix("a file put in the opened one's place meanwhile is not ours to replace", () => {
  // What a restored backup or a sync tool does: rename another file over a live database.
  const path = tempPath("db");
  const file = nodeFileSystem().open(path);
  const restored = join(dirname(path), "restored");
  writeFileSync(restored, "a backup somebody restored");
  renameSync(restored, path);
  expect(() => rewrite(file)).toThrow(/replaced/);
  expect(readFileSync(path, "utf8")).toBe("a backup somebody restored");
  expect(readdirSync(dirname(path))).toEqual(["db"]);
  // Nor is what a crash left of an earlier rewrite: nothing is written in its place.
  writeFileSync(`${path}.libredb-compact`, "what a crash left");
  expect(() => rewrite(file)).toThrow(/replaced/);
  expect(readFileSync(`${path}.libredb-compact`, "utf8")).toBe("what a crash left");
  file.close();
});

test("a rewrite that cannot be given to the owner of the file is removed again", () => {
  // The database is another user's, who lets us write to it.
  const path = tempPath("db");
  writeFileSync(path, "old contents");
  const fd = openSync(path, "r+");
  const refuse = (): never => {
    throw new Error("EPERM: operation not permitted, fchown");
  };
  expect(() => startRewrite(fd, path, refuse)).toThrow(/EPERM/);
  closeSync(fd);
  expect(readFileSync(path, "utf8")).toBe("old contents");
  expect(readdirSync(dirname(path))).toEqual(["db"]);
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
  // POSIX looks for `missing` and stops. Taken as text, as Windows does, `missing/..` is nothing at all and the link its
  // own target.
  const path = tempPath("link");
  symlinkSync("missing/../link", path);
  const refusal = process.platform === "win32" ? "ELOOP" : "ENOENT";
  const code = inChild(
    `LOAD;
     for (const step of ["lock", "open"])
       try { adapter.nodeFileSystem()[step](args[0]); } catch (error) { console.log(error.code); }`,
    path,
  );
  expect(code.split("\n")).toEqual([refusal, refusal]);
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
    expect(isStale(readFileSync(lockPath, "utf8"))).toBe(false);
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

test("a lock is on the disk with its text, or not at all", () => {
  // The open that follows makes the directory durable, and the lock's name with it. Text that is still in memory then is
  // lost with the power, and an empty lock names nobody: it would refuse every later open. So would what a failure leaves.
  const calls = (...failing: string[]): string =>
    inChild(
      `const fs = { ...await import("node:fs") };
       const calls = [];
       let text;
       const step = (name) => (fd, ...rest) => {
         if (name === "writeFileSync") text = rest[0];
         calls.push(name === "fsyncSync" ? "fsync of " + (fs.fstatSync(fd).size === text?.length ? "all" : "a part") : name);
         const fails = args.includes(name);
         if (!fails || name === "closeSync") fs[name](fd, ...rest);
         if (fails) throw new Error("EIO");
       };
       const stepped = Object.fromEntries(["fsyncSync", "closeSync", "writeFileSync"].map((name) => [name, step(name)]));
       (await import("bun:test")).mock.module("node:fs", () => ({ ...fs, default: fs, ...stepped }));
       LOAD;
       fs.writeFileSync(args[0], "");
       try { adapter.nodeFileSystem().lock(args[0]); } catch (error) { calls.push(error.message); }
       calls.push(fs.existsSync(args[0] + ".lock") ? "a lock" : "nothing");
       console.log(calls.join(", "));`,
      tempPath("db"),
      ...failing,
    );
  expect(calls()).toBe("writeFileSync, fsync of all, closeSync, a lock");
  expect(calls("writeFileSync")).toBe("writeFileSync, closeSync, EIO, nothing");
  expect(calls("writeFileSync", "closeSync")).toBe("writeFileSync, closeSync, EIO, nothing");
  expect(calls("fsyncSync")).toBe("writeFileSync, fsync of all, closeSync, EIO, nothing");
  expect(calls("closeSync")).toBe("writeFileSync, fsync of all, closeSync, EIO, nothing");
});

test("nothing comes between creating a lock and writing what it says", () => {
  // An empty lock names nobody and refuses every later open. A process that ends between the two leaves one, so whatever
  // the text needs (a nonce, the host, what /proc says of this process) is there before the file is.
  const calls = inChild(
    `const { mock } = await import("bun:test");
     const calls = [];
     for (const name of ["node:fs", "node:os", "node:crypto"]) {
       const real = { ...await import(name) };
       const watched = Object.entries(real).map(([call, does]) => {
         if (typeof does !== "function" || /^[A-Z]/.test(call)) return [call, does];
         const watch = (...given) => { calls.push(given[1] === "wx" ? "create" : call); return does(...given); };
         return [call, Object.assign(watch, does)];
       });
       mock.module(name, () => ({ ...Object.fromEntries(watched), default: real.default }));
     }
     LOAD;
     adapter.nodeFileSystem().lock(args[0]);
     console.log(calls.join(" "));`,
    tempPath("db"),
  ).split(" ");
  expect(calls).toContain("randomBytes"); // the other two modules are watched as well
  expect(calls).toContain("hostname");
  expect(calls.slice(calls.indexOf("create"))).toEqual(["create", "writeFileSync", "fsyncSync", "closeSync"]);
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

onPosix("a lock that cannot be written, as on a full disk, leaves no file to refuse the next open", () => {
  // A child that may not write to any file creates the lock and fails to fill it: what a full disk does, but on
  // every disk and for every user.
  const path = tempPath("db");
  const attempt = `require(${JSON.stringify(join(import.meta.dir, "node-fs.ts"))}).nodeFileSystem().lock(process.argv[1])`;
  const child = Bun.spawnSync(["sh", "-c", 'ulimit -f 0; exec "$@"', "sh", process.execPath, "-e", attempt, path]);
  expect(child.stderr.toString()).toContain("EFBIG");
  expect(existsSync(`${path}.lock`)).toBe(false);
});

/** A child's script: `lock` with every file system call of the adapter going through `interrupt` first, and `reset`, which
 * leaves nothing in the directory but the database and the lock of a dead process. An fsync is a step like the others and
 * does nothing: no opener sees one, and hundreds of them take a slow disk longer than a child may run. */
const STEP_BY_STEP = `
  const fs = { ...await import("node:fs"), fsyncSync: () => {} };
  let interrupt = () => {};
  const steps = ["openSync", "writeFileSync", "fsyncSync", "closeSync", "readFileSync", "rmSync", "existsSync", "lstatSync"];
  const step = (name) => (...given) => {
    if (!String(given[0]).startsWith("/proc/")) interrupt();
    return fs[name](...given);
  };
  const stepped = Object.fromEntries(steps.map((name) => [name, step(name)]));
  (await import("bun:test")).mock.module("node:fs", () => ({ ...fs, default: fs, ...stepped }));
  LOAD;
  const { lock } = adapter.nodeFileSystem();
  const [path, stale] = args;
  const directory = path.slice(0, -"/db".length);
  const beside = () => fs.readdirSync(directory).filter((name) => name !== "db").map((name) => directory + "/" + name);
  const reset = () => { beside().forEach((file) => fs.rmSync(file)); fs.writeFileSync(path + ".lock", stale); };`;

test("however three openers of a database that a dead process locked meet, exactly one gets it", () => {
  // Every meeting there is: the first opener is interrupted before each of its file system calls by the second, and that
  // one by the third before each of its own, or the first one a second time.
  const met = inChild(
    `${STEP_BY_STEP}
     let holders = 0;
     const open = (meanwhile) => {
       const outer = interrupt;
       let calls = 0;
       interrupt = () => meanwhile[calls++]?.();
       try { lock(path); holders++; } catch (error) { if (error.code !== "LOCKED") throw error; }
       interrupt = outer;
       return calls;
     };
     reset();
     const calls = open({});
     const wrong = [];
     let meetings = 0;
     const meet = (how, meanwhile) => {
       reset();
       holders = 0;
       open(meanwhile);
       meetings++;
       if (holders !== 1) wrong.push(how + ": " + holders);
     };
     for (let first = 0; first < calls; first++) {
       for (let second = 0; second < calls; second++) {
         meet(first + " in " + second, { [first]: () => open({ [second]: () => open({}) }) });
         if (second > first) meet(first + " then " + second, { [first]: () => open({}), [second]: () => open({}) });
       }
     }
     console.log(JSON.stringify({ enough: calls > 5 && meetings > 40, wrong }));`,
    tempPath("db"),
    deadLock(),
  );
  expect(JSON.parse(met)).toEqual({ enough: true, wrong: [] });
});

/** What the next opener gets after one that was killed at each step of `taking` the lock `stale` away: every outcome there
 * is. Killed: no call after that step reaches the disk. */
const afterKills = (taking: string, stale: string): string[] =>
  inChild(
    `${STEP_BY_STEP}
     const gone = args[2];
     const outcomes = new Set();
     for (let at = 0, killed = true; killed; at++) {
       reset();
       let calls = 0;
       interrupt = () => { if (calls++ >= at) throw "killed"; };
       try { ${taking}; killed = false; } catch (error) { if (error !== "killed") throw error; }
       interrupt = () => {};
       for (const file of beside()) {
         fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("\\n" + process.pid + "\\n", "\\n" + gone + "\\n"));
       }
       const next = () => { try { lock(path)(); return "opens"; } catch (error) { return error.code; } };
       const first = next();
       if (first === "LOCKED") adapter.forceUnlock(path);
       outcomes.add(first + (first === "LOCKED" ? ", with force " + next() : ""));
     }
     console.log([...outcomes].sort().join("\\n"));`,
    tempPath("db"),
    stale,
    String(DEAD_PID),
  ).split("\n");

test("an opener killed at any step of taking a dead process's lock away does not keep the next one out", () => {
  // The one thing it can leave that says nothing about it is a lock it had created and not yet written: --force it is.
  expect(afterKills("lock(path)", deadLock())).toEqual(["LOCKED, with force opens", "opens"]);
});

test("a --force killed at any step can be done again, also on a lock that names nobody", () => {
  for (const stale of [deadLock(), otherHostLock(), `${LOCK_SENTINEL}\n`, ""]) {
    const outcomes = afterKills("adapter.forceUnlock(path)", stale);
    expect(outcomes).toContain("opens");
    expect(outcomes.filter((outcome) => outcome !== "opens" && outcome !== "LOCKED, with force opens")).toEqual([]);
  }
});

onPosix("a lock that cannot be claimed is left in place and the failure surfaces unchanged", () => {
  // The file that claims the removal has a longer path than the lock. With a lock path this close to the system's limit
  // creating it fails for every user; a permission error would not fail under root.
  const limit = process.platform === "darwin" ? 1024 : 4096; // PATH_MAX, its terminating zero included
  const room = limit - "/d.lock".length - 1;
  let dir = realpathSync(dirname(tempPath("d"))); // the limit counts the real path, and on macOS a link leads here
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
  // 250 + ".lock" is the 255-byte limit of a file name. What is created beside the lock to take a dead process's away
  // must fit too.
  const path = tempPath("d".repeat(250));
  const fs = nodeFileSystem();
  writeFileSync(`${path}.lock`, deadLock());
  for (let open = 0; open < 2; open++) {
    const release = fs.lock?.(path) as () => void;
    expect(existsSync(`${path}.lock`)).toBe(true);
    release();
    expect(existsSync(`${path}.lock`)).toBe(false);
  }
});

test("release() tolerates the lock file already being gone, or out of its reach", () => {
  const path = tempPath("db");
  const release = nodeFileSystem().lock?.(path) as () => void;
  rmSync(`${path}.lock`);
  expect(() => release()).not.toThrow();
  mkdirSync(`${path}.lock`); // not even a file to read
  expect(() => release()).not.toThrow();
  expect(existsSync(`${path}.lock`)).toBe(true);
});

test("a lock that cannot be read surfaces the failure unchanged", () => {
  const path = tempPath("db");
  mkdirSync(`${path}.lock`);
  let caught: unknown;
  try {
    nodeFileSystem().lock?.(path);
  } catch (error) {
    caught = error;
  }
  expect((caught as { code?: string }).code).toBe("EISDIR");
});

test("a link to a file that may only be read takes the lock of the file", () => {
  const path = tempPath("db");
  writeFileSync(path, "");
  chmodSync(path, 0o444);
  const link = join(dirname(path), "link");
  symlinkSync("db", link);
  const release = nodeFileSystem().lock?.(link) as () => void;
  expect(existsSync(`${path}.lock`)).toBe(true);
  release();
});

// --- staleness rules, pinned directly ---

test("isStaleLock: ONLY a verifiably dead holder is stale", () => {
  expect(isStale(deadLock())).toBe(true); // same host, pid verifiably gone
  // Everything without verified death is non-stale: anonymity carries no
  // liveness info (and could be a concurrent create-then-write in flight).
  expect(isStale("")).toBe(false);
  expect(isStale(`${LOCK_SENTINEL}\n`)).toBe(false);
  expect(isStale(liveLock())).toBe(false);
  expect(isStale(otherHostLock())).toBe(false);
  expect(isStale("not a lock at all")).toBe(false);
  // The nonce names a file when the lock is taken away: one that is a path is no nonce of ours.
  expect(isStale(deadLock().replace("nonce", "../nonce"))).toBe(false);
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
  const lines = lockWith(STARTED, "an-earlier-boot 1").split("\n");
  lines[PID] = "1";
  expect(isStale(lines.join("\n"))).toBe(true);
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

onLinux("a holder in another container is dead only once the machine it ran on was started again", () => {
  // Its pids are not ours, so nothing about them says anything. The machine is the same one where the containers have the
  // same id, as two with one network do, or none at all: then the host name stands for it.
  const id = "614590b6".repeat(8);
  const other = "aa07f3c2".repeat(8);
  const pod = "pods/359048b2-5366/containers";
  const cases: [holder: string, here: string, deadAfterRestart: boolean][] = [
    [" pid:[4026532999]", "", true],
    ["", " pid:[4026532999]", true],
    [" pid:[4026532999]", " pid:[4026533111]", true],
    [`${id} pid:[4026532999]`, `${id} pid:[4026533111]`, true],
    [`${id} /snapshots/80803/fs`, `${id} /snapshots/80805/fs`, true],
    [`${id} /snapshots/80803/fs`, `${other} /snapshots/80803/fs`, false],
    [`${id} pid:[4026532999]`, `${other} pid:[4026532999]`, false],
    [`${id} pid:[4026532999]`, "", false],
    [`${pod}/studio`, `${pod}/backup`, false],
  ];
  for (const [holder, here, deadAfterRestart] of cases) {
    const lock = lockWith(CONTAINER, holder).split("\n");
    for (const pid of [process.pid, DEAD_PID]) {
      lock[PID] = String(pid);
      expect(isStale(lock.join("\n"), here)).toBe(false);
      expect(isStale(lock.with(STARTED, "").join("\n"), here)).toBe(false); // it does not say when it started
      expect(isStale(lock.with(STARTED, "an-earlier-boot 1").join("\n"), here)).toBe(deadAfterRestart);
    }
  }
});

/** /proc/self/mountinfo as a container has it: its root, with the overlay directory its writes go to, and what the
 * runtime mounts into it. */
const mountinfo = (layer: string, ...mounted: string[]): string =>
  [
    `6395 6331 0:113 / / rw,relatime - overlay overlay rw,lowerdir=/snapshots/7/fs:/snapshots/6/fs${layer},nouserxattr`,
    "6396 6395 0:71 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
    ...mounted.map((mount) => `6404 6395 259:7 ${mount} rw,relatime - ext4 /dev/nvme0n1p7 rw`),
    "",
  ].join("\n");

/** What Docker mounts into the container with the id `digits`, repeated to its length. */
const dockerHostname = (digits: string): string =>
  `/var/lib/docker/containers/${digits.repeat(8)}/hostname /etc/hostname`;
const overlay = (number: number): string => `,upperdir=/snapshots/${number}/fs,workdir=/snapshots/${number}/work`;

test("containerOf() tells a container from the one that shares its network, and from one on another machine", () => {
  const names = [
    mountinfo(overlay(80803), dockerHostname("614590b6")),
    mountinfo(overlay(80805), dockerHostname("614590b6")), // on the first one's network, with its host name and file
    mountinfo(overlay(80803), dockerHostname("aa07f3c2")), // another machine's layers are numbered from 1 as well
  ].map((mounts) => containerOf(mounts));
  expect(names[0]).toBe(`${"614590b6".repeat(8)} /snapshots/80803/fs`);
  expect(new Set(names).size).toBe(3);
});

test("containerOf() knows a container in a Kubernetes pod by its place there, whatever is made anew with it", () => {
  // A container that is started again has another layer, and after the node went down another sandbox as well.
  const inPod = (name: string, run: number): string =>
    containerOf(
      mountinfo(
        overlay(run),
        `/k3s/sandboxes/${String(run).repeat(64)}/hostname /etc/hostname`,
        `/kubelet/pods/359048b2-5366/containers/${name}/a0f2472${run} /dev/termination-log`,
      ),
    );
  expect(inPod("studio", 1)).toBe("pods/359048b2-5366/containers/studio");
  expect(inPod("studio", 2)).toBe(inPod("studio", 1));
  expect(inPod("backup", 1)).not.toBe(inPod("studio", 1));
});

test("containerOf() falls back on the pid namespace, and is empty on the machine itself", () => {
  const own = "pid:[4026532999]";
  const machine = "pid:[4026531836]";
  const id = "614590b6".repeat(8);
  // Docker on a file system of its own instead of overlays: the id still tells the machine from others.
  expect(containerOf(mountinfo("", dockerHostname("614590b6")), own)).toBe(`${id} ${own}`);
  for (const mounts of [
    mountinfo(overlay(80803), "/etc/hostname /etc/hostname"), // the machine's own file, given to every container
    mountinfo(overlay(80803)), // a live system's root is an overlay too
    "22 1 259:8 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p8 rw\n",
  ]) {
    expect(containerOf(mounts, own)).toBe(` ${own}`);
    expect(containerOf(mounts, machine)).toBe("");
  }
  expect(containerOf("", "")).toBe(""); // no /proc: macOS, Windows
});

onLinux("a live holder is not dead because one of the two cannot read when the machine was started", () => {
  // A service whose /proc shows processes alone, as systemd's ProcSubset=pid makes it, has the same pids as everybody.
  const judged = inChild(
    `const fs = { ...await import("node:fs") };
     let hidden;
     const readFileSync = (path, ...how) => {
       if (hidden && String(path).startsWith("/proc/sys/")) throw new Error("ENOENT");
       return fs.readFileSync(path, ...how);
     };
     (await import("bun:test")).mock.module("node:fs", () => ({ ...fs, default: fs, readFileSync }));
     LOAD;
     for (const [fromHolder, fromOpener] of [[true, false], [false, true], [true, true]]) {
       hidden = fromHolder;
       const release = adapter.nodeFileSystem().lock(args[0]);
       const owner = adapter.parseLock(fs.readFileSync(args[0] + ".lock", "utf8"));
       hidden = fromOpener;
       console.log(adapter.isStaleLock(owner), adapter.isStaleLock({ ...owner, container: " pid:[1]" }));
       release();
     }`,
    tempPath("db"),
  );
  expect(judged.split("\n")).toEqual(Array(3).fill("false false"));
});

onLinux("startOf() counts fields past a command name that holds spaces and parentheses", () => {
  const after = Array.from({ length: 49 }, (_, i) => String(i + 3)); // field n holds the number n
  expect(startOf(7, `7 (a b) (c) ${after.join(" ")}`)).toEndWith(" 22");
  expect(startOf(DEAD_PID)).toBe(""); // gone, so there is nothing to read
});

test("our own live lock is not stale, however it was read", () => {
  expect(isStale(ownLock())).toBe(false);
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

// --- the probe: what `libredb doctor` says of a lock ---

/** One lock file, what the probe says of it, and what is written under the claim to remove it, if anything is. */
interface Probed {
  readonly lock: string | undefined;
  readonly claim?: string;
  readonly says: LockState;
}

/** Hold the probe to what the two that act on a lock then do: lock() takes a free or a stale one, and --force refuses a
 * living holder and a file that is no lock. */
const probeAgrees = ({ lock, claim, says }: Probed): void => {
  const path = tempPath("db");
  const files = { [`${path}.lock`]: lock, [join(dirname(path), ".libredb-claim-nonce")]: claim };
  const prepare = (): void => {
    for (const [file, contents] of Object.entries(files)) {
      rmSync(file, { force: true });
      if (contents !== undefined) writeFileSync(file, contents);
    }
  };
  writeFileSync(path, "");
  prepare();
  const before = readdirSync(dirname(path));
  expect(probeLock(path)).toEqual(says);
  expect(readdirSync(dirname(path))).toEqual(before);
  for (const [file, contents] of Object.entries(files)) {
    if (contents !== undefined) expect(readFileSync(file, "utf8")).toBe(contents);
  }

  const takeIt = (): void => nodeFileSystem().lock?.(path)();
  if (says.state === "free" || says.state === "stale") expect(takeIt).not.toThrow();
  else expect(takeIt).toThrow(expect.objectContaining({ code: "LOCKED" }));

  prepare();
  const force = (): void => forceUnlock(path);
  if (says.state === "held" || says.state === "foreign") {
    expect(force).toThrow(expect.objectContaining({ code: "LOCKED" }));
  } else {
    expect(force).not.toThrow();
  }
};

test("the probe says what lock() and --force then do", () => {
  const host = hostname();
  const gone: LockState = { state: "stale", pid: DEAD_PID, host, holder: "gone" };
  const held: LockState = { state: "held", pid: process.pid, host, holder: "alive" };
  const cases: Probed[] = [
    { lock: undefined, says: { state: "free" } },
    { lock: liveLock(), says: held },
    { lock: deadLock(), says: gone },
    {
      lock: otherHostLock(),
      says: { state: "unverifiable", pid: DEAD_PID, host: "some-other-host", holder: "on another host" },
    },
    { lock: "", says: { state: "anonymous" } },
    { lock: `${LOCK_SENTINEL}\n`, says: { state: "anonymous" } },
    { lock: "somebody's own text", says: { state: "foreign" } },
    // A stale lock goes under a claim. Whoever has that is the one who keeps the next open out, unless it is gone as well.
    { lock: deadLock(), claim: liveLock(), says: held },
    { lock: deadLock(), claim: "", says: { state: "anonymous" } },
    { lock: deadLock(), claim: `${LOCK_SENTINEL}\n${DEAD_PID + 1}\n${host}\nanother\n`, says: gone },
  ];
  for (const probed of cases) probeAgrees(probed);
});

onLinux("the probe says how a holder ended, or why nobody here can tell", () => {
  const host = hostname();
  /** Our own lock, whose nonce is the one the claims of `probeAgrees` are named after. */
  const lock = (changes: Record<number, string>): string => {
    const lines = lockWith(3, "nonce").split("\n");
    for (const [line, value] of Object.entries(changes)) lines[Number(line)] = value;
    return lines.join("\n");
  };
  const pid = process.pid;
  probeAgrees({
    lock: lock({ [STARTED]: "an-earlier-boot 1" }),
    says: { state: "stale", pid, host, holder: "reused" },
  });
  probeAgrees({
    lock: lock({ [CONTAINER]: "pods/359048b2-5366/containers/studio" }),
    says: { state: "unverifiable", pid, host, holder: "in another container" },
  });
  // The same machine, by the first word of the container's name, and another run of it.
  const [machine] = containerOf().split(" ");
  probeAgrees({
    lock: lock({ [CONTAINER]: `${machine} pid:[1]`, [STARTED]: "an-earlier-boot 1" }),
    says: { state: "stale", pid, host, holder: "restarted" },
  });
});

test("only lock() and --force create a database that is not there, not the probe", () => {
  const path = tempPath("db");
  expect(() => probeLock(path)).toThrow(/ENOENT/);
  expect(() => probeRewrite(path)).toThrow(/ENOENT/);
  expect(readdirSync(dirname(path))).toEqual([]);
  forceUnlock(path);
  expect(readdirSync(dirname(path))).toEqual(["db"]);
  rmSync(path);
  nodeFileSystem().lock?.(path);
  expect(readdirSync(dirname(path)).sort()).toEqual(["db", "db.lock"]);
});

test("the probe finds the file of a compaction beside the database, also through a link", () => {
  const path = tempPath("db");
  const link = join(dirname(path), "links", "link");
  mkdirSync(dirname(link));
  symlinkSync("../db", link);
  const file = nodeFileSystem().open(path);
  for (const name of [path, link]) expect(probeRewrite(name)).toBeUndefined();
  const fresh = rewrite(file);
  fresh.append(bytes("half of a ne"));
  for (const name of [path, link]) {
    expect(probeRewrite(name)).toEqual({ path: `${realpathSync(path)}.libredb-compact`, size: 12 });
  }
  fresh.close();
  file.close();
});
