/**
 * adapter/opfs.ts — an OPFS-backed {@link FileSystem} for the browser.
 *
 * An edge, not the kernel: it maps the kernel's synchronous {@link FileSystem}
 * seam onto an OPFS sync access handle. The point is that a
 * `FileSystemSyncAccessHandle` exposes SYNCHRONOUS
 * read/write/getSize/truncate/flush/close — the exact shape the kernel's WAL
 * needs — so LibreDB can be durable in a browser with no async core.
 *
 * Sync access handles only exist inside a Web Worker, and obtaining one is async
 * (navigator.storage.getDirectory -> getFileHandle -> createSyncAccessHandle).
 * That async acquisition is the caller's, done once before {@link
 * import("../core.ts").open}; this adapter takes the already-open handle and
 * wraps it synchronously, keeping `open` synchronous. Typical use in a Worker:
 *
 *   const root = await navigator.storage.getDirectory();
 *   const file = await root.getFileHandle("app.libredb", { create: true });
 *   const handle = await file.createSyncAccessHandle();
 *   const db = open({ path: "app.libredb", fs: opfsFileSystem(handle) });
 *
 * The handle is bound to one file, so the kernel's `path` is unused here — the
 * database opened with this adapter is the file the handle was created for.
 *
 * For the same reason compaction cannot put a finished file in the old one's
 * place, as the rename on Node does. It works inside the one file, which goes
 * through these states, each of them on the disk before the next one begins:
 *
 *   1. old log, fence
 *   2. old log, fence, new log, where the new log starts
 *   3. the same with a mark in the file's header: from here on the new log counts
 *   4. new log with the marked header, fence
 *   5. new log, fence
 *   6. new log
 *
 * The fence is where recovery cuts a log off, so after a crash up to 2 the kernel
 * finds the old log, and from 5 on the new one. After one in between, the next
 * open goes on: until 4 the new log is still where it was written.
 */
import { type FileSystem, LibreDbError, type RewriteFile } from "../core.ts";

/**
 * The synchronous subset of a browser `FileSystemSyncAccessHandle` the WAL uses.
 * Declared locally so the package needs no DOM lib types; a real sync access
 * handle satisfies it structurally.
 */
export interface SyncAccessHandle {
  /** Read into `buffer` starting at `options.at` (default 0); returns bytes read. */
  read(buffer: Uint8Array, options?: { at?: number }): number;
  /** Write `buffer` starting at `options.at` (default 0); returns bytes written. */
  write(buffer: Uint8Array, options?: { at?: number }): number;
  /** The file's current size in bytes. */
  getSize(): number;
  /** Resize the file to `newSize`, dropping anything beyond it. */
  truncate(newSize: number): void;
  /** Persist buffered writes to storage. */
  flush(): void;
  /** Release the handle. */
  close(): void;
}

/** Bytes in the file's header (see core.ts); the fifth is the version's first. */
const HEADER = 8;
/** The mark in that byte. One byte cannot be half written, and a LibreDB that does
 * not know the mark refuses the file as one of a newer format. */
const MARK = 0x80;
/** Bytes in either of the things that a compaction puts behind a log: a fence, or
 * where the new log starts. The last ones in a marked file tell how far it got. */
const TAIL = 8;
/** How a record begins that promises 4 GiB: its length, and the checksum of that.
 * To recovery it is a commit that a crash cut short, and is dropped with all that
 * is behind it. However a crash tears these bytes themselves, they stay one, also
 * in a headerless file of v0.1.x. */
const FENCE = new Uint8Array(TAIL).fill(0xff);
/** How far a file may go on from a fence, so that it ends before that record. */
const REACH = 2 ** 32;
/** How much is written or copied at once. A call can cost a browser more than the
 * writing itself, so a compaction does not make one for every key. */
const PIECE = 1 << 16;
/** The most that one call is asked to read or write, because browsers refuse 2 GiB
 * at once, and a single record may be longer. */
const MOST = 2 ** 30;

/** Is this the header of a log, with exactly this `mark`? */
function isHeader(bytes: Uint8Array, mark: number): boolean {
  return String.fromCharCode(...bytes.subarray(0, 4)) === "LRDB" && ((bytes[4] as number) & MARK) === mark;
}

