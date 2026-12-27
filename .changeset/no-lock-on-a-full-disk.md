---
"@libredb/libredb": patch
---

Leave no lock behind when it cannot be written. An open on a full disk created `<path>.lock`, failed to write its text and left the empty file there. It names no holder, so nothing could tell that it was stale, and every later open was refused with `LOCKED`, also once there was room again. The open now removes the file and fails with the error of the disk, such as `ENOSPC`.

A power loss within about half a minute of the open left the same empty file, because the text of the lock was still in memory. It is now on the disk before the open goes on, so the next one sees that its holder is gone.
