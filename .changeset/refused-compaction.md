---
"@libredb/libredb": patch
---

`compact()` refuses when another file has taken the place of the open one, a restored backup for example. It had deleted what an interrupted compaction left beside the database by then, which can be the only whole copy. Now it looks first, and that refusal deletes nothing.
