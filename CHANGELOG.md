# @libredb/libredb

## 0.5.0

### Minor Changes

- 7c3049c: Five small corrections. Two can stop a program or a script that ran before: `createIndex(field, { unique: 1 })` from JavaScript throws, also when the index is there already, so pass `true`; and `libredb export` prints `export 4 keys` to stderr, so a script that reads it from stdout finds nothing there.
  
  - The `NOT_UNIQUE` error of a unique index shows at most the first 100 characters of the value. It carried the whole one, so a text of a million characters made a message of that length.
  - `createIndex(field, { unique })` refuses a `unique` that is no boolean with `INVALID_ARGUMENT`. From JavaScript a `1` was stored as it was, and `{ unique: true }` was then refused as if the index were not unique. An index that was created with a `1` stays a unique one. The call for it is `{ unique: true }` now, and the old call throws.
  - `libredb export` prints its confirmation, `export 4 keys`, to stderr. So `libredb export app.libredb /dev/stdout | jq .` works, and so does `>`, where the confirmation was written over the JSON.
  - `libredb doctor` says of a file of 0 bytes that it may be a new database that nothing was written to, and not only that it may have lost its data.
  - When the disk does not give a file back, `libredb doctor` now says not to stop a running application, because it may still have the data.
  
  The texts of `STALE_INDEX`, and of the refusal when an index is there with the other `unique`, are shorter. Their codes are the same.
- 252d424: Reads go on after a write that failed on the disk. When a commit could not be written, because the disk or the browser's quota was full, or when the last step of `db.compact()` failed, every later `transact()` threw `FAILED` until the database was closed and opened again, a mere read included. Now `transact()` with a body that only reads returns, and so does every read of `kv`, `doc` and `table`. They give exactly what was committed before, without the write that failed.
  
  Writing still needs a new open. A transaction that writes is refused when it would commit and changes nothing, and `compact()` is refused before it writes anything. Both throw `FAILED` with the `cause` of the first failure, so a full disk, for example, can be seen on every later one.
  
  A program that took a successful read for a sign that writes work again has to look at the write now. So has a loop that reads a job, does it and then marks it as done: when the mark cannot be written it does the same job again and again, where 0.4.0 stopped at the read.
  
  Before you close the database to write again, make room on the disk: while it is full `open()` can throw. The texts of `FAILED` are new, and say `reads go on, close and reopen to write` in place of `close and reopen to recover`. The code is the same.
  
  If the file may be damaged as well, the open database is the way to the data: `docs/RELIABILITY.md` has a few lines that copy everything into a new file on another disk.

## 0.4.0

### Minor Changes

- de104f7: Before you upgrade from 0.3.1. The file format is the same. These can stop a program that ran before, and each has its entry below:
  
  - a predicate with a key that begins with `$`, with a `Date`, a `RegExp`, `NaN`, a function or `undefined` in it, or anything but an object of fields in its place;
  - `NaN` or an infinity in a document or an `object` column, a `Date` as the value of an `object` column, and a document that is no JSON object;
  - `tx.set()` or `tx.delete()` after the transaction has committed, and a text in place of a key or value there;
  - `value.toString()` or `JSON.parse(value)` on what `tx.get()` returns when a `Buffer` went in: it is a plain `Uint8Array` at once, and not only after the next open;
  - a text that begins with U+FEFF, read through `kv` and handed to `JSON.parse`;
  - a column type that does not exist, and a path in place of the options of `open()`;
  - a `FileSystem` of your own whose `read()` gives more or fewer bytes than it was asked for;
  - in TypeScript: the values of a `Row` can be null, `ColumnType` has four members more and `ErrorCode` three, and your own `Table`, `Query` or `DocCollection` needs the new methods.
  
  The way back: 0.3.1 reads what 0.4.0 has written, but it does not keep indexes in step (`STALE_INDEX` afterwards) and does not open a table with a nullable column. The library is larger, 8.9 kB minified and compressed instead of 5.8.
