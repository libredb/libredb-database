/**
 * cli/readonly-fs.ts — a read-only {@link FileSystem} for the inspection CLI.
 *
 * An edge, not the kernel: it carries no durability logic, only the node:fs
 * calls a read needs. Inspection commands open a database purely to read it, but
 * open() runs recovery, which truncates a torn tail — a write. This adapter makes
 * that impossible: `append` and `fsync` refuse, and `truncate` is a no-op, so a
 * crash-interrupted file is recovered correctly IN MEMORY (the torn tail is
 * dropped from the returned entries) while the bytes on disk are left exactly as
 * found. `size` and `read` are the obvious read syscalls, on the one descriptor:
 * a compaction may put another file at the path at any time. The size is the one the
 * file had when it was opened, because a live writer may go on appending.
 */
import { closeSync, fstatSync, openSync } from "node:fs";

import { readAt } from "../adapter/node-fs.ts";
import type { FileSystem } from "../core.ts";

/** Build a read-only {@link FileSystem} over `node:fs`. */
export function readonlyFileSystem(): FileSystem {
  return {
    open(path) {
      const fd = openSync(path, "r"); // read-only; throws if the file is absent
      const { size } = fstatSync(fd);
      return {
        size() {
          return size;
        },
        read(offset, length) {
          return readAt(fd, offset, length);
        },
        append() {
          throw new Error("libredb: read-only database; refusing to write");
        },
        fsync() {
          // Deliberate no-op (not a throw): recovery fsyncs after truncating a
          // torn tail, and this adapter's truncate is itself a no-op — there is
          // nothing to flush. A real WRITE can never reach this fsync, because
          // the commit path appends first and append refuses above.
        },
        truncate() {
          // Deliberate no-op: a read must not alter the file. Recovery still
          // drops a torn tail from the in-memory state; the disk is untouched.
        },
        close() {
          closeSync(fd);
        },
      };
    },
  };
}
