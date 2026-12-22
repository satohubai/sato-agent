// Test only: preloaded (node --import) into a spawned CLI by test/price-preview.test.js. It answers the network from
// SATO_TEST_PRICE and writes down, in the file named by SATO_TEST_SPY_LOG, everything the command did that a price preview
// must not do. Nothing in src/ knows about this.
//
//   SATO_TEST_PRICE  JSON: { now, throw: "timeout" | "down", http, headers, text, repeat, path }: Sato Hub's one answer (`text`, `repeat` times), and the clock.
//                    `path`: the one address that answers (test/research.test.js: "/api/mcp"); without it, the price preview's
//   SATO_TEST_HUB    JSON: { jwks }: the test key, pinned for this process (pin-test-key-hooks.mjs) and served as the JWKS
//
// The log: { fetches: [{ url, method, headers, body }], calls: ["wallet.js:loadWallet", ...], home: ["readFileSync <path>", ...],
// writes: ["mkdirSync <path>", ...], keys: ["sign", ...] }.
//   calls   every exported function of the modules that hold the wallet, the limits, the approvals, the ledger and the swap note
//   home    any filesystem call at all on a path in the agent's folder, or in the default one
//   writes  any filesystem call that writes, on any path
//   keys    signing, or loading a private key, through node:crypto
import crypto from "node:crypto";
import fs from "node:fs";
import { register, syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

const log = { fetches: [], calls: [], home: [], writes: [], keys: [] };
globalThis.__satoTestCall = (name) => log.calls.push(name);
register("./price-spy-hooks.mjs", import.meta.url);
register("./pin-test-key-hooks.mjs", import.meta.url);

const save = fs.writeFileSync;
process.on("exit", () => save(process.env.SATO_TEST_SPY_LOG, JSON.stringify(log)));

const homes = [process.env.SATO_AGENT_HOME, join(homedir(), ".sato-agent")].filter(Boolean);
const WRITES = /^(write|append|mkdir|mkdtemp|rename|unlink|rm|rmdir|copyFile|cp|link|symlink|truncate|ftruncate|chmod|fchmod|lchmod|utimes|futimes|lutimes|chown|createWriteStream)/;
const watch = (target, prefix = "") => {
  for (const [name, real] of Object.entries(target)) {
    if (typeof real !== "function" || /^[A-Z_]/.test(name)) continue;
    const spy = function (...args) {
      const paths = args.slice(0, 2).filter((a) => typeof a === "string" || a instanceof URL).map(String);
      const where = `${prefix}${name} ${paths[0] ?? ""}`;
      if (paths.some((p) => homes.some((h) => p.startsWith(h)))) log.home.push(where);
      const opensToWrite = /^open(Sync)?$/.test(name) && (typeof args[1] === "string" ? /[wa+]/.test(args[1]) : typeof args[1] === "number" && (args[1] & 3) !== 0);
      // Descriptor 1 and 2 are the terminal.
      if ((WRITES.test(name) && args[0] !== 1 && args[0] !== 2) || opensToWrite) log.writes.push(where);
      return Reflect.apply(real, this, args);
    };
    target[name] = Object.defineProperties(spy, Object.getOwnPropertyDescriptors(real));
  }
};
watch(fs.promises, "promises.");
watch(fs);
for (const name of ["sign", "createSign", "createPrivateKey", "generateKeyPairSync", "generateKeyPair"]) {
  const real = crypto[name];
  crypto[name] = (...args) => {
    log.keys.push(name);
    return real(...args);
  };
}
syncBuiltinESMExports();

const plan = JSON.parse(process.env.SATO_TEST_PRICE || "{}");
// Fixed, so an age on screen does not depend on how busy the machine is.
if (plan.now) Date.now = () => plan.now;
globalThis.fetch = async (input, init = {}) => {
  const url = input instanceof Request ? input.url : String(input);
  log.fetches.push({ url, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers ?? {})), body: init.body ?? null });
  if (url === "https://satohub.ai/.well-known/jwks.json") return new Response(JSON.stringify(JSON.parse(process.env.SATO_TEST_HUB).jwks), { status: 200 });
  if (new URL(url).pathname !== (plan.path ?? "/api/swap/preview")) throw new TypeError("offline test: no network");
  if (plan.throw === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  if (plan.throw) throw new TypeError("fetch failed");
  return new Response((plan.text ?? "").repeat(plan.repeat ?? 1), { status: plan.http ?? 200, headers: plan.headers ?? {} });
};
