// Refuses any Bun but the one .bun-version pins. The format, lint and typecheck scripts run it
// first: all three tools are built into Bun, so another version could give another verdict.
//
// It also stops an endless loop. Before Bun 1.5 `bun lint` is not built in, so `bun lint --no-script`
// runs the lint script again; that script starts with this check, which ends the chain at once.
import { readFileSync } from "node:fs";

const pinned = readFileSync(".bun-version", "utf8").trim();

if (Bun.version !== pinned) {
  console.error(`Bun ${Bun.version} is running, but .bun-version pins ${pinned}. Install that version and try again.`);
  process.exit(1);
}
