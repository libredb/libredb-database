// scripts/node-smoke.mjs — the Node-runtime smoke test behind CI's node-smoke
// job. The gate runs on Bun; this is the minimum proof that the BUILT package
// actually works on the Node version package.json declares (engines >= 22):
// open a file-backed database, write through each lens, hit the exclusive
// lock, also by a link, reopen, read everything back, and do so again once the file has passed 2 GiB. Run with
// `node scripts/node-smoke.mjs` after `bun run build`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";

const { open, kv, doc, table, LibreDbError } = await import("../dist/index.js");

const dir = mkdtempSync(join(tmpdir(), "libredb-node-smoke-"));
const path = join(dir, "smoke.libredb");

try {
  // Open, write through every lens, and exercise the double-open lock.
  const db = open({ path });
  kv(db).set("greeting", "hello from node");
  doc(db, "notes").put("n1", { text: "smoke" });
  table(db, "people", { primaryKey: "id", columns: { id: "string", name: "string" } }).insert({
    id: "p1",
    name: "Ada",
  });

  let locked;
  try {
    open({ path });
  } catch (error) {
    locked = error;
  }
  assert.ok(locked instanceof LibreDbError && locked.code === "LOCKED", "second open must throw LOCKED");
  db.close();

  // By a link through a linked directory the lock is still the one file's. Node's own realpathSync goes elsewhere for
  // the `..`, and Bun's does not, so the gate cannot see it. On Windows elsewhere is where the system itself goes.
  if (process.platform !== "win32") {
    mkdirSync(join(dir, "volume", "data"), { recursive: true });
    symlinkSync("volume/data", join(dir, "data"));
    symlinkSync("data/../linked.libredb", join(dir, "link"));
    const linked = open({ path: join(dir, "link") });
    assert.throws(() => open({ path: join(dir, "volume", "linked.libredb") }), { code: "LOCKED" });
    linked.close();
  }

  // Reopen: everything written above must have survived through the WAL.
  const reopened = open({ path });
  assert.equal(kv(reopened).get("greeting"), "hello from node");
  assert.deepEqual(doc(reopened, "notes").get("n1"), { text: "smoke" });
  assert.deepEqual(table(reopened, "people", {
    primaryKey: "id",
    columns: { id: "string", name: "string" },
  }).get("p1"), { id: "p1", name: "Ada" });
  reopened.close();

  // One pass of the CLI entry under Node, against the same database.
  const get = () =>
    execFileSync(process.execPath, ["dist/cli/main.js", "get", path, "greeting"], { encoding: "utf8" }).trim();
  assert.equal(get(), "hello from node");

  // Node reads less than 2 GiB in one call and Bun more, so the gate cannot see this one either. The file grows by the
  // start of a commit that a crash cut short: its length, the checksum of that, and a hole, which takes no disk space.
  const cut = Buffer.alloc(8, 0xff);
  cut.writeUInt32BE(crc32(cut.subarray(0, 4)), 4);
  appendFileSync(path, cut);
  truncateSync(path, 2 ** 31);
  assert.equal(get(), "hello from node");
  const grown = open({ path });
  assert.equal(kv(grown).get("greeting"), "hello from node");
  grown.close();

  console.log("node smoke: ok (open, lenses, lock, reopen, the CLI, and a file of 2 GiB all behaved under Node)");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
