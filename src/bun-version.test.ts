/**
 * bun-version.test.ts: the gate refuses any Bun but the one .bun-version pins.
 *
 * Formatting, linting and type checking are built into Bun, so the Bun version decides their
 * verdict. Their package.json scripts run scripts/check-bun-version.ts first, and this pins what
 * that check does, by running it as a subprocess against a pin of its own.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

const dirs: string[] = [];
const script = join(import.meta.dir, "..", "scripts", "check-bun-version.ts");

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const checkAgainst = (pin: string): { exitCode: number | null; stderr: string } => {
  const dir = mkdtempSync(join(tmpdir(), "libredb-pin-"));
  dirs.push(dir);
  writeFileSync(join(dir, ".bun-version"), `${pin}\n`);
  const proc = Bun.spawnSync([process.execPath, script], { cwd: dir });
  return { exitCode: proc.exitCode, stderr: proc.stderr.toString() };
};

test("the pinned Bun passes without output", () => {
  expect(checkAgainst(Bun.version)).toEqual({ exitCode: 0, stderr: "" });
});

test("another Bun is refused, and the message names both versions", () => {
  const { exitCode, stderr } = checkAgainst("0.0.1");
  expect(exitCode).toBe(1);
  expect(stderr).toContain("0.0.1");
  expect(stderr).toContain(Bun.version);
});
