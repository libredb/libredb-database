# @libredb/libredb

## 0.3.1

### Patch Changes

- 186bb0e: Open a database on Windows after a crash cut its last commit short. The Node adapter opened the file in append mode, and Windows does not let a file that is open in that mode be truncated. Recovery cuts an incomplete record off the end, so there `open()` failed with `EPERM: operation not permitted, ftruncate`, at every try, although nothing acknowledged was damaged. A commit that failed, on a full disk for example, could not be taken back out of the log either and led to the same.

  The file is now opened for reading and writing, and each record is written at the end by its offset, as the OPFS adapter always did. A database that an earlier version refuses to open on Windows with this error opens with this one. Nothing changes in the file, and nothing on Linux and macOS.

## 0.3.0

### Minor Changes

- 1d8d665: Add a CLI `export` command: `libredb export <path> <file.json>` dumps a database's key-value layer as JSON in the exact shape `import` consumes, so `export` -> `import` round-trips.

  The dump is one flat JSON object of string values. It covers the key-value layer, which is the raw layer — `document` and `relational` data therefore appears as the internal prefixed entries those lenses store (a document `l1` in collection `logs` is the key `logs:l1` holding its JSON); there is no per-lens export. LibreDB's reserved `\x00`-prefixed catalog namespace is deliberately left out, because `import` refuses to write reserved keys: a restored file holds every row but no catalog entry, so a byte-exact copy is still a file copy, not a dump. A database holding raw non-UTF-8 bytes (only reachable by writing through the kernel API directly) is refused rather than dumped with replacement characters that would import back as different data.

  Like every other read command, `export` opens through the read-only filesystem adapter: it takes no lock, creates no `<path>.lock`, and leaves the database byte-identical, so it can dump a file a live writer holds open. The only thing it writes is the destination JSON file, which is overwritten if it already exists.

- 8acbcf5: Add `db.compact()`, which rewrites the log to hold the committed state and nothing else. The log is append-only, so until now every overwritten value and deleted key stayed in the file for good, and every open replayed them all.

  The live data is written to a second file beside the log, fsynced, and renamed over it, so a crash at any moment leaves the old log or the new one, each complete. The file keeps its owner and permissions, and a headerless v0.1.x file comes out in the current format. A full disk surfaces as an error and the database goes on with the log it had; only a failure to put the new log in place latches it (`FAILED`), as a failed commit does. Nothing compacts by itself: the call is synchronous, and when to make it is the application's decision.

  In memory it is a no-op. A `FileSystem` of your own supports it through the new optional `WalFile.rewrite()`; without that (OPFS, the read-only filesystem) `compact()` throws `INVALID_ARGUMENT`. `RewriteFile` is a new exported type, and code that implements the whole `Database` interface needs the new method. A lens still needs nothing but `transact`.

### Patch Changes

- 8acbcf5: Leave no lock behind when it cannot be written. An open on a full disk created `<path>.lock`, failed to write its text and left the empty file there. It names no holder, so nothing could tell that it was stale, and every later open was refused with `LOCKED`, also once there was room again. The open now removes the file and fails with the error of the disk, such as `ENOSPC`.

  A power loss within about half a minute of the open left the same empty file, because the text of the lock was still in memory. It is now on the disk before the open goes on, so the next one sees that its holder is gone.

- 8acbcf5: Refuse a second writer that opens the file through a symbolic link. The lock file was named after the path that was given, so a file opened by its own name and by a link to it had two locks and two writers, and commits of one of them were lost. The lock now belongs to the file the path leads to, also when a link is there before the file is: `<file>.lock`, beside the file and not beside the link. `--force` in the CLI removes that lock too.
- 8acbcf5: Let exactly one opener take the lock of a dead process. Several that found the same stale lock at once could each end up with the database open, and commits of one of them were lost: with three openers in about 1 of 75 meetings, with eight in every second one. To look at a lock without a race, each moved it aside, and while a live one was away its path was free for the next. A dead lock is now removed only under a lock of its own, and a live one is never moved: not at an open, not by `close()`, and not by the CLI's `--force`.
- 8acbcf5: Open a database whose last commit a power loss left as zeros. A file system can record the new size of a file before it writes the bytes: ext4 does so with its default settings when a commit fits into the file's last block. When the power went in between, the file ended in zeros, recovery took them for damage, and the database refused to open with `CORRUPT_WAL` until somebody cut the file by hand, although nothing acknowledged was in that part.

  Zeros up to the end of the file are now the torn tail they are: cut off, and reported through `onRecovery`. In front of anything else they are still refused as corruption. Files written by v0.1.x, which have no checksum of the record header, are read as before.

