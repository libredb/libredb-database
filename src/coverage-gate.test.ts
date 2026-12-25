/**
 * coverage-gate.test.ts: the coverage threshold in bunfig.toml is enforced, not just declared.
 *
 * Bun ignores a threshold key it does not know without a warning, so a misspelled key turns the
 * gate off while the config still reads as 100%. Only a real run shows the difference, so this
 * runs `bun test` as a subprocess under a copy of the repo's own bunfig.toml.
 */
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

/** Run a passing one-test suite that calls sign() once per argument, in a project of its own. */
const runSuite = (...args: number[]): { exitCode: number | null; output: string } => {
  const dir = mkdtempSync(join(tmpdir(), "libredb-coverage-"));
  dirs.push(dir);
  copyFileSync(join(import.meta.dir, "..", "bunfig.toml"), join(dir, "bunfig.toml"));
  writeFileSync(
    join(dir, "sign.ts"),
    "export function sign(n: number): number {\n  if (n < 0) {\n    return -1;\n  }\n  return 1;\n}\n",
  );
  const calls = args.map((n) => `  expect(Math.abs(sign(${n}))).toBe(1);\n`).join("");
  writeFileSync(
    join(dir, "sign.test.ts"),
    `import { expect, test } from "bun:test";\nimport { sign } from "./sign.ts";\ntest("sign", () => {\n${calls}});\n`,
  );
  const proc = Bun.spawnSync([process.execPath, "test"], { cwd: dir });
  return { exitCode: proc.exitCode, output: proc.stdout.toString() + proc.stderr.toString() };
};

test("a green suite that leaves one line uncovered fails the run", () => {
  const { exitCode, output } = runSuite(1);
  expect(output).toContain("0 fail"); // the suite itself passed, so only the threshold can fail it
  expect(exitCode).toBe(1);
});

test("a green suite that covers every line passes the run", () => {
  expect(runSuite(1, -1).exitCode).toBe(0);
});
