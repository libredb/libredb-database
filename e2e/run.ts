/**
 * run.ts - runs the built package in real browsers: `bun run e2e` in all three, `bun run e2e firefox` in one.
 *
 * It bundles the page and the Worker as an application would, serves them on 127.0.0.1, which browsers count as secure,
 * and starts each engine with an empty profile. See docs/BROWSER.md, section 9, for what this covers and what not.
 */
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statfsSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { chromium, firefox, webkit, type BrowserContext, type Page } from "playwright";

import { mulberry32 } from "../src/sim/prng.ts";
import type { Args, Order } from "./shared.ts";

const engines = { chromium, firefox, webkit };
type Engine = keyof typeof engines;

/** Ends a scenario that hangs. It is not there to judge speed: a CI runner can be seven times slower than usual. */
const LIMIT = 5 * 60_000;

const repository = resolve(import.meta.dir, "..");

const bundle = async (entry: string): Promise<string> => {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, entry)],
    root: repository,
    target: "browser",
    // Bun also reads the tsconfig.json nearest to a file, and the one in this folder leads the package's name to src/.
    // With the root's, the name goes through the export map, as it does for an application.
    tsconfig: join(repository, "tsconfig.json"),
    metafile: true,
  });
  const inputs = Object.keys(built.metafile?.inputs ?? {});
  if (!inputs.includes("dist/browser.js") || inputs.some((input) => input.startsWith("src/"))) {
    throw new Error(`${entry} has to be bundled with dist/ and without src/, but it has ${inputs.join(", ")}`);
  }
  return (built.outputs[0] as Blob).text();
};

const [page, worker] = await Promise.all([bundle("page.ts"), bundle("worker.ts")]);
const script = { headers: { "content-type": "text/javascript" } };
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  routes: {
    "/": new Response('<!doctype html><title>e2e</title><script type="module" src="/page.js"></script>', {
      headers: { "content-type": "text/html" },
    }),
    "/page.js": new Response(page, script),
    "/worker.js": new Response(worker, script),
  },
  fetch: () => new Response(null, { status: 404 }),
});

/** A folder that goes with this process, whenever that ends and however, except by SIGKILL. */
const temporaryIn = (parent: string): string => {
  const folder = mkdtempSync(join(parent, "libredb-e2e-"));
  process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
  return folder;
};
const temporary = temporaryIn(tmpdir());
// Playwright closes its browsers at these. It ends the process only at SIGINT and only while a browser runs, and a signal
// that nobody handles leaves the folders behind.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(1));

/** For persist() Firefox asks the user, and here is none to answer. With these it is as if one had said yes. */
const firefoxUserPrefs = { "dom.storageManager.prompt.testing": true, "dom.storageManager.prompt.testing.allow": true };

interface Browser {
  readonly context: BrowserContext;
  readonly page: Page;
}

/** An engine with the page open. WebKit has OPFS only with a profile on the disk, so all of them get one. */
const start = async (engine: Engine, profile: string, onOrder: (order: Order) => void = () => {}): Promise<Browser> => {
  mkdirSync(profile, { recursive: true });
  const context = await engines[engine].launchPersistentContext(profile, { headless: true, firefoxUserPrefs });
  const page = await context.newPage();
  await page.exposeFunction("toDriver", onOrder);
  await page.goto(server.url.href);
  return { context, page };
};

const within = <T>(work: Promise<T>): Promise<T> =>
  Promise.race([
    work,
    Bun.sleep(LIMIT).then(() => {
      throw new Error("no answer");
    }),
  ]);

/** Run one scenario on the page. */
const ask = async (page: Page, title: string, args: Args): Promise<string> => {
  const answer = await page.evaluate(([title, args]) => globalThis.e2e.run(title, args), [title, args] as const);
  if ("error" in answer) throw new Error(answer.error);
  return answer.note;
};

/** The seed of what is left to chance: when the browser is killed. */
const seed = Number(process.env["E2E_SEED"] ?? Math.floor(Math.random() * 2 ** 32));