- f16545e: Add a CLI `doctor` command: `libredb doctor <path>` says what is wrong with a database file and its lock, and changes neither. Until now the read commands told of damage only, and not of a torn end, a lock or what `db.compact()` would free.
  
  It reports whether the file opens and with how many keys, or why every open refuses it; everything behind the last commit that can be read, cut short or damaged; how many bytes `db.compact()` would free; who holds the lock, or why it can go; and a file that an interrupted compaction left behind. The exit code is `0` when there is nothing to do, `1` when the database opens and there is something to look at, and `2` when it does not open or could not be examined.
  
  It can run beside a live application, and as a rule does not take a commit that is being written for damage.
- de104f7: `libredb --version` prints the version, also from the standalone binary and the Docker image, where nothing else says it. And `libredb scan <path> <prefix> | head` ends quietly. It printed a stack trace when the reader closed the pipe.
- f77b150: Let `db.compact()` work in the browser, on OPFS. A sync access handle stands for one file and cannot be renamed over another, so until now `compact()` threw `INVALID_ARGUMENT` there, and every overwritten value and deleted key counted against the origin's quota for good. The adapter now does it inside the one file: it writes the new log behind the old one, copies it to the front and cuts the rest off. An application opens its database as before, and when to compact is still its decision.
  
  It needs room for a second copy of the live data while it runs. If the quota does not have that, the browser's `QuotaExceededError` comes through, in Firefox a `LibreDbError` with `code: "INCOMPLETE_WRITE"`, and the database goes on with the log it had. A crash at any moment leaves the old log or the new one complete, and the next `open()` finishes what was begun; `onRecovery` may then report bytes that belonged to no commit. A file that was interrupted in the last part of a compaction is refused as `UNSUPPORTED_VERSION`, and left alone, by Node, the CLI and earlier versions (from 0.2 on) until this adapter has opened it once.
- abd95bc: `doc(db, "logs").add(document)` stores a document under a new id and returns it: `{ changed: 1, id }`. The ids are 26 characters long and sort in the order in which they were made, after a restart too unless the clock was set back, so `all()` returns the documents in the order they were added. It never overwrites: if an id is taken it throws `NOT_UNIQUE`. For another scheme, or for fixed ids in a test, pass a generator: `doc(db, "logs", { newId })`.
  
  The ids are not secrets: the time is in them, and two of the same millisecond can be neighbours. An object of your own that implements `DocCollection` needs `add()`.
- 5e15996: Nullable columns, evolution and `orderBy()` for tables. A column type can end in `?` (`"string?"`): such a column may hold null, may be left out of an insert, and reads as null where a row does not have it. `table(db, name, schema, { evolve: true })` changes the schema of an existing table if every row fits as it is: new columns have to be nullable, and a column may become nullable. Everything else is refused, and without the option any difference still throws. `orderBy(column, "desc")` sorts the rows of a query; null comes before every value.
  
  For TypeScript: the values of a `Row` can now be null, so code that takes `row.name` as one of the four types has to deal with it, and a `switch` over `ColumnType` has four cases more. An object of your own that implements `Table` or `Query` needs `orderBy`. After an evolution, a handle from before it throws; call `table()` again. The error for a schema that does not match is a `LibreDbError` with the code `INVALID_ARGUMENT` now.
  
  An `"object"` column refuses what JSON does not write as an object, such as a `Date`, which was stored as a text until now. Version 0.3.1 refuses to open a table with a nullable column, because its schema does not match.
