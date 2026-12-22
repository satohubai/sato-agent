// Test only: preloaded (node --import) into a spawned CLI. It writes one line to SATO_TEST_RUN_LOG for every module the run loads
// ("load <file url>"), every path under SATO_TEST_WATCH that it touches through node:fs ("file <name> <path>") and every connection or
// request it tries ("net <what>"). No request leaves this computer: fetch answers from SATO_TEST_FETCH_ANSWER, or fails.
import fs from "node:fs";
import net from "node:net";
import { register, syncBuiltinESMExports } from "node:module";

const LOG = process.env.SATO_TEST_RUN_LOG;
const WATCH = process.env.SATO_TEST_WATCH;
const append = fs.appendFileSync;
const note = (line) => append(LOG, `${line}\n`);

register(`data:text/javascript,${encodeURIComponent(`
import { appendFileSync } from "node:fs";
export async function load(url, context, next) {
  appendFileSync(${JSON.stringify(LOG)}, "load " + url + "\\n");
  return next(url, context);
}`)}`);

const watch = (holder, prefix = "") => {
  for (const [name, fn] of Object.entries(holder)) {
    if (typeof fn !== "function" || /^[A-Z_]/.test(name)) continue;
    holder[name] = function (...args) {
      if (typeof args[0] === "string" && args[0].startsWith(WATCH)) note(`file ${prefix}${name} ${args[0]}`);
      return fn.apply(this, args);
    };
    Object.assign(holder[name], fn);
  }
};
watch(fs);
watch(fs.promises, "promises.");
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  note("net connect");
  return connect.apply(this, args);
};
syncBuiltinESMExports();
globalThis.fetch = async (url) => {
  note(`net fetch ${url}`);
  const answer = process.env.SATO_TEST_FETCH_ANSWER;
  if (!answer) throw new TypeError("fetch failed");
  return new Response(answer, { status: 200, headers: { "content-type": "application/json" } });
};