/** How each engine's quota is used up, and what it says then. For the other two see quota(). */
const quotas: Record<Engine, Args> = {
  chromium: { cause: "QuotaExceededError" },
  firefox: { cause: "INCOMPLETE_WRITE" },
  // An origin gets 1000 MiB in Playwright's build. Files without content count, so it takes no time to use them up; two,
  // because WebKit asks for more than a file's length and refuses a single one of this size. When something was refused,
  // the build lowers the quota to 5 MiB (navigator.storage.estimate() says so), and a handle writes nothing more.
  webkit: { cause: "QuotaExceededError", ballast: [900_000_000, 120_000_000], fullForGood: true },
};

const quota = async (engine: Engine, folder: string): Promise<string> => {
  const profile = join(folder, "profile");
  mkdirSync(profile);
  if (engine === "firefox") {
    // In KiB. As a preference given to Playwright it comes after the storage has started, and does nothing.
    const limit = 'user_pref("dom.quotaManager.temporaryStorage.fixedLimit", 10240);\n';
    writeFileSync(join(profile, "user.js"), limit);
  }
  const { context, page } = await start(engine, profile);
  if (engine === "chromium") {
    const session = await context.newCDPSession(page);
    const { origin } = server.url;
    await session.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 10 * 2 ** 20 });
  }
  return ask(page, "a commit past the quota is taken back", quotas[engine]);
};

/** Every process that has the profile on its command line, and all that they started. */
const processesOf = (profile: string): Set<string> => {
  const { stdout } = spawnSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { encoding: "utf8" });
  const processes = stdout.split("\n").map((line) => /^ *(\d+) +(\d+) (.*)$/.exec(line) ?? ["", "", "", ""]);
  const found = new Set<string>();
  for (let size = -1; size !== found.size;) {
    size = found.size;
    for (const [, pid, parent, args] of processes) {
      if (args?.includes(profile) || found.has(parent as string)) found.add(pid as string);
    }
  }
  return found;
};

/** SIGKILL for them, until there are none. The first ones can be given, because to find them takes time. */
const kill = async (profile: string, first = processesOf(profile)): Promise<void> => {
  for (let doomed = first; doomed.size > 0; doomed = processesOf(profile)) {
    for (const pid of doomed) {
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; // it is gone already
      }
    }
    await Bun.sleep(50);
  }
};

const KILLS = 10;
const kills = async (engine: Engine, folder: string): Promise<string> => {
  const profile = join(folder, "profile");
  const title = "nothing acknowledged is lost when the browser is killed";
  const random = mulberry32(seed);
  let acknowledged = 0;
  let cleared = 0;
  const waiting = new Map<Order, () => void>();
  const next = (order: Order): Promise<void> => new Promise((resolve) => waiting.set(order, resolve));
  const onOrder = (order: Order): void => {
    if (order === "cleared") cleared++;
    else if (typeof order === "string") waiting.get(order)?.();
    else if ("acknowledged" in order) acknowledged = order.acknowledged;
  };
  for (let round = 0; round < KILLS; round++) {
    const { page } = await start(engine, profile, onOrder);
    const running = ask(page, title, { acknowledged });
    // The scenario has no end of its own, so whatever ends it before the kill is an error.
    const unlessItEnds = (moment: Promise<void>): Promise<unknown> => Promise.race([running, moment]);
    await unlessItEnds(next("compacting"));
    const started = performance.now();
    await unlessItEnds(next("compacted"));
    const compaction = performance.now() - started;
    const processes = processesOf(profile);
    // Every other time in the middle of a compaction, which chance alone would seldom hit.
    if (round % 2 === 1) await unlessItEnds(next("compacting"));
    await unlessItEnds(Bun.sleep(random() * (round % 2 === 1 ? compaction : 200)));
    running.catch(() => {});
    await kill(profile, processes);
  }
  const { page } = await start(engine, profile, onOrder);
  await ask(page, title, { acknowledged, last: true });
  return `${KILLS} kills, ${acknowledged} writes acknowledged, ${cleared} times something to clear away`;
};

