---
"@libredb/libredb": patch
---

Reclaim the lock a killed container left when that container restarts. A container that is killed (SIGKILL, out of memory) and restarted gives its process the same pid under the same host name, so the leftover `<path>.lock` seemed to name a live holder and the database refused to open with `LOCKED` until someone deleted the file.

On Linux the lock now also records when its holder started and which container it runs in. A pid that belongs to a process with another start time is a dead holder, so its lock is reclaimed; the same holds for a pid the system reused for an unrelated process. A holder in another container is no longer judged by its pid at all, because containers number their processes separately: two containers that share a host name (a pod, a network, `--network host`) cannot take each other's lock. A container is known by what it keeps when it is started again: in Kubernetes the pod and its name there, in Docker its id and the directory of its overlay that takes its writes. One that has less to be known by is told apart by its pid namespace, and its lock is reclaimed once the machine was started again. Locks written by earlier versions are judged as before.