- 8acbcf5: Open a database of 2 GiB or more under Node. Node refuses to read that much in one call, so a file that had grown past it took every commit and then never opened again: `open()` failed with `ERR_OUT_OF_RANGE`, and `readonlyFileSystem()` and the CLI's read commands with `ERR_FS_FILE_TOO_LARGE`. Nothing in such a file is damaged. It is now read in steps, and memory is the limit again.

  `readonlyFileSystem()` also reads through the descriptor it opened. A compaction that puts another file at the path meanwhile no longer makes the open fail.

- 8acbcf5: Reclaim the lock a killed container left when that container restarts. A container that is killed (SIGKILL, out of memory) and restarted gives its process the same pid under the same host name, so the leftover `<path>.lock` seemed to name a live holder and the database refused to open with `LOCKED` until someone deleted the file.

  On Linux the lock now also records when its holder started and which container it runs in. A pid that belongs to a process with another start time is a dead holder, so its lock is reclaimed; the same holds for a pid the system reused for an unrelated process. A holder in another container is no longer judged by its pid at all, because containers number their processes separately: two containers that share a host name (a pod, a network, `--network host`) cannot take each other's lock. A container is known by what it keeps when it is started again: in Kubernetes the pod and its name there, in Docker its id and the directory of its overlay that takes its writes. One that has less to be known by is told apart by its pid namespace, and its lock is reclaimed once the machine was started again. Locks written by earlier versions are judged as before.

- 8acbcf5: Release the lock of a database with a long file name. `close()` moved the lock aside before deleting it, and for a file name of about 235 characters or more the name it moved to was longer than file systems allow, so the lock stayed behind and the same process could not open the database again (`LOCKED`).
- 8acbcf5: Make the file's directory entry durable at every open, not only at the one that creates the file. A process killed right after it created the database, before it could fsync the directory, left that undone for good: the next open saw the file, and commits it confirmed could vanish with the file on a power loss. A file reached by a symbolic link has the directory it lies in synced, not the link's.
- 8acbcf5: Take a commit that failed back out of the log. When the fsync of a commit failed, `transact()` threw `FAILED` and the whole record stayed in the file, so the next open found the commit it had reported as failed. Worse, after a failed fsync such a record can be read back and never reach the disk: a database that was reopened and went on behind it lost every later commit when the power went, and refused to open with `CORRUPT_WAL`.

  The log is now cut back to where it was, and fsynced, before the error reaches the caller. The database still latches until it is closed and reopened, because on a disk that has just failed the cut can fail as well.

## 0.2.2

### Patch Changes

- 79559e8: Document the browser entry's full export surface.

  The browser entry now declares its exports as documented local aliases instead of bare re-exports: a symbol exported by two entrypoints is emitted as an undocumented reference for the second one by the documentation tooling, which left the browser half of the API blank on JSR and in editors. Every symbol now carries browser-context documentation; runtime behavior and the exported API are unchanged.

## 0.2.1

### Patch Changes

- 6f5e953: Complete the API documentation surface and export the types it references.

  Every exported symbol — including interface and class members — now carries JSDoc, and both entrypoints carry an explicit module doc, so generated documentation (JSR, editors) is complete. Types that public signatures reference are now exported instead of being reachable-but-unnamed: `Transaction`, `Entry`, `Key`, `Value`, `Open`, and the lens seam `Store` from the main entry; `Transaction`, `Entry`, `Key`, `Value`, and `Store` from the browser entry. No runtime behavior changes.