/** Leave this many bytes free on the file system that `directory` lies on. */
const fill = (directory: string, bytes: number): void => {
  const file = openSync(join(directory, "ballast"), "w");
  const free = (): number => {
    const { bavail, bsize } = statfsSync(directory);
    return bavail * bsize;
  };
  for (const piece of [2 ** 20, 2 ** 12]) {
    const data = new Uint8Array(piece).fill(1);
    while (free() >= bytes + piece) writeSync(file, data);
  }
  closeSync(file);
};

const causesOfFullDisk: Record<Engine, string> = {
  chromium: "QuotaExceededError",
  firefox: "INCOMPLETE_WRITE",
  webkit: "InvalidStateError",
};

const fullDisk = async (engine: Engine, folder: string): Promise<string> => {
  // The scenario fills it to the last byte, so it must never be the disk that everything else is on.
  const { blocks, bsize } = statfsSync(folder);
  if (blocks * bsize > 2 ** 30) {
    throw new Error(
      "E2E_SMALL_DISK has to name a directory on a file system of its own, of 1 GiB at most: this one would be filled",
    );
  }
  const { page } = await start(engine, join(folder, "profile"), (order) => {
    if (typeof order === "string") return;
    if ("fill" in order) fill(folder, order.fill);
    if ("free" in order) rmSync(join(folder, "ballast"));
  });
  return ask(page, "a commit that finds the disk full is taken back", { cause: causesOfFullDisk[engine] });
};

/** Give a scenario a folder of its own in `parent`, and end the browsers that it leaves. */
const inFolder = async (parent: string, scenario: (folder: string) => Promise<string>): Promise<string> => {
  const folder = temporaryIn(parent);
  try {
    return await within(scenario(folder));
  } finally {
    await kill(folder);
    rmSync(folder, { recursive: true, force: true });
  }
};

let failed = 0;
/** Run a scenario and print its line. */
const report = async (title: string, scenario: () => Promise<string>): Promise<void> => {
  const started = performance.now();
  let [result, note] = ["ok  ", ""];
  try {
    note = await scenario();
  } catch (error) {
    failed++;
    [result, note] = ["FAIL", (error as Error).message];
  }
  const time = `${Math.round(performance.now() - started)} ms`;
  console.log(`  ${result}  ${title.padEnd(56)}${time.padStart(9)}  ${note.replaceAll("\n", "\n        ")}`.trimEnd());
};

console.log(`seed ${seed}, set E2E_SEED to use it again`);
const only = process.argv.slice(2);
const unknown = only.filter((name) => !Object.hasOwn(engines, name));
if (unknown.length > 0)
  throw new Error(`no such engine: ${unknown.join(", ")}; there are ${Object.keys(engines).join(", ")}`);

for (const engine of Object.keys(engines) as Engine[]) {
  if (only.length > 0 && !only.includes(engine)) continue;
  let browser: Browser;
  try {
    browser = await start(engine, join(temporary, engine));
  } catch (error) {
    failed++;
    console.log(`${engine}\n  FAIL  it did not start. To install it: bunx playwright install --with-deps ${engine}`);
    console.log((error as Error).message);
    continue;
  }
  const { context, page } = browser;
  console.log(`${engine} ${context.browser()?.version()}`);
  for (const title of await within(page.evaluate(() => globalThis.e2e.titles()))) {
    await report(title, () => within(ask(page, title, {})));
  }
  await context.close();
  await report("a commit past the quota is taken back", () => inFolder(temporary, (folder) => quota(engine, folder)));
  await report("nothing acknowledged is lost when the browser is killed", () =>
    inFolder(temporary, (folder) => kills(engine, folder)),
  );
  const title = "a commit that finds the disk full is taken back";
  const disk = process.env["E2E_SMALL_DISK"];
  if (disk === undefined) console.log(`  --    ${title.padEnd(56)}not run (E2E_SMALL_DISK is not set)`);
  else await report(title, () => inFolder(disk, (folder) => fullDisk(engine, folder)));
}

await server.stop(true);
process.exit(failed > 0 ? 1 : 0);
