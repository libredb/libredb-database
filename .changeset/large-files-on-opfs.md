---
"@libredb/libredb": patch
---

Open a database of 2 GiB or more on OPFS. Chrome and Firefox refuse to read or write that much in one call, so a file that had grown past it took every commit and then never opened again: `open()` failed with the browser's `RangeError` or `TypeError`. Nothing in such a file is damaged. It is now read and written in steps, and memory is the limit again.
