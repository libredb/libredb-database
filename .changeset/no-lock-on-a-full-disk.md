---
"@libredb/libredb": patch
---

Leave no lock behind when it cannot be written. An open on a full disk created `<path>.lock`, failed to write its text and left the empty file there. It names no holder, so nothing could tell that it was stale, and every later open was refused with `LOCKED`, also once there was room again. The open now removes the file and fails with the error of the disk, such as `ENOSPC`.
