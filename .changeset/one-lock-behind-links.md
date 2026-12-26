---
"@libredb/libredb": patch
---

Refuse a second writer that opens the file through a symbolic link. The lock file was named after the path that was given, so a file opened by its own name and by a link to it had two locks and two writers, and commits of one of them were lost. The lock now belongs to the file the path leads to, also when a link is there before the file is: `<file>.lock`, beside the file and not beside the link. `--force` in the CLI removes that lock too.
