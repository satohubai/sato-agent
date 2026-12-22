// For test/notify.test.js: a webhook receiver that never answers. Each request to it first writes down what was already on disk
// (the outbox and the ledger), then hangs until the sender gives up. Loaded after no-network.mjs; nothing leaves the process.

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const refused = globalThis.fetch;
const read = (...parts) => {
  try {
    return readFileSync(join(process.env.SATO_AGENT_HOME, ...parts), "utf8");
  } catch {
    return "";
  }
};

globalThis.fetch = (url, init = {}) => {
  if (!String(url).startsWith("https://hooks.example.com/")) return refused(url, init);
  appendFileSync(process.env.NOTIFY_SEEN, `${JSON.stringify({ body: init.body, outbox: read("notify", "outbox.jsonl"), ledger: read("ledger.jsonl") })}\n`);
  return new Promise((_resolve, reject) => {
    const keep = setTimeout(() => {}, 30_000);
    init.signal?.addEventListener("abort", () => {
      clearTimeout(keep);
      reject(init.signal.reason);
    });
  });
};