- af03a29: Comparison operators and paths in `find()` and `where()`: `{ age: { $gte: 18, $lt: 65 } }`, `{ status: { $in: ["new", "open"] } }`, `{ "address.city": "Ankara" }`. There are `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte` and `$in`. Nothing is converted: a number is neither before nor after a text. `select()` and `join()` take paths too. A bare value still means deep equality, and a field whose name contains a dot still comes first.
  
  Four things can stop a program that ran before. An object with a key that begins with `$` is now read as operators, and an unknown one throws `INVALID_ARGUMENT`; ask for such a value with `$eq`. A field whose own name begins with `$` is asked for in the same way, `{ $id: { $eq: "a" } }`: with a bare value it throws, so that `{ $or: [...] }`, which does not exist, is an error and not an empty result. A `Date`, a `RegExp`, a `Map`, a `Promise` that nobody awaited, `NaN`, a function or an `undefined` inside an object in a predicate throws too, where it used to find nothing, or the documents with an empty object; and so does anything in place of the predicate that is no object of fields: a function found every document. An object with a `Symbol.toStringTag` of its own was compared by its fields and throws now; `JSON.parse(JSON.stringify(value))` makes a plain one. And a predicate is copied when `find()` or `where()` is called, so changing it afterwards no longer changes the result.
  
  One thing can find more than before: `{ "a.b": 1 }` asked for a field that is called `a.b` and for nothing else. In a document that has none it now reads `b` inside `a`.
- 831ef07: Open a database without holding its whole file in memory. Recovery used to read the log into one buffer and replay it from there, so for that moment `open()` needed the length of the file on top of the data. It now reads 4 MiB at a time, and a file full of overwritten values costs what is live in it. A log of 1 GB with 50 MB of live data peaked at 2.5 GB under Bun and 1.2 GB under Node, and now at 0.4 and 0.2 GB. It takes about as long as before.
  
  The length of a file is no longer limited by the longest buffer either: under Bun, one of more than 4 GiB could not be opened at all. A single transaction is still read whole, however long it is.
  
  If another program changes the length of the file while it is opened, for example a backup that is still being copied, an incomplete record at its end is no longer cut off: `open()` throws `INCOMPLETE_READ` and leaves the file alone. `readonlyFileSystem()` reads up to the length the file had when it was opened, so a writer that goes on appending does not disturb it. One that takes back a failed commit in the meantime can make it throw `INCOMPLETE_READ`.
  
  For a `FileSystem` of your own: recovery now calls `read()` once for every piece of the log, at any offset, and refuses more or fewer bytes than it asked for. The array may be used again for the next call. A file system that only reads, beside a program that writes, should let `size()` return what the file held when it was opened, because recovery asks again before it cuts off an incomplete record.
- ef4c062: Refuse a write to a transaction that has already committed. `db.transact((tx) => { ids.forEach(async (id) => tx.set(key(id), await load(id))); })` commits an empty transaction, and its callbacks write later. Such a row was there for every read until the next open, and then it was gone without an error: it never reached the file, unless a `compact()` in between wrote it there. When another transaction had run first, a mere read included, it never showed at all.
  
  `tx.set()` and `tx.delete()` now throw `ASYNC_TRANSACTION` once their transaction has committed, and change nothing. A database in memory is no exception. In a callback that nobody awaits, as above, that is an unhandled rejection. Node ends the process with exit code 1. So does Bun, but not while a top-level `await` is pending: until then it prints the error and runs on. So a program that seemed to work can stop here: it was losing these rows.
  
  Load first, then write in one transaction: `const rows = await Promise.all(ids.map((id) => load(id))); db.transact((tx) => rows.forEach((row, i) => tx.set(key(ids[i]), row)));`
  
  Reads are as before: `tx.get()` and a `tx.getRange()` returned from the body still answer from the snapshot of their transaction. `kv`, `doc` and `table` over a database were never affected. Over a `tx` they are refused in the same way.