## 0.2.0

### Minor Changes

- 69f7161: Durability, safety, and API-contract hardening across the kernel, adapters, lenses, and CLI (the pre-announcement audit wave).

  On-disk format: new databases now begin with an 8-byte `LRDB` magic/version header, and each record header carries a checksum of its own length field. Files written by earlier releases (headerless) keep opening through a legacy read path, and keep their legacy record framing on later appends. The header is what lets `open()` refuse a file that is not a LibreDB database with a clear error instead of destroying it; the record-header checksum is what lets recovery refuse a damaged length field instead of mistaking it for a torn tail.

  DOWNGRADE WARNING: a file written by this release must never be opened by 0.1.3 or older — the old recovery cannot parse the header, classifies the whole file as a torn tail, and silently truncates it to zero bytes. Back up before any downgrade. Three smaller legacy-behavior changes: a headerless file whose only record is torn/incomplete now refuses to open as `NOT_A_DATABASE` (0.1.3 recovered it to an empty database; refusing is the safe reading, since such a file is indistinguishable from a foreign one); any file shorter than the 8-byte header is likewise refused untouched (a crash inside the first bytes of a brand-new database's first-ever commit therefore needs a manual delete — nothing in it was acknowledged); and a legacy length-field corruption still reads as a torn tail (the legacy format has no header checksum — the v1 format exists to close exactly that gap).

  Kernel:

  - `open({ path })` on a non-LibreDB file throws `NOT_A_DATABASE` and leaves the file byte-for-byte untouched (previously the file was silently truncated to zero).
  - Recovery classifies failures: a torn tail truncates (reported through the new `onRecovery` open option), while mid-log corruption throws `CORRUPT_WAL` and truncates nothing. Record payloads are structurally validated during replay.
  - A failed append/fsync latches the database: every later `transact()` throws `FAILED` until reopen, so an IO error can never lead recovery to silently drop later acknowledged commits.
  - `transact()` rejects async callbacks (`ASYNC_TRANSACTION`): writes after an `await` could never reach the log.
  - Keys and values are copied at the transaction boundary in both directions — caller buffer reuse and mutation of returned buffers can no longer corrupt the store.
  - `getRange` snapshots at first iteration, so delete-while-scanning visits every entry exactly once.
  - `close()` inside a transaction throws `CLOSE_IN_TRANSACTION` instead of surfacing a raw file error.
  - `open()` takes an exclusive per-file lock (`<path>.lock`, pid/host/nonce): a second writer throws `LOCKED` instead of silently diverging; locks from verifiably dead holders are reclaimed automatically. `FileSystem` gains an optional `lock()` seam method.
  - All kernel failures are now `LibreDbError` instances carrying a stable `code` (exported, with the `ErrorCode` and `RecoveryInfo` types).

  Adapters:

  - node-fs: creating a database fsyncs the parent directory (a fresh database can no longer vanish wholesale on power loss); a directory-fsync failure that is not a platform limitation (e.g. EIO) now surfaces as an error instead of being silently ignored; recovery truncation is fsync'd; reads are positional on the WAL's own file descriptor instead of re-reading the whole file per call.
  - OPFS: reads loop until filled, so a legal short read can no longer masquerade as a torn tail; recovery treats an incomplete read as an IO fault (`INCOMPLETE_READ`), never as license to truncate.

  Lenses:

  - Collection/table names may not be empty or contain `:` (both broke namespace isolation); ids keep full freedom.
  - Strings that are not well-formed UTF-16 (lone surrogates) are rejected wherever they would become keys, ids, names, or kv values — distinct strings can no longer silently collide on one key.
  - Relational `number` columns reject `NaN` and the infinities (JSON would store them as `null`).
  - `doc()` refuses a name cataloged as a relational table (it would bypass schema validation); `table()` refuses a document collection's name.
  - `find()`/`where()` reject a predicate field explicitly set to `undefined`, which previously matched documents _missing_ the field.

  CLI:

  - Write commands rely on the kernel's exclusive lock; `--force` removes a lock only when its holder is not verifiably alive, and never deletes a file that is not a libredb lock. Automatic reclaim is stricter still: only a lock whose holder is VERIFIABLY dead (same host, pid gone) is reclaimed without `--force` — anonymous locks (empty, or the sentinel-only 0.1.x format) carry no liveness information and now require `--force`.
  - `get`/`scan` escape control characters (including tab and newline) by default so untrusted values cannot inject terminal escape sequences — scripts that consumed values verbatim should pass `--raw`.

  New exports: `LibreDbError`, `ErrorCode`, `RecoveryInfo`, `nodeFileSystem`, and `readonlyFileSystem` (open a database for inspection with no lock and no writes — the supported way to read a file a live writer holds).

  Docker image now runs as a non-root user (distroless `:nonroot`, uid 65532): bind-mounted directories must be writable by that uid, or pass `--user "$(id -u):$(id -g)"`.

## 0.1.3

### Patch Changes

- 78f3547: Add a `libredb` CLI for inspecting and editing `.libredb` files (`npx libredb`).

  Read commands: `inspect` (list each namespace, its kind, and table schemas),
  `stats` (file size and namespace counts by kind), `get <key>`, and
  `scan <prefix>`. They open through a read-only filesystem adapter, so inspecting
  a file never mutates it — even a crash-torn tail is recovered in memory only,
  leaving the bytes on disk untouched.

  Write commands: `set <key> <value>`, `delete <key>`, and `import <file.json>`
  (bulk-set from a JSON object in a single atomic commit). Writes take an advisory
  `<path>.lock` so a second concurrent writer fails loudly instead of corrupting
  the file; `--force` overrides a stale lock.

  The CLI is built on the public API with zero dependencies (Node/Bun `parseArgs`).

- 8a1bd79: Add a browser entry point (`@libredb/libredb/browser`) and make the kernel
  runtime-agnostic.

  The `node:fs` dependency moved out of the kernel (`core.ts`) into a dedicated
  adapter, so importing LibreDB no longer drags `node:fs` into the module graph.
  The default Node entry (`@libredb/libredb`) is unchanged: `open({ path })` still
  defaults to the real filesystem and is durable out of the box. The new browser
  entry exposes the same lens surface with an `open` that has no default
  filesystem — in-memory databases work anywhere, and a path-backed open accepts
  an injected filesystem. A bundler targeting the browser now resolves a build
  free of Node built-ins via the `browser` export condition.

- 1f823de: Add OPFS-backed browser persistence via `opfsFileSystem` (exported from
  `@libredb/libredb/browser`).

  A browser `FileSystemSyncAccessHandle` exposes synchronous read/write/getSize/
  truncate/flush/close, which map directly onto the kernel's synchronous filesystem
  seam — so a LibreDB database can be durable in the browser with no async core.
  Inside a Web Worker, obtain a sync access handle and pass it to `open`:

  ```ts
  const root = await navigator.storage.getDirectory();
  const file = await root.getFileHandle("app.libredb", { create: true });
  const db = open({
    path: "app.libredb",
    fs: opfsFileSystem(await file.createSyncAccessHandle()),
  });
  ```

  The adapter takes an already-open handle (acquisition is async and the caller's),
  keeping `open` synchronous. The new `SyncAccessHandle` type names the handle
  shape the adapter needs, so the package depends on no DOM lib types.

## 0.1.0 - 0.1.2

Builds published while validating the multi-channel release pipeline (npm, JSR,
GitHub Releases, GHCR, Docker Hub) end to end; superseded by 0.1.3.

## 0.0.4 and earlier

Released before this changelog was generated by Changesets. See the GitHub
Releases for their notes — e.g.
[v0.0.4](https://github.com/libredb/libredb-database/releases/tag/v0.0.4) and
[earlier](https://github.com/libredb/libredb-database/releases).
