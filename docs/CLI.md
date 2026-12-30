# The `libredb` CLI

`libredb` is a small command-line tool for **inspecting and editing `.libredb`
files** — no code required. It is built on the public API, ships with the package,
and has **zero dependencies** (it uses Node/Bun's built-in `parseArgs`).

Because LibreDB is an embedded database, the CLI is a *local* tool — like
`sqlite3` or `cat`: it opens the file path you give it, on your machine. There is
no server and no daemon.

> Three ways to run the exact same CLI: via the package (`npx @libredb/libredb`, below), a
> [standalone binary](./BINARY.md) (no Node/Bun needed), or a
> [Docker image](./DOCKER.md). The command set in this document applies to all three.

---

## Running it

```sh
# one-off, via the published package (no install)
npx @libredb/libredb <command> <path> [args]    # npm
bunx @libredb/libredb <command> <path> [args]    # bun

# or install it
npm install -g @libredb/libredb        # then: libredb <command> ...
```

Run with no arguments (or `--help`) to print usage, with `--version` to print the version:

```sh
$ libredb
libredb - inspect and edit .libredb files

Usage:
  libredb inspect <path>             List each namespace, its kind, and table schemas
  libredb stats <path>               Summarize the file: size and namespace counts
  libredb doctor <path>              Say what is wrong with a file and its lock, and change neither
  libredb get <path> <key>           Print the value stored at a key
  libredb scan <path> <prefix>       Print key=value for every key under a prefix
  libredb export <path> <file.json>  Dump every key to a JSON object (the shape import reads)
  libredb set <path> <key> <value>   Set a key to a value
  libredb delete <path> <key>        Remove a key
  libredb import <path> <file.json>  Bulk-set keys from a JSON object (one atomic commit)

Options:
  --force                            Remove a write lock whose holder cannot be verified
  --raw                              Print values verbatim (default escapes control characters)
  --version                          Print the version of libredb
```

---

## Commands

### Read commands

These open the file **read-only** and never modify it (see [Safety](#safety)).

#### `inspect <path>` — what's in this file

Lists the file size and each **catalogued namespace** with its kind, plus the
schema for relational tables and the indexes, where there are any.

```sh
$ libredb inspect app.libredb
app.libredb  412 bytes
  logs  document
  people  relational  {"primaryKey":"id","columns":{"id":"string","name":"string"}}
```

A namespace with an index has it at the end of its line:

```
  users  document  indexes [{"field":"email","unique":true}]
```

> Note: only `document` and `relational` namespaces are catalogued; plain
> **key-value pairs are the raw layer and are not listed here**. A file holding
> only kv data prints `(no catalogued namespaces)` — its keys are still readable
> with `get`/`scan`.

#### `stats <path>` — a one-glance summary

```sh
$ libredb stats app.libredb
app.libredb  412 bytes  2 namespaces
  kv: 0  document: 1  relational: 1
```

#### `doctor <path>`: is anything wrong with this file

Opens the file read-only, looks at its lock, and says what an application that
opens it would meet.

```sh
$ libredb doctor app.libredb
app.libredb  175 bytes  format v1
  integrity:  ok, 3 keys
  torn tail:  none
  indexes:    none
  dead bytes: 79, which db.compact() frees
  lock:       not held
```

- **integrity**: every record was read and its checksum is right, or the reason
  why no open accepts the file. Catalog entries are not counted.
- **torn tail**: everything behind the last commit that can be read, cut short or
  damaged. As a rule that is one commit that a crash cut short; behind damage it can
  be many. The next writable open cuts it off.
- **indexes**: every index is compared with its documents. One that disagrees has a
  line of its own, with the `createIndex()` call that builds it again. That call needs a
  writable open, so when something is wrong with the file as well the line begins with
  `copy the file first`. A document under an index that is no JSON is reported here too.
- **dead bytes**: overwritten values and deleted keys. They cost time at every
  open, and `db.compact()` removes them. It also turns a v0.1.x file into v1, which
  libredb 0.1.3 and older cut to nothing when they open it, without an error.
- **lock**: who has the database open for writing, or why the lock can go. An
  application that had the file open before something went wrong with it still has
  the data in memory, and a restart loses that. So do not stop it. Copy the file
  elsewhere, and a leftover with it, because `db.compact()` deletes that one. Then let
  the application call `db.compact()`, which writes a whole file. An application on
  0.2.x has no `compact()`: let it read its data in a `transact()` and write it into a
  new file before it ends. `compact()` refuses with `FAILED` after a commit that failed
  on the disk, and also when another file has taken the place of the one it has open: the
  running application may then hold the only copy, so
  [read it out there](./RELIABILITY.md#getting-the-data-out-of-a-database-that-cannot-write)
  before it ends. Up to 0.4.0 reads refuse as well after a failed commit: reopen then,
  which loses nothing acknowledged unless the file is damaged as well.
- **leftover**: only there when a compaction was cut short, or is running. Its file
  may be the last whole copy when something is wrong with the database, or was: an open
  that cuts a damaged end off leaves a file that reads `ok` and has fewer commits.
  `db.compact()` deletes it, so copy it elsewhere first when something is missing.

The exit code is for scripts: `0` nothing to do, `1` the database opens and there
is something to look at, `2` it does not open or could not be examined. A
diagnosis goes to stdout, whatever the code, and names a refusal by its error
code, such as `CORRUPT_WAL`. The rest of the wording may change between versions.

You can run it beside a live application. What looks wrong counts only when a second
look, half a second later, finds the same, so a commit that is being written is not
taken for damage. A tail that changes but begins at the same byte at every look is
reported with `1`: it can be a commit that is very large or fails again and again,
or damage behind which the application goes on. Run it where the application runs:
from another host or container it cannot tell whether the holder of a lock is alive,
and returns `1`.

It can take several times as long as an open, and up to two and a half times the
memory. What looks wrong is read again, as a rule once and at most four times, and
each time takes as long as the first. On Bun two looks take up to 3.2 times the
memory of an open, and five up to 4.2 times.

#### `get <path> <key>` — print one value

```sh
$ libredb get app.libredb user:1
Ada
```

Exits non-zero (`1`) with `key not found: <key>` if the key is absent.

#### `scan <path> <prefix>` — every key under a prefix

Prints `key=value`, one per line, in the kernel's ascending byte order.

```sh
$ libredb scan app.libredb user:
user:1=Ada
user:2=Grace
```

The prefix cannot be empty. To see every key, write an export to the terminal:
`libredb export app.libredb /dev/stdout`.

#### `export <path> <file.json>` — JSON dump

The counterpart of `import` below: it writes the **same JSON shape** `import`
reads — one object of string values — so a dump round-trips back into a database.

```sh
$ libredb export app.libredb backup.json
export 4 keys

$ cat backup.json
{
  "color": "teal",
  "logs:l1": "{\"message\":\"hi\"}",
  "user:1": "Ada",
  "user:2": "Grace"
}

$ libredb import restored.libredb backup.json   # restore into a fresh file
import 4 keys
```

The confirmation, `export 4 keys`, goes to stderr, so a dump to `/dev/stdout` is JSON and
nothing else: `libredb export app.libredb /dev/stdout | jq .`
Use `|` or `>` for that: `>>` empties the file first, and `2>&1` puts the confirmation into the
JSON.

What a dump covers, exactly:

- **The key-value layer** — the raw layer, so `document` and `relational` data
  appears as the **internal prefixed entries** those lenses store (a document
  `l1` in collection `logs` is the key `logs:l1` holding its JSON). There is no
  per-lens export in v1: one dump, one flat object.
- **Not the reserved namespace.** LibreDB's `\x00`-prefixed catalog space is left
  out, because `import` refuses to write reserved keys (see [Safety](#safety)).
  A restored file therefore holds every row but no catalog entry, so `inspect`
  lists nothing until a lens registers a namespace again, and it has no index until
  `createIndex()` is called. For a *byte-exact*
  copy, copy the file — see [Backup and restore](#backup-and-restore).
- **UTF-8 text only.** Every lens and every CLI command writes well-formed
  UTF-8. If a database holds raw non-UTF-8 bytes — only reachable by writing
  through the kernel API directly — `export` refuses rather than emit
  replacement characters that would import back as different data.

Escaping is `JSON.stringify`'s (quotes, backslashes, control characters,
Unicode), so values are stored verbatim rather than terminal-escaped the way
`get`/`scan` print them; `--raw` does not apply. The output file is **overwritten**
if it exists, like a shell redirect, and its parent directory must already exist.
`import` **merges** into its target, so restore into a fresh path unless you mean
to overlay.

### Write commands

These take an advisory lock (see [Safety](#safety)) and commit through the WAL.

They write keys and **do not maintain indexes**. When a `set`, `delete` or `import` leaves
an index and its documents apart, the next lookup through that index throws `STALE_INDEX`
in your application, and `libredb doctor` says so too. `createIndex()`, with the
arguments the index was created with, builds it again.

#### `set <path> <key> <value>`

```sh
$ libredb set app.libredb user:1 Ada
set user:1 (1 changed)
```

#### `delete <path> <key>`

```sh
$ libredb delete app.libredb user:1
delete user:1 (1 removed)      # "(0 removed)" if the key did not exist
```

#### `import <path> <file.json>` — atomic bulk load

Reads a JSON **object of string values** and sets every pair in a **single
transaction** — the whole load lands, or (on a crash mid-write) none of it does.

```sh
$ cat seed.json
{ "user:1": "Ada", "user:2": "Grace", "color": "teal" }

$ libredb import app.libredb seed.json
import 3 keys
```

The JSON must be an object whose values are all strings; anything else is a usage
error.

---

## Safety

The CLI touches real database files, so it is deliberately careful:

- **Reads never mutate the file.** Opening a database runs crash recovery, which
  would normally truncate a torn tail — a write. Read commands
  (`inspect`/`stats`/`doctor`/`get`/`scan`/`export`) open through a **read-only filesystem
  adapter**: recovery drops a torn tail *in memory only*; the bytes on disk are
  left exactly as found. That adapter also has no lock at all, so a read never
  creates a `<path>.lock` — `export` can dump a file a live writer holds open.
- **A wrong path cannot destroy a file.** Opening a file that is not a LibreDB
  database (a typo, a text file) fails with a clear error and leaves the file
  byte-for-byte untouched — the on-disk `LRDB` header is checked before anything
  is written.
- **Writes hold the exclusive open lock.** The library itself locks the database
  on open (`<path>.lock`, recording the holder's pid and host and, on Linux, when
  it started and in which container), so a second writer (this CLI against a
  live app, or two CLI invocations) fails loudly instead of silently corrupting
  the file. A lock whose holder is verifiably dead is reclaimed automatically;
  `--force` additionally removes a lock that cannot be verified (for example one
  from another machine, or from a container that was replaced), but refuses a
  verifiably live holder and refuses to delete a file that is not a libredb lock.
- **Output is escaped by default.** `get`/`scan` print stored values with control
  characters escaped (`\x1b`, `\x07`, ...), so a value containing terminal escape
  sequences cannot clear your screen, retitle your terminal, or write your
  clipboard when you inspect an untrusted file. Pass `--raw` for the exact bytes.
- **Reserved keys are refused.** Writes reject keys in LibreDB's reserved
  namespace (the `\x00`-prefixed catalog space), so the CLI cannot corrupt the
  catalog or another lens's layout.
- **Bulk imports are atomic.** `import` commits all keys in one transaction.

---

## Backup and restore

The WAL **is** the database: one `.libredb` file holds everything, so backup is a
file copy — with one rule.

- **Backup:** copy the file while **no writer has it open** (no `<path>.lock`
  present, or only your own closed session). A copy taken mid-write can split a
  record in half; the copy would then open only up to the split. The application
  that has it open can copy it itself between two transactions: the API is
  synchronous, so nothing is written meanwhile.

  ```sh
  cp app.libredb backup/app-$(date -u +%Y%m%d).libredb
  ```

- **Restore:** copy the file back and open it — recovery replays it like any
  reopen. Nothing else to do.
- **Export as JSON:** `libredb export <path> <file.json>` dumps the key-value
  layer as an import-compatible object — see
  [`export`](#export-path-filejson--json-dump) for exactly what it covers.
  Restore it with `libredb import`. This is a *logical* dump and not a
  replacement for the file copy above: the copy is byte-exact (it carries the
  catalog and the log itself), while a dump carries only the keys `import` can
  write back.
- **Check a copy before you need it:** `libredb doctor backup/app-20261228.libredb`
  says whether the copy opens and how many keys it has. It cannot say whether that
  is everything: a copy that was cut short opens with the commits up to there, and
  with exit code `0` when the cut falls between two of them. Compare it with the
  original as well, for example with `cmp`. See [`doctor`](#doctor-path-is-anything-wrong-with-this-file).

---

## Exit codes

| Code | Meaning | Examples |
| --- | --- | --- |
| `0` | Success | a read/write completed |
| `1` | Runtime error | file not found, `get` on a missing key, lock held by another writer |
| `2` | Usage error | unknown command/option, missing argument, malformed import JSON, reserved key |

`doctor` uses them for its verdict instead: see
[there](#doctor-path-is-anything-wrong-with-this-file).

This makes the CLI scriptable — e.g. in CI:

```sh
libredb get app.libredb migration:done >/dev/null 2>&1 || libredb set app.libredb migration:done "$(date -u +%FT%TZ)"
```

---

## Notes & limitations

- `get`/`scan`/`export`/`set`/`delete`/`import` operate on the **key-value layer**
  (UTF-8 string keys and values). `inspect`/`stats` read the **catalog** for the
  richer document/relational view.
- There is no interactive `repl` (it was intentionally left out for now).
- The CLI is one of three identical front-ends — see the
  [standalone binary](./BINARY.md) and [Docker image](./DOCKER.md) for the same
  commands without a Node/Bun install.
- For the programmatic API behind these commands, see the
  [lens guides](./guides/).