- af03a29: Refuse a document that is not a JSON object. `put(id, undefined)` from JavaScript stored a value that is no JSON, and from then on `all()`, every `find()` and `get()` of that id threw a `SyntaxError`; after `put(id, null)` every `find()` with a field threw a `TypeError`. `put()` now throws `code: "INVALID_ARGUMENT"` for anything that JSON does not write as an object, and stores nothing. TypeScript never allowed it.
- 5c07242: Secondary indexes. `createIndex("email")` on a collection or a table makes `find({ email })` and `where({ email })` read the documents that have the value instead of all of them, and `createIndex("email", { unique: true })` refuses a second document with the same value (`NOT_UNIQUE`). An index holds strings, numbers, booleans and null, also under a path such as `address.city`. It answers a predicate that asks one field for one value, `{ email: "a" }` or `{ email: { $eq: "a" } }`; everything else is a scan, as before. `catalog(db).get(name).indexes` lists them, `dropIndex` removes one, and `libredb inspect` and `libredb doctor` show them.
  
  `kv`, a raw `transact()`, the CLI and every earlier version write documents without touching their indexes. So an index is compared with its documents once after each open, and if they disagree a lookup throws `STALE_INDEX`; `createIndex` with the same arguments builds it again. After a raw `transact()` into an indexed collection, call it yourself, for each index, or write through the lens inside the transaction: `doc({ transact: (run) => run(tx), within: db }, "people")`. Each index is one more record for each document, in memory and in the file.
  
  `ErrorCode` has `NOT_UNIQUE` and `STALE_INDEX` now, and an object of your own that implements `DocCollection` or `Table` needs the two methods.

### Patch Changes

- 98afe1e: Copy a Node `Buffer` that is handed to `set()` or `delete()` in a transaction. The kernel promises that a caller may use its array again right after the call, but on a `Buffer` it kept a view of the same memory. Several keys set through one reused `Buffer` within a transaction left only the last one, in the file too and without an error. Of several keys deleted that way, some were back after the next open. And writing into the `Buffer` after the commit changed what `get()` answered and what `compact()` wrote into the file.
  
  `kv`, `doc` and `table` were never affected, nor was anybody who passes a plain `Uint8Array`. What an earlier version has lost this way is not in the file, so it does not come back.
  
  One visible change: after a `Buffer` went in, `get()` and `getRange()` returned a `Buffer` until the next open and a plain `Uint8Array` from then on. Now it is always a plain `Uint8Array`, as the types say. And a string in place of a key or value, which was stored as other bytes without a word, now throws a `TypeError`, as a number or `undefined` always did.
- da426f8: The checksum of a record takes about a third less time, on Bun almost half, in Firefox over 80% less. The largest transactions are the exception everywhere but in Firefox: a file loaded in one of 100 MB opens no faster than before, and on Node 24 neither does one loaded 10 MB at a time. On Node 24 and 26 a process that commits large records could also slow down to a quarter of its speed after some hundred of them, and no longer does. The file format is the same.
- 527105b: Notice every read and write that fails in Firefox. Its sync access handle throws nothing when the storage is full or the disk fails, and the count it returns can be wrong. The OPFS adapter believed it:
  
  - With the origin's quota used up, a commit hung the Worker for good.
  - With the disk itself full, commits were acknowledged and lost.
  - With a disk that could not be read, `open()` could take the rest of the log for a commit that a crash had cut short, and cut it off.
  
  Now the adapter checks that the bytes are there. A commit fails as in other browsers, with `code: "FAILED"`, and after a reopen every earlier commit is there. `open()` throws and leaves the file alone. The error, or its cause, is a `LibreDbError` with `code: "INCOMPLETE_READ"` or the new `"INCOMPLETE_WRITE"`, where Chromium and Safari throw one of their own.
- ef4c062: Keep memory and file the same when a write fails half way. When the stack ran out inside `tx.set()` or `tx.delete()`, Node could throw the `RangeError` after the data in memory had already changed. If the body caught the error, went on and committed, every read showed what the file did not have. After the next open the row was gone, or a deleted one was back, unless a `compact()` in between had written the file anew. Now a write that throws is in neither.
- af03a29: Keep U+FEFF at the beginning of a text. The lenses and the CLI dropped it from keys, values and ids when they read them back, so a key that `prefix()` returned was not the one that `get()` finds, and `libredb export` lost one of two keys that differ in nothing else. The files were always right: what was stored before reads back whole now.
  
  This can stop a program that ran before. Many text files begin with this character, the byte order mark, and a text that was read from one and stored through `kv` now comes back with it. `JSON.parse` refuses it there, so take it off first: `text.replace(/^\ufeff/, "")`. `doc` reads such a document as before.