const incompleteWrite = (offset: number, data: Uint8Array): LibreDbError =>
  new LibreDbError("INCOMPLETE_WRITE", `OPFS write of ${data.length} bytes at offset ${offset} is incomplete`);

/** Build a {@link FileSystem} backed by an open OPFS sync access `handle`. */
export function opfsFileSystem(handle: SyncAccessHandle): FileSystem {
  /** Logs open on the handle: two while one replaces the other. Closing the last
   * one closes the handle. */
  let logs = 0;
  /** Whether the disk is known to hold what a read finds (see settle). */
  let settled = false;

  // When the disk refuses, Chromium and Safari throw. Firefox returns a number, which
  // is 0 if the quota is used up and otherwise says nothing about what was read or
  // written. So a count is believed here only when something else bears it out.

  const read = (offset: number, length: number): Uint8Array => {
    // read() may return fewer bytes than asked even when more exist (the
    // returned count exists precisely because short reads are legal), so
    // loop until the request is filled. Bytes that are not there although the
    // file is long enough are an IO fault: taken for the end of the log, they
    // would have recovery truncate committed data. Of a read that failed, the
    // last byte it claims has not come. If that one still is what the buffer
    // held before, the same is read again over something else, to be sure.
    const buffer = new Uint8Array(length);
    let blank = 0; // what the buffer holds where nothing has come yet
    let doubted = false;
    for (let filled = 0; filled < length;) {
      const piece = buffer.subarray(filled, filled + MOST);
      const count = handle.read(piece, { at: offset + filled });
      const last = piece[count - 1]; // none for a count of 0, or of more than was asked
      if (last !== undefined && last !== blank) {
        filled += count;
        doubted = false;
      } else {
        if (doubted) {
          throw new LibreDbError("INCOMPLETE_READ", `OPFS read returned ${filled} of ${length} bytes`);
        }
        doubted = true;
        blank = 1 - blank;
        buffer.fill(blank, filled);
      }
    }
    return buffer;
  };

  /** Write `data`, no more than a PIECE, over what is at `offset`. Only the bytes
   * themselves show that it is there, and not even they do if the same was written
   * before and the flush failed. So the count has to be right as well. */
  const writeOver = (offset: number, data: Uint8Array): void => {
    const count = handle.write(data, { at: offset });
    if (count !== data.length || !read(offset, count).every((byte, i) => byte === data[i])) {
      throw incompleteWrite(offset, data);
    }
  };

  /**
   * Make sure, before anything is changed, that the disk holds what a read finds.
   * It does not if the last flush failed, which can have been before this open. A
   * crash could then undo the cut that it was for, and bring back what was cut off
   * behind the next commit. Or the header still has the mark there, and a crash
   * would have the next open look for a new log that is long gone.
   */
  const settle = (): void => {
    if (settled) return;
    if (handle.getSize() >= HEADER) writeOver(0, read(0, HEADER));
    handle.flush();
    settled = true;
  };

  /** Cut the file to `length`, on the disk as well. */
  const cut = (length: number): void => {
    settle();
    settled = false;
    handle.truncate(length);
    handle.flush();
    settled = true;
  };

  /** Write `data` at `offset`, as the last thing in the file. What there is behind
   * that is left of a new log that failed, as did cleaning up after it, and with
   * that behind it a commit would be taken for damage. */
  const writeLast = (offset: number, data: Uint8Array): void => {
    settle();
    if (handle.getSize() > offset) cut(offset);
    // write() may write fewer bytes than asked (hence the returned count),
    // so loop until the whole record is on the handle: otherwise a short
    // write would persist a torn record while fsync reports success. This
    // mirrors the node-fs adapter's writeSync loop. That the bytes are there
    // shows in the file's length, which has to be what the count says.
    for (let written = 0; written < data.length;) {
      const count = handle.write(data.subarray(written, written + MOST), { at: offset + written });
      written += count;
      if (count === 0 || handle.getSize() !== offset + written) throw incompleteWrite(offset, data);
    }
  };

  /** Copy `length` bytes, the last ones first, so that `to` may lie among them. */
  const copy = (from: number, to: number, length: number): void => {
    for (let left = length; left > 0;) {
      const piece = Math.min(left, PIECE);
      left -= piece;
      writeOver(to + left, read(from + left, piece));
    }
  };

  /** Write the header in front, with this `mark`. That changes one byte, but in a
   * headerless file of v0.1.x all eight, which then relies on the disk to write
   * them together: they are in the file's first sector. */
  const writeHeader = (header: Uint8Array, mark: number): void => {
    header[4] = ((header[4] as number) & ~MARK) | mark;
    writeOver(0, header);
    handle.flush();
  };

  /** Go from 2 to 6, or on from wherever a crash or an error stopped that before,
   * and return the length of the new log. */
  const putInPlace = (): number => {
    const end = handle.getSize() - TAIL;
    const last = Number(new DataView(read(end, TAIL).buffer).getBigInt64(0));
    const copied = last === -1; // as a number, a fence is that
    const start = copied ? 0 : last;
    const length = end - start;
    const found = length >= HEADER && (copied || (start >= length + TAIL && isHeader(read(start, HEADER), 0)));
    if (!found) {
      throw new LibreDbError("CORRUPT_WAL", "corrupt WAL: the new log of a compaction is missing; refusing to open");
    }
    const header = read(start, HEADER);
    if (!copied) {
      writeHeader(header, MARK);
      copy(start + HEADER, HEADER, length - HEADER);
      writeOver(length, FENCE);
      handle.flush();
    }
    cut(length + TAIL);
    writeHeader(header, 0);
    cut(length);
    return length;
  };

  /** The log from `start` to `end` of the file: the database's own at 0, or a new
   * one behind it, and then `oldEnd` is where to cut the file to be rid of it. */
  const logAt = (start: number, end: number, oldEnd?: number): RewriteFile => {
    logs++;
    /** What was appended to a new log last, `filled` bytes, and is not written. */
    let batch = new Uint8Array(start > 0 ? PIECE : 0);
    let filled = 0;

    const writeBatch = (): void => {
      if (filled > 0) writeLast(end - filled, batch.subarray(0, filled));
      filled = 0;
    };

    /** Where a new log of this length has to start, so that its copy in front, with
     * the fence behind it, does not reach into it. */
    const startOf = (length: number): number => Math.max(start, length + TAIL);

    return {
      size() {
        return end - start;
      },
      read(offset, length) {
        writeBatch();
        return read(start + offset, Math.max(0, Math.min(length, end - start - offset)));
      },
      append(data) {
        const length = end - start + data.length;
        // The fence behind the old log has to cover all that fsync will leave there.
        if (oldEnd !== undefined && startOf(length) + length + TAIL > oldEnd + REACH) {
          throw new LibreDbError("INVALID_ARGUMENT", "the live data is too large for compact() on OPFS");
        }
        if (filled + data.length > batch.length) writeBatch();
        if (data.length > batch.length) {
          writeLast(end, data);
        } else {
          batch.set(data, filled);
          filled += data.length;
        }
        end += data.length;
      },
      fsync() {
        writeBatch();
        if (start > 0) {
          const length = end - start;
          const clear = startOf(length);
          if (clear > start) copy(start, clear, length);
          start = clear;
          end = start + length;
          const pointer = new DataView(new ArrayBuffer(TAIL));
          pointer.setBigInt64(0, BigInt(start));
          writeLast(end, new Uint8Array(pointer.buffer));
        }
        // The strongest durability point OPFS offers. Note the honest gap:
        // the spec does not promise flush() carries POSIX-fsync strength
        // against power loss — a committed write survives a tab crash or
        // browser restart, but a power cut is engine-dependent (see
        // docs/BROWSER.md and issue #10).
        handle.flush();
      },
      truncate(length) {
        writeBatch();
        end = start + length;
        cut(end);
      },
      close() {
        if (--logs === 0) handle.close();
        else if (oldEnd !== undefined) cut(oldEnd);
      },
      rewrite() {
        if (end === 0) return logAt(0, 0, 0); // there is no old log to keep
        writeLast(end, FENCE);
        handle.flush();
        return logAt(end + TAIL, end + TAIL, end);
      },
      commit() {
        oldEnd = undefined; // this log may be the one that counts from here on
        batch = new Uint8Array(0);
        if (start > 0) end = putInPlace();
        start = 0;
      },
    };
  };

  return {
    open() {
      settled = false;
      try {
        if (handle.getSize() >= HEADER && isHeader(read(0, HEADER), MARK)) putInPlace();
        return logAt(0, handle.getSize());
      } catch (error) {
        handle.close();
        throw error;
      }
    },
  };
}
