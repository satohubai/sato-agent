// No test reaches a real network. Loaded by test/approval-preload.js into every test process, and given to every process a test
// starts (also one with a clean env of its own). A connection to any host but this computer FAILS before anything leaves, is
// written to stderr, and is appended to SATO_TEST_GUARD_LOG when a run names one and the process has that variable.
//
// The live runs keep working, each by the switch it already has:
//   SATO_AGENT_LIVE_READ=1                                read-only checks against mainnet (npm run test:live-read)
//   SATO_AGENT_FORK=1                                     anvil fork runs (npm run test:fork)
//   SATO_AGENT_HL_TESTNET=1 + SATO_AGENT_HL_TESTNET_KEYS  the Hyperliquid testnet run, and only the testnet's own host.
// SATO_AGENT_HL_TESTNET=1 on its own is NOT an opt-in: most perps tests set it to choose the testnet and answer it with a fake.
//
// Helper, not a test.
import { appendFileSync } from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const SELF = import.meta.url;
const IMPORT = `--import=${SELF}`;
const HL_TESTNET_HOST = "api.hyperliquid-testnet.xyz";

const loopback = (host) => /^(localhost|::1|::|0\.0\.0\.0|::ffff:127(\.\d+){3}|127(\.\d+){3})$/i.test(host) || /\.localhost$/i.test(host);

function allowed(host) {
  if (loopback(host)) return true;
  if (process.env.SATO_AGENT_LIVE_READ === "1" || process.env.SATO_AGENT_FORK === "1") return true;
  return process.env.SATO_AGENT_HL_TESTNET === "1" && Boolean(process.env.SATO_AGENT_HL_TESTNET_KEYS) && !process.env.CI && host === HL_TESTNET_HOST;
}

/** Where a Socket#connect call goes: { host, port }, or null for a pipe or a unix socket (both on this computer). */
function target(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === "object" && first !== null) return first.path ? null : { host: String(first.host || "localhost"), port: first.port };
  if (typeof first === "string" && !/^\d+$/.test(first)) return null;
  return { host: typeof args[1] === "string" ? args[1] : "localhost", port: first };
}

// A node child is given the guard as an argument, so that the environment it was given is left exactly as it was (the extension
// tests look at it). Such a process does not write to its environment here either.
const byArgument = process.execArgv.includes(IMPORT);
// The test file this process belongs to, handed to its children so a caught connection names the test.
if (!byArgument) process.env.SATO_TEST_GUARD_FILE ??= process.argv[1] ?? "";

const connect = net.Socket.prototype.connect;
/** Records a refused connection and returns the error for it. */
function refusal(host, port) {
  const message = `TEST NETWORK GUARD: refused a connection to ${host}:${port}`;
  process.stderr.write(`${message}\n`);
  if (process.env.SATO_TEST_GUARD_LOG) appendFileSync(process.env.SATO_TEST_GUARD_LOG, `${JSON.stringify({ host, port, test: process.env.SATO_TEST_GUARD_FILE, argv: process.argv.slice(1, 4) })}\n`);
  return Object.assign(new Error(message), { code: "ERR_TEST_NETWORK_GUARD" });
}

net.Socket.prototype.connect = function (...args) {
  const to = target(args);
  if (!to || allowed(to.host)) return connect.apply(this, args);
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const lookup = typeof options === "object" && options !== null ? options.lookup : undefined;
  if (typeof lookup !== "function" || net.isIP(to.host)) {
    // As a real refused connection arrives: an error on the socket. Thrown from here, it leaves some of undici's requests waiting for ever.
    const err = refusal(to.host, to.port);
    process.nextTick(() => this.destroy(err));
    return this;
  }
  // A name with a resolver of the caller's own: what it resolves to is what would be connected, so that is what is checked. The
  // caller's resolver may refuse first, with its own reason (the extension host refuses a private address this way).
  options.lookup = (hostname, opts, done) =>
    lookup(hostname, opts, (err, address, family) => {
      const other = err ? undefined : [address].flat().map((a) => a?.address ?? a).find((a) => !allowed(String(a)));
      if (other !== undefined) return done(refusal(`${to.host} (${other})`, to.port));
      return done(err, address, family);
    });
  try {
    return connect.apply(this, args); // the resolver is read and called inside this call
  } finally {
    options.lookup = lookup;
  }
};

/** `env` with this guard in NODE_OPTIONS, and the two names a caught connection is reported by. */
function guarded(env) {
  const options = String(env.NODE_OPTIONS ?? "");
  const more = { NODE_OPTIONS: options.includes(SELF) ? options : `${options} ${IMPORT}`.trim() };
  for (const name of ["SATO_TEST_GUARD_LOG", "SATO_TEST_GUARD_FILE"]) if (env[name] === undefined && process.env[name] !== undefined) more[name] = process.env[name];
  return { ...env, ...more };
}

// A child that inherits this process's env gets the guard from here; a child given an env of its own gets it below.
if (!byArgument) Object.assign(process.env, guarded(process.env));

const isNode = (file) => file === process.execPath || /(^|[/\\])node(\.exe)?$/.test(String(file));

/** The guard put into one child_process call: as an argument for a node child, else into the env the call names. */
function guardCall(args) {
  if (isNode(args[0])) {
    if (Array.isArray(args[1])) args[1] = [IMPORT, ...args[1]];
    else args.splice(1, 0, [IMPORT]);
    return args;
  }
  const at = args.findIndex((a, i) => i > 0 && a && typeof a === "object" && !Array.isArray(a) && a.env);
  if (at !== -1) args[at] = { ...args[at], env: guarded(args[at].env) };
  return args;
}

const PATCHED = Symbol.for("sato-agent.test.network-guard");
if (!childProcess[PATCHED]) {
  childProcess[PATCHED] = true;
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
    const real = childProcess[name];
    const wrapped = function (...args) {
      return real.apply(this, guardCall(args));
    };
    // execFile and exec carry their own promisified forms; keep them, guarded the same way.
    for (const key of Object.getOwnPropertySymbols(real)) {
      const value = real[key];
      wrapped[key] = typeof value !== "function" ? value : (...args) => value(...guardCall(args));
    }
    childProcess[name] = wrapped;
  }
  syncBuiltinESMExports();
}
