---
"@libredb/libredb": patch
---

Let exactly one opener take the lock of a dead process. Several that found the same stale lock at once could each end up with the database open, and commits of one of them were lost: with three openers in about 1 of 75 meetings, with eight in every second one. To look at a lock without a race, each moved it aside, and while a live one was away its path was free for the next. A dead lock is now removed only under a lock of its own, and a live one is never moved: not at an open, not by `close()`, and not by the CLI's `--force`.