- 055cf3e: Open a database of 2 GiB or more on OPFS. Chrome and Firefox refuse to read or write that much in one call, so a file that had grown past it took every commit and then never opened again: `open()` failed with the browser's `RangeError` or `TypeError`. Nothing in such a file is damaged. It is now read and written in steps, and memory is the limit again.
- f16545e: Leave no empty lock file behind when a process ends while it opens a database. The file was created first and what it says was worked out afterwards. A process that was killed in between, or whose stack ran out there, left a lock that names nobody, and every later open was refused with `LOCKED` until `--force`. Now nothing comes between creating the file and writing it.
- de104f7: `open("app.libredb")` from JavaScript throws `INVALID_ARGUMENT`. It opened a database in memory, and everything in it was gone with the process.
- 98afe1e: Refuse a transaction of 2 GiB or more with `INVALID_ARGUMENT` before anything is written. Neither Node nor Bun writes that much in one call, so the commit failed, and the database was closed to every further one (`FAILED`) until it was opened again, although nothing was wrong with the disk. A `FileSystem` of your own that writes in steps did take it, but from 4 GiB on the length no longer fitted the header of the record: the commit was acknowledged, and the file never opened again (`CORRUPT_WAL`).
  
  The database now goes on as if the body of the transaction had thrown. It does the same when there is no memory to put the commit together, and that takes one copy of the commit less than before. A database without a file has no such limit.
- af03a29: Refuse a number that JSON cannot hold ([#119](https://github.com/libredb/libredb-database/issues/119)). `NaN`, `Infinity` and `-Infinity` inside a document, or inside an `object` column of a row, were stored as `null` without an error. `put()` and `insert()` now throw `code: "INVALID_ARGUMENT"` with the name of the field, at any depth, and store nothing. A `number` column refused them already, and that error has the same code now.
  
  This can stop a program that ran before: it was losing these numbers. Store `null` yourself where that is what you mean. A field that holds a `Date` is still stored as its text, and one that is `undefined` is still left out.
- de104f7: `table()` refuses a column type that does not exist, such as `"int"` from JavaScript. It was recorded, then every row was refused, and no other schema could take the name of the table. In a file that has such a table the name stays taken: use another one, there is no row to lose.
  
  The errors of `table()` and `insert()` about a wrong schema or a wrong row have `code: "INVALID_ARGUMENT"` now, as the one about `NaN` in a column had. They were plain `Error`s, and a program could not tell a bad row from a failing disk.
- 0469849: `compact()` refuses when another file has taken the place of the open one, a restored backup for example. It had deleted what an interrupted compaction left beside the database by then, which can be the only whole copy. Now it looks first, and that refusal deletes nothing.
- de104f7: A CommonJS project can load the package. `require("@libredb/libredb")`, and what TypeScript makes of an `import` in such a project, failed with `No "exports" main defined`. Node can `require()` an ES module from 22.12 on, and finds this one now.
- e7968d2: Opening a database no longer takes many times longer when its keys were written in random order. The store in memory was one sorted array, and a record that did not come last moved everything behind it, in its transaction and in every open after it. A file of 300,000 records with random keys took 11 to 55 seconds to open on Node and takes 1.2 now. Reading a key no longer copies the array either: in a store of a million records that is less than 0.1 ms instead of 3.4. The file format is the same. Two things cost more. A file in which most records overwrite others takes up to 14% longer to open, and about a third longer on Node when the values are only a few bytes. And 100,000 small records take 122 MiB of memory instead of 100 on Node, and 45 instead of 35 on Bun.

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
