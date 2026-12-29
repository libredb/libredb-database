/**
 * page.ts - the scenarios of the main thread, and the page's side of the Worker's: it starts them and passes on what
 * they and the driver say to each other. The driver calls e2e.titles() and e2e.run().
 */
import { open } from "@libredb/libredb/browser";

import { check, everyLens, run, same, type Answer, type Args, type Order, type Scenario } from "./shared.ts";

/** What a Worker posts. */
type Message = { readonly titles: string[] } | { readonly order: Order } | { readonly answer: Answer };

declare global {
  /** Made by the driver, and carries an order out. */
  var toDriver: (order: Order) => Promise<void>;
  var e2e: {
    readonly titles: () => Promise<string[]>;
    readonly run: (title: string, args: Args) => Promise<Answer>;
  };
}

const scenarios: Record<string, Scenario> = {
  "in memory on the main thread"() {
    check(typeof document === "object", "this is not the main thread");
    const db = open();
    everyLens(db);
    db.close();
  },

  async "persist() resolves to a boolean"() {
    const granted = await navigator.storage.persist();
    same(typeof granted, "boolean", "what persist() resolves to");
    return `it is ${granted}`;
  },
};

/** Start a Worker with this name and return its last message. */
const inWorker = (name: string): Promise<Exclude<Message, { order: Order }>> =>
  new Promise((resolve) => {
    const worker = new Worker("/worker.js", { type: "module", name });
    const end = (message: Exclude<Message, { order: Order }>): void => {
      worker.terminate();
      resolve(message);
    };
    worker.addEventListener("message", ({ data }: MessageEvent<Message>) => {
      if (!("order" in data)) end(data);
      else void globalThis.toDriver(data.order).then(() => worker.postMessage("done"));
    });
    worker.addEventListener("error", (event) => end({ answer: { error: `the Worker failed: ${event.message}` } }));
  });

globalThis.e2e = {
  async titles() {
    const message = await inWorker("");
    if (!("titles" in message)) throw new Error(JSON.stringify(message));
    return [...message.titles, ...Object.keys(scenarios)];
  },
  async run(title, args) {
    const scenario = scenarios[title];
    if (scenario !== undefined) return run(scenario, title, args);
    const message = await inWorker(JSON.stringify([title, args]));
    return "answer" in message ? message.answer : { error: "the Worker answered with its titles" };
  },
};
