---
"@libredb/libredb": minor
---

Add a CLI `doctor` command: `libredb doctor <path>` says what is wrong with a database file and its lock, and changes neither. Until now the read commands told of damage only, and not of a torn end, a lock or what `db.compact()` would free.

It reports whether the file opens and with how many keys, or why every open refuses it; everything behind the last commit that can be read, cut short or damaged; how many bytes `db.compact()` would free; who holds the lock, or why it can go; and a file that an interrupted compaction left behind. The exit code is `0` when there is nothing to do, `1` when the database opens and there is something to look at, and `2` when it does not open or could not be examined.

It can run beside a live application, and as a rule does not take a commit that is being written for damage.
