---
"@libredb/libredb": patch
---

Five small corrections:

- The `NOT_UNIQUE` error of a unique index shows at most the first 100 characters of the value. It carried the whole one, so a text of a million characters made a message of that length.
- `createIndex(field, { unique })` refuses a `unique` that is no boolean with `INVALID_ARGUMENT`. From JavaScript a `1` was stored as it was, and `{ unique: true }` was then refused as if the index were not unique. An index that was created that way goes on working, and `{ unique: true }` is the call for it now.
- `libredb export` prints its confirmation, `export 4 keys`, to stderr. So `libredb export app.libredb /dev/stdout | jq .` works, and so does `>`, where the confirmation was written over the JSON. A script that reads that line from stdout has to read stderr.
- `libredb doctor` says of a file of 0 bytes that it may be a new database that nothing was written to, and not only that it may have lost its data.
- When the disk does not give a file back, `libredb doctor` now says not to stop a running application, because it may still have the data.
