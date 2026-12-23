// A transport spy for the practice tests: every HTTP request and socket a CLI run makes is written to PRACTICE_SPY_LOG. It sits
// under the kit's own guard (this is loaded first, the guard wraps it), so what is logged is what would have left the process.
// Requests to this computer go through; everything else is answered here with a 599 and never sent.

import { appendFileSync } from "node:fs";
import net from "node:net";

const log = (row) => appendFileSync(process.env.PRACTICE_SPY_LOG, `${JSON.stringify(row)}\n`);
const local = (host) => ["127.0.0.1", "localhost", "::1", "[::1]"].includes(String(host));
const real = globalThis.fetch;

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol === "data:") return real(input, init);
  const body = typeof init.body === "string" ? init.body : input instanceof Request ? await input.clone().text() : "";
  log({ kind: "fetch", method: init.method ?? input.method ?? "GET", url: url.href, host: url.hostname, body });
  if (local(url.hostname)) return real(input, init);
  return new Response("not sent: practice spy", { status: 599 });
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === "object" && first !== null ? (first.host ?? (first.path ? "path" : "localhost")) : typeof args[1] === "string" ? args[1] : "localhost";
  if (!local(host) && host !== "path") {
    log({ kind: "socket", host });
    throw new Error("not connected: practice spy");
  }
  return connect.apply(this, args);
};
