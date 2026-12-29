// scripts/node-smoke.mjs — the Node-runtime smoke test behind CI's node-smoke
// job. The gate runs on Bun; this is the minimum proof that the BUILT package
// actually works on the Node version package.json declares (engines >= 22):
// open a file-backed database, write through each lens, hit the exclusive
// lock, also by a link, reopen, read everything back, compile the types, and read everything again once the file has
// passed 2 GiB. Then let the stack run out in the middle of a write. Run with
// `node scripts/node-smoke.mjs` after `bun run build`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";

const { open, kv, doc, table, version, LibreDbError, nodeFileSystem } = await import("../dist/index.js");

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

  // From CommonJS, which is what `npm init` makes of a project: Node can require() an ES module since 22.12.
  assert.equal(createRequire(import.meta.url)("@libredb/libredb").version, version);

  // One pass of the CLI entry under Node, against the same database.
  const cli = (...args) => execFileSync(process.execPath, ["dist/cli/main.js", ...args], { encoding: "utf8" }).trim();
  const get = () => cli("get", path, "greeting");
  assert.equal(get(), "hello from node");
  assert.match(cli("doctor", path), /integrity: {2}ok, 3 keys\n {2}torn tail: {2}none\n/); // throws at any code but 0

  // The types stand on their own: they compile in a strict project that has no @types/node and checks the declarations
  // of its packages. This project has Node's types and skips declarations, so the gate cannot see one that needs them.
  const strict = "--ignoreConfig --noEmit --strict --skipLibCheck false --module nodenext --target es2024 --lib es2024";
  const tsc = ["node_modules/typescript/bin/tsc", ...strict.split(" "), "dist/index.d.ts", "dist/browser.d.ts"];
  execFileSync(process.execPath, tsc, { stdio: "inherit" });

  // A file longer than Node reads in one call must open. Bun reads more, so the gate cannot see this. It grows by the
  // start of a commit that a crash cut short: its length, the checksum of that, and a hole, which takes no disk space.
  const cut = Buffer.alloc(8, 0xff);
  cut.writeUInt32BE(crc32(cut.subarray(0, 4)), 4);
  appendFileSync(path, cut);
  truncateSync(path, 2 ** 31);
  assert.equal(get(), "hello from node");
  const grown = open({ path });
  assert.equal(kv(grown).get("greeting"), "hello from node");
  grown.close();

  // The stack can run out in the middle of a write, and a body may catch that and go on. Memory and file must agree
  // then. Each try has a kernel of its own and 8 bytes more on the stack. It fails when the journal has the write before
  // the store. It does not show that the entry for the journal has to be made before the change: made after it, the
  // check passes on Node 22, 24 and 26 as well (measured 2026-12-28), because the change nearly always takes more stack.
  const bytes = (text) => new TextEncoder().encode(text);
  const rows = (name, count) => Array.from({ length: count }, (_, i) => bytes(`${name}:${i}`));
  const names = (store) => store.transact((tx) => [...tx.getRange(bytes(""), bytes("~"))].map((row) => String(row.key)));
  const filled = join(dir, "filled.libredb");
  const first = open({ path: filled });
  first.transact((tx) => rows("old", 1000).forEach((key) => tx.set(key, key)));
  first.close();
  const kernels = await Promise.all(Array.from({ length: 32 }, (_, i) => import(`../dist/core.js?${i}`)));
  for (const [i, kernel] of kernels.entries()) {
    const options = { path: join(dir, `full-stack-${i}.libredb`), fs: nodeFileSystem() };
    copyFileSync(filled, options.path);
    const store = kernel.open(options);
    const write = i % 2 === 0 ? (tx, key) => tx.set(key, key) : (tx, key) => tx.delete(key);
    const keys = rows(i % 2 === 0 ? "new" : "old", 32);
    for (const key of keys.splice(0, 3)) store.transact((tx) => write(tx, key));
    store.transact((tx) => {
      const down = () => {
        try {
          down();
        } catch {}
        try {
          if (keys.length > 0) write(tx, keys.pop());
        } catch {}
      };
      down(...Array(i).fill(0));
    });
    const memory = names(store);
    store.close();
    const again = kernel.open(options);
    assert.deepEqual(names(again), memory, `a write at the end of the stack, try ${i}`);
    again.close();
  }

  console.log(
    "node smoke: ok (open, lenses, lock, reopen, the CLI, the types, a file of 2 GiB, and a stack that runs out in a " +
      "write all behaved under Node)",
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
