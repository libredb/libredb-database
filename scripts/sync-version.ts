// Single source of truth for the version is package.json. This propagates it to
// the places that must agree: the exported `version` constant in src/core.ts (so
// `changeset version`, which only touches package.json + CHANGELOG, cannot leave
// the public API reporting a stale version), the `version` field in jsr.json (the
// JSR manifest, which carries its own version), and every version that a reader can
// copy from the documents: an esm.sh address (`libredb@1.2.3`) or an image tag
// (`libredb:1.2.3`). Those must never drift behind a release, because 0.1.3 empties
// a file of today, the library when it opens it and the CLI with its first write.
// The tests in core.test.ts are the backstop if this ever fails to run.
//
// Kept OUT of src/core.ts (no runtime package.json read in the guarded core)
// and out of the gate; it runs only in the release flow (changeset:version).
import { readFileSync, writeFileSync } from "node:fs";
import pkg from "../package.json" with { type: "json" };

const corePath = new URL("../src/core.ts", import.meta.url);
const corePattern = /export const version = "[^"]*";/;
const coreBefore = readFileSync(corePath, "utf8");

if (!corePattern.test(coreBefore)) {
  throw new Error("sync-version: version export not found in src/core.ts");
}

writeFileSync(corePath, coreBefore.replace(corePattern, `export const version = "${pkg.version}";`));
console.log(`sync-version: src/core.ts version -> ${pkg.version}`);

const jsrPath = new URL("../jsr.json", import.meta.url);
const jsrPattern = /"version": "[^"]*"/;
const jsrBefore = readFileSync(jsrPath, "utf8");

if (!jsrPattern.test(jsrBefore)) {
  throw new Error("sync-version: version field not found in jsr.json");
}

writeFileSync(jsrPath, jsrBefore.replace(jsrPattern, `"version": "${pkg.version}"`));
console.log(`sync-version: jsr.json version -> ${pkg.version}`);

const pinPattern = /(libredb[@:])\d[\w.-]*/g;

for (const path of ["README.md", "docs/BROWSER.md", "docs/DOCKER.md"]) {
  const docPath = new URL(`../${path}`, import.meta.url);
  const docBefore = readFileSync(docPath, "utf8");

  if (docBefore.search(pinPattern) === -1) {
    throw new Error(`sync-version: no pinned version found in ${path}`);
  }

  writeFileSync(
    docPath,
    docBefore.replace(pinPattern, (_, name: string) => `${name}${pkg.version}`),
  );
  console.log(`sync-version: ${path} pins -> ${pkg.version}`);
}
