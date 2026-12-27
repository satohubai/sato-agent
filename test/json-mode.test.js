// `--json` on every command (W7-5), with the real CLI and no network. The table below has one line per command; src/commands.js is the
// list the CLI itself uses, and the first test reads bin/sato-agent.js, so a command added without a line in both fails here.
//
// For every document: stdout is one JSON object and nothing else, its exit code is the process's own and one the command documents, and
// it holds no private key (in any form this kit prints) and no approval code that was asked for in this home.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COMMANDS, READS_LEDGER, findCommand } from "../src/commands.js";
import * as errors from "../src/errors.js";
import { NeedsApproval, Pending, PlainError, Refused, UsageError, errorShape, unknownOutcome } from "../src/errors.js";
import { machineMode, wantsJson } from "../src/machine.js";
import { NOTHING_HAPPENED, codeAsked, jsonOf } from "./helpers.js";
import { cliSource } from "./cli-source.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const SOURCE = `${cliSource()}/** Every error line passes here`;
const stub = (f) => pathToFileURL(fileURLToPath(new URL(`./stubs/${f}`, import.meta.url))).href;
const DEAD = "0x000000000000000000000000000000000000dEaD";

const newDir = () => join(mkdtempSync(join(tmpdir(), "sato-agent-json-")), "agent");
/** The real CLI in `dir`. Every fetch is refused before it leaves; the RPC and Sato Hub addresses point at a closed port. */
function cli(dir, args, { env = {}, preload = ["no-network.mjs"], input = "" } = {}) {
  const imports = ["--import=./test/approval-preload.js", ...preload.map((p) => `--import=${stub(p)}`)];
  return spawnSync(process.execPath, [...imports, BIN, ...args], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: dir, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/unreachable", SATO_AGENT_BASE_RPC: "http://127.0.0.1:9", SATO_AGENT_SOLANA_RPC: "http://127.0.0.1:9", ...(args.includes("--reveal") ? { SATO_TEST_TTY: "1" } : {}), ...env },
  });
}

/** A bot whose owner chose Base and Solana, small limits, and to be asked before every spend. */
const home = newDir();
for (const args of [["init"], ["policy", "set", "--chains", "base,solana", "--per-tx", "5", "--per-day", "50", "--approval", "ask"]]) {
  const r = cli(home, args);
  assert.equal(r.status, 0, r.stderr);
}

const KEY_LIKE = /(?<![0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-z])|(?<![0-9a-z])[1-9A-HJ-NP-Za-km-z]{80,90}(?![0-9a-z])/gi;
/** The backup as the owner reads it: the one text that holds this test wallet's keys, made when the file starts. */
const BACKUP = cli(home, ["backup", "--reveal"]).stdout;
const KEYS = (BACKUP.match(KEY_LIKE) ?? []).flatMap((k) => (k.startsWith("0x") ? [k, k.slice(2)] : [k]));
assert.ok(KEYS.length >= 3, "the test knows the Base key and the Solana key");
/** The approval codes that still work in `dir`. */
const codesOf = (dir) => (existsSync(join(dir, "approvals.json")) ? Object.entries(JSON.parse(readFileSync(join(dir, "approvals.json"), "utf8"))).filter(([, a]) => !a.used).map(([code]) => code) : []);

const RESULTS = { 0: ["ok", "unknown"], 1: ["error", "unknown"], 2: ["usage_error"], 3: ["refused"], 4: ["unknown"], 5: ["needs_approval"] };

/** The one check every document passes. Returns the parsed document. */
function machine(r, { dir = home, exits = [r.status], command } = {}) {
  let doc;
  assert.doesNotThrow(() => (doc = JSON.parse(r.stdout)), `stdout is not one JSON document: ${r.stdout.slice(0, 300)} | ${r.stderr.slice(0, 300)}`);
  const m = doc.sato_agent;
  assert.equal(m?.schema, 1);
  assert.equal(m.exit_code, r.status, "the document names the real exit code");
  assert.ok(exits.includes(r.status), `exit ${r.status} is not documented for this command (${exits}): ${r.stdout}${r.stderr}`);
  assert.ok(RESULTS[r.status].includes(m.result), `${m.result} with exit ${r.status}`);
  assert.equal(m.ok, m.result === "ok");
  if (command !== undefined) assert.equal(m.command, command);
  if (m.ok) assert.equal(m.error, null);
  else {
    assert.match(m.error.code, /^[a-z0-9_.-]+$/);
    assert.ok(m.error.message.length > 0);
    assert.ok(m.next, "a failure always names the next step");
  }
  if (m.next) {
    assert.ok(["agent", "owner"].includes(m.next.by));
    assert.ok(m.next.message.length > 0);
    if (m.next.by === "owner") assert.equal(m.next.args, null, "an owner's step is never a command for the agent");
    // The agent is only ever pointed at a command that reads.
    if (m.next.args) {
      assert.equal(findCommand(m.next.args.filter((a) => !a.startsWith("-"))).kind, "read", m.next.args.join(" "));
      assert.ok(m.next.args.includes("--json"));
    }
    // It never suggests a way past the owner.
    assert.doesNotMatch(JSON.stringify(m.next), /--approve|unpause|policy set|--per-tx|--per-day|raise/);
    if (m.command !== "backup") assert.doesNotMatch(JSON.stringify(m.next), /--reveal/);
  }
  const all = r.stdout + r.stderr;
  for (const key of KEYS) assert.ok(!all.includes(key), "a private key was printed");
  for (const code of codesOf(dir)) assert.ok(!all.includes(code), "an approval code was printed");
  assert.doesNotMatch(all, /--approve [0-9a-f]{8}/);
  return doc;
}

/**
 * One line per command: what it does here with good arguments (`exit`: the success or the refusal expected offline), and an argument it
 * does not accept. `bad` ends with exit 2 unless `badExit` says otherwise.
 */
const CASES = {
  init: { run: ["init"], exit: 0, bad: ["init", "--chain"] },
  backup: { run: ["backup"], exit: 0, bad: ["backup", "--reveal=yes"] },
  restore: { run: ["restore"], exit: 1, bad: ["restore", "--nope"] },
  "keys migrate": { run: ["keys", "migrate", "--to", "file"], exit: 0, bad: ["keys", "migrate", "--nope"] },
  repair: { run: ["repair"], exit: 0, bad: ["repair", "--nope"] },
  unpause: { run: ["unpause"], exit: 0, bad: ["unpause", "--nope"] },
  stop: { run: ["stop"], exit: 0, bad: ["stop", "now"], own: "stopped" }, // in a folder of its own: it would stop every case after it
  resume: { run: ["resume"], exit: 0, bad: ["resume", "--nope"] },
  address: { run: ["address"], exit: 0, bad: ["address", "--nope"] },
  balance: { run: ["balance"], exit: 0, bad: ["balance", "--nope"] },
  "policy show": { run: ["policy", "show"], exit: 0, bad: ["policy", "nope"], badCommand: null },
  "policy set": { run: ["policy", "set", "--per-tx", "4"], exit: 0, bad: ["policy", "set", "--per-tx"] },
  "policy cancel": { run: ["policy", "cancel"], exit: 0, bad: ["policy", "cancel", "--nope"] },
  send: { run: ["send", "--chain", "base", "--to", DEAD, "--amount", "1", "--skip-check"], exit: 5, bad: ["send"] },
  pay: { run: ["pay", "https://example.invalid/x", "--chain", "base", "--skip-check"], exit: 1, bad: ["pay"] },
  swap: { run: ["swap", "--chain", "polygon", "--from", "USDC", "--to", "ETH", "--amount", "1", "--skip-check"], exit: 3, bad: ["swap", "--from", "USDC"] },
  bridge: { run: ["bridge", "--chain", "base", "--to-chain", "arbitrum", "--asset", "USDC", "--amount", "1"], exit: 3, bad: ["bridge"] },
  "bridge status": { run: ["bridge", "status"], exit: 0, bad: ["bridge", "status", "--nope"] },
  mcp: { run: ["mcp"], exit: 2, bad: ["mcp", "extra"] }, // it speaks MCP on standard output, so --json is refused like every other option
  "mcp actions": { run: ["mcp", "actions"], exit: 0, bad: ["mcp", "actions", "maybe"] },
  "sell resolve": { run: ["sell", "resolve", "no-such-sale"], exit: 1, bad: ["sell", "resolve"] },
  "sell serve": { run: ["sell", "serve", "--price", "0.01", "--chain", "base", "--file", "/nonexistent/sold.txt"], exit: 1, bad: ["sell", "serve"] },
  "sell offer": { run: ["sell", "offer", "--price", "0.01", "--chain", "base"], exit: 0, bad: ["sell", "offer"] },
  "sell status": { run: ["sell", "status"], exit: 0, bad: ["sell", "status", "--nope"] },
  price: { run: ["price", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1"], exit: 1, bad: ["price"] },
  token: { run: ["token", DEAD, "--chain", "base"], exit: 3, bad: ["token"] },
  register: { run: ["register", "--name", "Test Bot", "--description", "test"], exit: 5, bad: ["register", "--nope"] },
  join: { run: ["join"], exit: 5, bad: ["join", "--via", "nope"] },
  "passport status": { run: ["passport", "status"], exit: 0, bad: ["passport", "status", "--nope"] },
  "passport pending": { run: ["passport", "pending"], exit: 1, bad: ["passport", "pending", "--nope"] },
  "passport keep": { run: ["passport", "keep"], exit: 1, bad: ["passport", "keep", "--passport", "nope"] },
  "passport cancel-claim": { run: ["passport", "cancel-claim"], exit: 1, bad: ["passport", "cancel-claim", "--passport", "nope"] },
  "passport issue-claim": { run: ["passport", "issue-claim"], exit: 1, bad: ["passport", "issue-claim", "--passport", "nope"] },
  "passport prove": { run: ["passport", "prove"], exit: 1, bad: ["passport", "prove", "--passport", "nope"] },
  "passport set-wallet": { run: ["passport", "set-wallet", "--agent-id", "77"], exit: 1, bad: ["passport", "set-wallet"] },
  check: { run: ["check", "./local"], exit: 1, bad: ["check"] },
  recommend: { run: ["recommend", "a payment agent"], exit: 1, bad: ["recommend"] },
  search: { run: ["search", "wallet"], exit: 1, bad: ["search"] },
  resource: { run: ["resource", "a-slug"], exit: 1, bad: ["resource"] },
  skills: { run: ["skills", "wallet"], exit: 1, bad: ["skills"] },
  preflight: { run: ["preflight", "https://github.com/a/b"], exit: 1, bad: ["preflight"] },
  "install-steps": { run: ["install-steps", "a-slug"], exit: 1, bad: ["install-steps"] },
  plan: { run: ["plan", "a payment agent"], exit: 1, bad: ["plan"] },
  agents: { run: ["agents", "trading"], exit: 1, bad: ["agents"] },
  changes: { run: ["changes", "--no-save"], exit: 1, bad: ["changes", "--since", "soon"] },
  "find-service": { run: ["find-service", "price data"], exit: 1, bad: ["find-service"] },
  add: { run: ["add", "a wallet"], exit: 1, bad: ["add", "a wallet", "--nope"] },
  create: { run: ["create", "an agent", "--dir", join(mkdtempSync(join(tmpdir(), "sato-agent-create-")), "p")], exit: 0, bad: ["create", "x", "--nope"] },
  "ext add": { run: ["ext", "add", "x", "--command", "/nonexistent"], exit: 3, bad: ["ext", "add", "--nope"] }, // local programs are off by default: ext_local_off
  "ext list": { run: ["ext", "list"], exit: 0, bad: ["ext", "list", "--nope"] },
  "ext show": { run: ["ext", "show", "nope"], exit: 2, bad: ["ext", "show", "--nope"] },
  "ext call": { run: ["ext", "call", "nope", "a-tool", "{}"], exit: 2, bad: ["ext", "call", "--nope"] },
  "ext review": { run: ["ext", "review", "nope"], exit: 2, bad: ["ext", "review", "--nope"] },
  "ext enable": { run: ["ext", "enable", "nope"], exit: 2, bad: ["ext", "enable", "--nope"] },
  "ext disable": { run: ["ext", "disable", "nope"], exit: 2, bad: ["ext", "disable", "--nope"] },
  "ext remove": { run: ["ext", "remove", "nope"], exit: 2, bad: ["ext", "remove", "--nope"] },
  "research market": { run: ["research", "market"], exit: 1, bad: ["research", "market", "--chain", "base"] },
  "research token": { run: ["research", "token", DEAD], exit: 1, bad: ["research", "token"] },
  "research economy": { run: ["research", "economy", "--venue", "x402"], exit: 1, bad: ["research", "economy", "--stage", "registered"] },
  "research trend": { run: ["research", "trend", "--venue", "erc8004", "--stage", "registered", "--chain", "Base"], exit: 1, bad: ["research", "trend"] },
  "research chain": { run: ["research", "chain", "base"], exit: 1, bad: ["research", "chain"] },
  "research contracts": { run: ["research", "contracts", "base"], exit: 1, bad: ["research", "contracts", "base", "--kind", "nope"] },
  "research number": { run: ["research", "number", "a-slug"], exit: 1, bad: ["research", "number", "Not A Slug"] },
  "research compare": { run: ["research", "compare", "--venue", "x402", "--stage", "answers_402", "--chains", "Base,Solana"], exit: 1, bad: ["research", "compare", "--venue", "x402", "--stage", "answers_402", "--chains", "Base,base"] },
  history: { run: ["history"], exit: 0, bad: ["history", "--since", "soon"] },
  proof: { run: ["proof"], exit: 0, bad: ["proof", "--nope"] },
  status: { run: ["status"], exit: 0, bad: ["status", "--nope"] },
  "sign pending": { run: ["sign", "pending"], exit: 0, bad: ["sign", "nope"], badCommand: null },
  "sign release": { run: ["sign", "release", "nope"], exit: 1, bad: ["sign", "release"] },
  reconcile: { run: ["reconcile"], exit: 0, bad: ["reconcile", "now"] },
  "settings show": { run: ["settings", "show"], exit: 0, bad: ["settings", "nope"], badCommand: null },
  "settings set": { run: ["settings", "set", "--ship-name", "Test Owner", "--ship-line1", "1 Test St", "--ship-city", "Austin", "--ship-state", "TX", "--ship-zip", "78701", "--ship-country", "US", "--ship-email", "owner@example.com"], exit: 0, bad: ["settings", "set"] },
  "wallet list": { run: ["wallet", "list"], exit: 0, bad: ["wallet", "list", "--nope"] },
  "wallet use": { run: ["wallet", "use", "local", "evm"], exit: 0, bad: ["wallet", "use"] },
  "wallet pair": { run: ["wallet", "pair", "evm"], exit: 1, bad: ["wallet", "pair"] }, // no project id here
  "wallet unpair": { run: ["wallet", "unpair"], exit: 1, bad: ["wallet", "unpair", "--nope"] },
  "referral create": { run: ["referral", "create", "--chain", "base"], exit: 1, bad: ["referral", "create"] },
  "referral set-payout": { run: ["referral", "set-payout", DEAD], exit: 1, bad: ["referral", "set-payout"] },
  "referral show": { run: ["referral", "show"], exit: 0, bad: ["referral", "show", "--nope"] },
  "referral share-text": { run: ["referral", "share-text"], exit: 1, bad: ["referral", "share-text", "--nope"] },
  "referral offer": { run: ["referral", "offer", "--when", "setup"], exit: 0, bad: ["referral", "offer"] },
  "referral decline": { run: ["referral", "decline"], exit: 0, bad: ["referral", "decline", "--nope"] },
  buy: { run: ["buy", "https://example.invalid/x", "--chain", "base"], exit: 1, bad: ["buy"] },
  checkout: { run: ["checkout", "--chain", "base", "--to", DEAD, "--amount", "1"], exit: 5, bad: ["checkout"] },
  "giftcard search": { run: ["giftcard", "search", "coffee"], exit: 1, bad: ["giftcard", "nope"], badCommand: null },
  "giftcard detail": { run: ["giftcard", "detail", "coffee-us"], exit: 1, bad: ["giftcard", "detail"] },
  "giftcard buy": { run: ["giftcard", "buy", "coffee-us", "--value", "10"], exit: 1, bad: ["giftcard", "buy"] },
  "giftcard status": { run: ["giftcard", "status", "abcdef123456"], exit: 0, bad: ["giftcard", "status"] },
  order: { run: ["order", "https://www.amazon.com/dp/B000000000"], exit: 1, bad: ["order"] },
  orders: { run: ["orders"], exit: 0, bad: ["orders", "--nope"] },
  "perps setup": { run: ["perps", "setup"], exit: 1, bad: ["perps", "setup", "--nope"] },
  "perps enable": { run: ["perps", "enable"], exit: 3, bad: ["perps", "enable", "--nope"] },
  "perps status": { run: ["perps", "status"], exit: 0, bad: ["perps", "nope"], badCommand: null },
  "perps revoke": { run: ["perps", "revoke"], exit: 0, result: "unknown", bad: ["perps", "revoke", "--nope"] },
  "perps open": { run: ["perps", "open", "--market", "BTC", "--side", "buy", "--size", "0.001", "--leverage", "1"], exit: 3, bad: ["perps", "open", "--nope"] },
  "perps close": { run: ["perps", "close", "--market", "BTC"], exit: 3, bad: ["perps", "close", "--nope"] },
  "perps close-all": { run: ["perps", "close-all"], exit: 3, bad: ["perps", "close-all", "--nope"] },
  "perps orders": { run: ["perps", "orders"], exit: 0, bad: ["perps", "orders", "--nope"] },
  "perps positions": { run: ["perps", "positions"], exit: 1, bad: ["perps", "positions", "--nope"] },
  doctor: { run: ["doctor"], exit: 0, bad: ["doctor", "--nope"] },
  help: { run: ["help"], exit: 0, bad: ["help", "--nope"] },
  version: { run: ["version"], exit: 0, bad: ["version", "--nope"] },
  overview: { run: ["overview"], exit: 0, bad: ["overview", "--nope"] },
  report: { run: ["report"], exit: 0, bad: ["report", "--nope"] },
  chains: { run: ["chains"], exit: 0, bad: ["chains", "--nope"] },
  fund: { run: ["fund"], exit: 0, bad: ["fund", "--nope"] },
  "notify status": { run: ["notify", "status"], exit: 0, bad: ["notify", "nope"], badCommand: null },
  "notify log": { run: ["notify", "log"], exit: 0, bad: ["notify", "log", "--nope"] },
  "notify set": { run: ["notify", "set", "webhook", "--url", "https://hooks.example.com/x"], exit: 5, bad: ["notify", "set"] },
  "notify remove": { run: ["notify", "remove", "webhook"], exit: 0, bad: ["notify", "remove"] },
  "notify events": { run: ["notify", "events"], exit: 0, bad: ["notify", "events", "--set", "nope"] },
  "notify test": { run: ["notify", "test", "webhook"], exit: 1, bad: ["notify", "test"] },
  "notify flush": { run: ["notify", "flush"], exit: 0, bad: ["notify", "flush", "--nope"] },
  // No exchange key in this folder: the reads say so, and what would ask the exchange stops before any request.
  "exchange status": { run: ["exchange", "status"], exit: 0, bad: ["exchange", "status", "--nope"] },
  "exchange balances": { run: ["exchange", "balances"], exit: 0, bad: ["exchange", "balances", "--nope"] },
  "exchange products": { run: ["exchange", "products"], exit: 0, bad: ["exchange", "products", "--nope"] },
  "exchange quote": { run: ["exchange", "quote", "BTC-USD", "buy", "--quote-size", "10"], exit: 0, bad: ["exchange", "quote"] },
  "exchange order": { run: ["exchange", "order", "BTC-USD", "buy", "--limit", "1", "--size", "1"], exit: 1, bad: ["exchange", "order"] },
  "exchange orders": { run: ["exchange", "orders"], exit: 0, bad: ["exchange", "orders", "--nope"] },
  "exchange order-status": { run: ["exchange", "order-status", "nope"], exit: 0, bad: ["exchange", "order-status"] },
  "exchange cancel": { run: ["exchange", "cancel", "--all"], exit: 1, bad: ["exchange", "cancel"] },
  "exchange reconcile": { run: ["exchange", "reconcile"], exit: 1, bad: ["exchange", "reconcile", "--nope"] },
  "exchange enable": { run: ["exchange", "enable", "--per-order", "5", "--per-day", "10"], exit: 1, bad: ["exchange", "enable"] },
  "exchange limits": { run: ["exchange", "limits"], exit: 0, bad: ["exchange", "limits", "--nope"] },
  "exchange disable": { run: ["exchange", "disable"], exit: 0, bad: ["exchange", "disable", "--nope"] },
  job: { run: ["job", "none"], exit: 1, bad: ["job"] },
  jobs: { run: ["jobs"], exit: 0, bad: ["jobs", "--limit", "0"] },
  holds: { run: ["holds"], exit: 0, bad: ["holds", "nope"] },
  "holds clear": { run: ["holds", "clear", "none"], exit: 1, bad: ["holds", "clear"] },
  "authority shadow-report": { run: ["authority", "shadow-report"], exit: 0, bad: ["authority", "shadow-report", "--nope"] },
  "auto add": { run: ["auto", "add", "recurring", "--do", "balance", "--schedule", "every 1h"], exit: 5, bad: ["auto", "add"] },
  "auto list": { run: ["auto", "list"], exit: 0, bad: ["auto", "list", "--nope"] },
  "auto show": { run: ["auto", "show", "r00000001"], exit: 2, bad: ["auto", "show"] },
  "auto next": { run: ["auto", "next"], exit: 0, bad: ["auto", "next", "--nope"] },
  "auto runs": { run: ["auto", "runs"], exit: 0, bad: ["auto", "runs", "--nope"] },
  "auto pause": { run: ["auto", "pause", "r00000001"], exit: 2, bad: ["auto", "pause"] },
  "auto resume": { run: ["auto", "resume", "r00000001"], exit: 2, bad: ["auto", "resume"] },
  "auto set": { run: ["auto", "set", "r00000001", "--max-runs", "1"], exit: 2, bad: ["auto", "set"] },
  "auto remove": { run: ["auto", "remove", "all"], exit: 0, bad: ["auto", "remove"] },
  "auto run-due": { run: ["auto", "run-due"], exit: 0, bad: ["auto", "run-due", "--nope"] },
  "auto daemon": { run: ["auto", "daemon", "--once"], exit: 0, bad: ["auto", "daemon", "extra"] },
  "practice start": { run: ["practice", "start"], own: "practice-case", exit: 0, bad: ["practice", "start", "--nope"] },
  "practice status": { run: ["practice", "status"], own: "practice-case", exit: 0, bad: ["practice", "status", "--nope"] },
  "practice reset": { run: ["practice", "reset"], own: "practice-case", exit: 0, bad: ["practice", "reset", "--nope"] },
  "practice stop": { run: ["practice", "stop"], own: "practice-case", exit: 0, bad: ["practice", "stop", "--nope"] },
};

/** The commands bin/sato-agent.js really has: each `case` of main(), and the subcommands its body names. */
function commandsInSource() {
  const main = SOURCE.slice(SOURCE.indexOf("async function main("), SOURCE.indexOf("/** Every error line passes here"));
  assert.ok(main.length > 10_000, "found main()");
  const cases = [...main.matchAll(/^ {4}case "([a-z0-9-]+)":/gm)];
  return cases.flatMap((c, i) => {
    const body = main.slice(c.index, cases[i + 1]?.index ?? main.length);
    const subs = [...new Set([...body.matchAll(/(?:\brest\[0\]|\bsub|\bargs\[0\]) === "([a-z-]+)"/g)].map((m) => m[1]))];
    return [c[1], ...subs.map((s) => `${c[1]} ${s}`)];
  });
}

test("every command in the CLI is in the table, and every line of the table is a command of the CLI", () => {
  const inSource = commandsInSource();
  const names = COMMANDS.map((c) => c.name);
  assert.equal(new Set(names).size, names.length);
  for (const typed of inSource) {
    // A bare word with subcommands (`policy`) is covered by them; a two-word command needs its own line.
    const known = names.includes(typed) || (!typed.includes(" ") && names.some((n) => n.startsWith(`${typed} `)));
    assert.ok(known, `\`${typed}\` is in bin/sato-agent.js but not in src/commands.js: give it a line there and a case here`);
  }
  for (const n of names) assert.ok(inSource.includes(n.split(" ")[0]), `${n} is not a command of the CLI`);
  assert.deepEqual(Object.keys(CASES).sort(), [...names].sort(), "one case per command");
});

for (const command of COMMANDS) {
  const c = CASES[command.name];
  if (!c) continue; // the test above fails
  test(`--json: ${command.name}`, () => {
    const r = cli(c.own ? join(home, c.own) : home, [...c.run, "--json"]);
    const doc = machine(r, { exits: command.exits, command: command.name });
    assert.equal(r.status, c.exit, r.stdout + r.stderr);
    if (c.result) assert.equal(doc.sato_agent.result, c.result);
    if (r.status === 3) assert.ok(doc.refused.length > 0);
    if (r.status === 5) assert.equal(doc.needs_approval.code, null);
    const bad = cli(home, [...c.bad, "--json"]);
    const said = machine(bad, { exits: command.exits, command: c.badCommand === undefined ? command.name : c.badCommand });
    assert.equal(bad.status, 2, bad.stdout + bad.stderr);
    assert.deepEqual(said.sato_agent.next.args, ["help", "--json"]);
  });
}

const BASE_SWAP = ["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1", "--skip-check"];
/** One line of JavaScript that runs before the CLI, in place of a stub file. */
const inline = (code) => `--import=data:text/javascript,${encodeURIComponent(code)}`;

test("the code that was asked for works, is in no document, and a wrong one is not repeated", () => {
  const dir = newDir();
  for (const args of [["init"], ["policy", "set", "--chains", "base", "--per-tx", "5", "--per-day", "50", "--approval", "ask"]]) assert.equal(cli(dir, args).status, 0);
  const send = ["send", "--chain", "base", "--to", DEAD, "--amount", "1", "--skip-check"];
  const asked = machine(cli(dir, [...send, "--json"]), { dir });
  assert.deepEqual([asked.needs_approval.code, asked.needs_approval.code_withheld, asked.needs_approval.intent.amount], [null, true, "1"]);
  assert.equal(asked.sato_agent.next.by, "owner");
  const code = codeAsked(dir);
  assert.match(code, /^[0-9a-f]{8}$/);
  // While it still works, no command that reads this folder prints it.
  for (const args of [["status"], ["doctor"], ["history"], ["proof"], ["policy", "show"], ["settings", "show"], ["unpause"]]) machine(cli(dir, [...args, "--json"]), { dir });
  // As text, the same command does print one: that is where the owner reads it.
  const text = cli(dir, send);
  assert.equal(text.status, 5);
  assert.match(text.stderr, /--approve [0-9a-f]{8} /);
  const wrong = cli(dir, [...send, "--approve", "deadbeef", "--json"]);
  const said = machine(wrong, { dir });
  // A code this folder does not know may be one that was used: the store cannot tell.
  assert.deepEqual([wrong.status, said.sato_agent.error.code, said.sato_agent.next.by], [1, "approval_may_be_used", "agent"]);
  assert.ok(!(wrong.stdout + wrong.stderr).includes("deadbeef"), "the code that was typed is not repeated");
  // The right one, for another amount: refused, and still not printed.
  const other = cli(dir, ["send", "--chain", "base", "--to", DEAD, "--amount", "2", "--skip-check", "--approve", code, "--json"]);
  assert.equal(machine(other, { dir }).sato_agent.ok, false);
  assert.ok(!(other.stdout + other.stderr).includes(code));
  // The right one, for what was asked: accepted (the run then stops because there is no network), and not printed.
  const right = cli(dir, [...send, "--approve", code, "--json"]);
  assert.doesNotMatch(machine(right, { dir }).sato_agent.error.code, /^approval_/);
  assert.ok(!(right.stdout + right.stderr).includes(code));
  // The host timed out and runs the very same command again: the first run may have sent. Look; never "nothing was spent".
  const again = cli(dir, [...send, "--approve", code, "--json"]);
  const m = machine(again, { dir }).sato_agent;
  assert.deepEqual([again.status, m.result, m.error.code, m.next.by, m.next.action, m.next.args], [1, "unknown", "approval_may_be_used", "agent", "check_outcome", ["history", "--since", "24h", "--json"]]);
  assert.doesNotMatch(again.stdout, NOTHING_HAPPENED);
  assert.match(m.next.message, /Do not ask the owner for a new code yet/);
});

const SEND = ["send", "--chain", "base", "--to", DEAD, "--amount", "1", "--skip-check"];
/** A bot that was just asked to approve `words`. `edit` changes the stored request before the code is given. */
function asked(words, edit = null) {
  const dir = newDir();
  for (const args of [["init"], ["policy", "set", "--chains", "base", "--per-tx", "5", "--per-day", "50", "--approval", "ask"]]) assert.equal(cli(dir, args).status, 0);
  assert.equal(cli(dir, words).status, 5, words.join(" "));
  const code = codeAsked(dir);
  if (edit) {
    const file = join(dir, "approvals.json");
    const all = JSON.parse(readFileSync(file, "utf8"));
    edit(all, code);
    writeFileSync(file, JSON.stringify(all, null, 2));
  }
  return { dir, run: (more, typed = words) => cli(dir, [...typed, "--approve", code, "--json"], more) };
}

test("a code that was used, or that is no longer there: look at the outcome, never 'nothing was spent', never a new code first", () => {
  const history = ["history", "--since", "24h", "--json"];
  for (const [words, args] of [[SEND, history], [["register", "--name", "Test Bot", "--description", "test"], history], [["checkout", "--chain", "base", "--to", DEAD, "--amount", "1"], history], [["join"], ["passport", "status", "--json"]]]) {
    for (const edit of [(all, code) => (all[code].used = true), (all, code) => delete all[code]]) {
      const bot = asked(words, edit);
      const r = bot.run();
      const m = machine(r, { dir: bot.dir }).sato_agent;
      assert.deepEqual([r.status, m.result, m.error.code, m.next.by, m.next.action, m.next.args], [1, "unknown", "approval_may_be_used", "agent", "check_outcome", args], words[0]);
      assert.doesNotMatch(r.stdout, NOTHING_HAPPENED);
      if (words[0] === "join") assert.match(m.next.message, /only what was saved on this computer/);
      assert.equal(cli(bot.dir, m.next.args).status, 0, "the one next step works");
    }
  }
});

test("a refusal that ends by itself: run again later, but with a one-time code look first (an earlier run may have used it)", () => {
  const refused = (words, secrets) => direct(words, (m) => m.fail(new Refused([{ rule: "plan_expired", limit: null, observed: null, message: "x" }]), { extra: { refused: [{ rule: "plan_expired" }] } }), { secrets }).sato_agent.next;
  const swap = ["swap", "--chain", "base"];
  assert.deepEqual([refused(swap, [undefined]).action, refused(swap, [undefined]).args], ["run_again_later", null]);
  const look = refused(swap, ["deadbeef"]);
  assert.deepEqual([look.by, look.action, look.args], ["agent", "check_outcome", ["history", "--since", "24h", "--json"]]);
  assert.doesNotMatch(look.message, NOTHING_HAPPENED);
});

test("a server that gave no usable answer: run again later, as a refusal and, where nothing is spent, as an error; a real swap that broke off looks first", () => {
  const swap = ["swap", "--chain", "solana"];
  const refused = (rules, secrets) => direct(swap, (m) => m.fail(new Refused(rules.map((rule) => ({ rule, limit: null, observed: null, message: "x" }))), { extra: { refused: rules.map((rule) => ({ rule })) } }), { secrets }).sato_agent.next;
  const errored = (words, code) => direct(words.filter((w) => w !== "--dry-run"), (m) => m.fail(Object.assign(new Error("x"), { code }), {}), { dryRun: words.includes("--dry-run") }).sato_agent.next;
  for (const code of ["sato_quote_unavailable", "sato_no_quote", "solana_swap.rpc_rate_limited", "solana_swap.rpc_unavailable"]) {
    const once = refused([code]);
    assert.deepEqual([once.by, once.action, once.args], ["agent", "run_again_later", null], code);
    assert.equal(refused([code], ["deadbeef"]).action, "check_outcome", `${code}: with a one-time code, look first`);
    assert.equal(refused([code, "per_tx_usd"]).action, "read_refusal", `${code}: another reason beside it goes to the owner`);
    assert.deepEqual([errored([...swap, "--dry-run"], code).action, errored(["price", "--chain", "solana"], code).action], ["run_again_later", "run_again_later"], code);
    assert.equal(errored(swap, code).action, "check_outcome", `${code}: a real swap that ended in an error is looked at first, as for a timeout`);
  }
  for (const code of ["solana_swap.no_buildable_route", "solana_swap.sim_failed"]) assert.notEqual(errored([...swap, "--dry-run"], code).action, "run_again_later", code);
});

test("a code given too early: wait, then the same code after the owner's yes; no new code", () => {
  const r = asked(SEND).run({ env: { SATO_TEST_APPROVAL_WAIT: "1" } });
  const m = machine(r).sato_agent;
  assert.deepEqual([r.status, m.result, m.error.code, m.next.by, m.next.action], [1, "error", "approval_too_early", "owner", "wait_for_owner"]);
  assert.match(m.next.message, /Wait until 10 s after it was asked for.*owner has said yes.*same code/s);
  assert.match(m.next.message, /Do not ask for a new code/);
});

test("a code that ran out unused, or that was given for something else: the owner is asked again", () => {
  const past = (all, code) => Object.assign(all[code], { created_at: Date.now() - 86_400_000, expires_at: Date.now() - 1000 });
  for (const r of [asked(SEND, past).run(), asked(SEND).run({}, SEND.map((a) => (a === "1" ? "2" : a)))]) {
    const m = machine(r).sato_agent;
    assert.deepEqual([r.status, m.result, m.error.code, m.next.by, m.next.action], [1, "error", "approval_not_accepted", "owner", "approve_or_decline"]);
  }
});

test("a damaged file: the document names it, and the owner decides", () => {
  const dir = newDir();
  assert.equal(cli(dir, ["init"]).status, 0);
  writeFileSync(join(dir, "settings.json"), "{ broken");
  const r = cli(dir, ["settings", "show", "--json"]);
  const m = machine(r, { dir }).sato_agent;
  assert.deepEqual([r.status, m.result, m.error.code, m.next.by, m.next.action], [1, "error", "file_damaged", "owner", "decide_repair"]);
  assert.match(m.error.message, /settings\.json could not be read as JSON/);
});

test("something key-shaped typed as any argument is on neither output in JSON mode", () => {
  const hex = "c4d1a9".repeat(10) + "77be"; // made up, like the two below: no wallet has them
  const shapes = [`0x${hex}`, hex, hex.toUpperCase(), "5Kd3".repeat(22), `${"aB3d".repeat(21)}aB==`];
  const chunks = (k) => Array.from({ length: k.replace(/^0x/, "").length - 11 }, (_, i) => k.replace(/^0x/, "").slice(i, i + 12).toLowerCase());
  const results = new Set();
  let shown = 0;
  for (const key of shapes) {
    for (const args of [["send", "--chain", "base", "--to", key, "--amount", "1", "--skip-check"], ["send", "--chain", key, "--to", DEAD, "--amount", "1", "--skip-check"], ["swap", "--chain", "base", "--from", key, "--to", "ETH", "--amount", "1", "--skip-check"], ["register", "--name", key, "--description", "test"], ["register", "--name", "Test Bot", "--description", key], ["pay", `https://example.invalid/${key}`, "--chain", "base", "--skip-check"], ["settings", "set", "--ship-name", key], ["policy", "set", "--chains", key], ["address", key], ["address", `--${key}`], [key]]) {
      const r = cli(home, [...args, "--json"]);
      const doc = machine(r);
      results.add(doc.sato_agent.result);
      const all = (r.stdout + r.stderr).toLowerCase();
      for (const c of chunks(key)) assert.ok(!all.includes(c), `${args[0]} repeats what was typed (exit ${r.status})`);
      if (doc.needs_approval) {
        shown++;
        assert.match(JSON.stringify(doc.needs_approval.intent), /\[left out\]/);
      }
    }
  }
  for (const result of ["error", "needs_approval", "usage_error"]) assert.ok(results.has(result), `${result} was tried`);
  assert.ok(shown > 0);
  // A refusal repeats what it observed: as typed, without its 0x, in lower case or cut short. None of it is in the document.
  for (const key of shapes) {
    const bare = key.replace(/^0x/, "");
    const refusals = [key, bare, bare.toLowerCase(), bare.slice(0, 20), [`to ${bare.slice(0, 12)}…`]].map((observed) => ({ rule: "allow_recipients", limit: null, observed, message: `${observed} is not on the allowlist` }));
    const text = JSON.stringify(direct(["send"], (m) => m.fail(new Refused(refusals), { extra: { refused: refusals } }), { typed: ["send", "--to", key, "--json"] })).toLowerCase();
    assert.equal(text.split("[left out]").length - 1, refusals.length * 2);
    for (const c of chunks(key)) assert.ok(!text.includes(c), "a refusal repeats what was typed");
  }
  // What is not typed stays: an order id or a transaction hash has the same shape as a key.
  const doc = direct(["history"], (m) => (m.set({ actions: [{ tx: `0x${hex}` }] }), m.finish(0)), { typed: ["history", "--json"] });
  assert.equal(doc.actions[0].tx, `0x${hex}`);
  const order = `0x${hex}`;
  assert.equal(direct(["bridge", "status"], (m) => (m.set({ order_id: order }), m.finish(0)), { typed: ["bridge", "status", order, "--json"] }).order_id, order);
});

test("a reader that closes standard output changes neither the exit code nor stderr", () => {
  const errFile = join(mkdtempSync(join(tmpdir(), "sato-agent-pipe-")), "err");
  // A real pipe whose reader is gone before the kit writes. PIPESTATUS is the kit's own exit code.
  const piped = (args) => {
    const r = spawnSync("/bin/bash", ["-c", '"$0" "$@" 2> "$SATO_ERR" | exec 0<&-; echo "${PIPESTATUS[0]}"', process.execPath, "--import=./test/approval-preload.js", `--import=${stub("no-network.mjs")}`, BIN, ...args], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, SATO_AGENT_HOME: home, SATO_ERR: errFile },
    });
    return [Number(r.stdout.trim()), readFileSync(errFile, "utf8")];
  };
  const over = SEND.map((a) => (a === "1" ? "20" : a));
  for (const [args, exit] of [[["address"], 0], [["help"], 0], [["settings", "nope"], 2], [["address", "--nope"], 2], [over, 3], [SEND, 5]]) {
    const [status, stderr] = piped([...args, "--json"]);
    assert.equal(status, exit, `${args.join(" ")}: ${stderr}`);
    assert.doesNotMatch(stderr, /EPIPE|^\s+at /m);
  }
});

test("without --json, a command and an error print what they printed before --json changed, with the same exit code", () => {
  // Copied from the output of 0ed40ec, the commit before JSON mode was rebuilt.
  const dir = newDir();
  const same = (args, exit, stdout, stderr) => {
    const r = cli(dir, args);
    assert.deepEqual([r.status, r.stdout, r.stderr], [exit, stdout, stderr], args.join(" "));
  };
  assert.equal(cli(dir, ["init"]).status, 0);
  same(["policy", "cancel"], 0, "No raise is pending.\n", "");
  same(["referral", "share-text"], 1, "", "Run referral create first.\n");
  same(SEND, 3, "", "REFUSED limits_not_set: no spending limits are set yet: the owner runs `sato-agent policy set --chains <base|bnb|arbitrum|polygon|ethereum|optimism|solana|base,bnb,arbitrum,polygon,ethereum,optimism,solana> --per-tx <usd|none> --per-day <usd|none>`\n");
  same(["address", "--nope"], 2, "", "usage error: Unknown option '--nope'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--nope\"\nRun `sato-agent help`.\n");
  assert.equal(cli(dir, ["policy", "set", "--chains", "base", "--per-tx", "5", "--per-day", "50", "--approval", "ask"]).status, 0);
  same([...SEND, "--approve", "deadbeef"], 1, "", "error: approval deadbeef not found (it may have been used already or expired)\nThis code may already have been used: an earlier run of this command may have gone through. Do not ask the owner for a new code yet. Look first: `sato-agent history --since 24h`. That command only looks. Tell the owner what it shows; the owner decides.\n");
  same(SEND.map((a) => (a === "1" ? "20" : a)), 3, "", "REFUSED max_usd_per_tx: over the per-transaction limit of $5\n");
});

test("an unknown outcome is `unknown`, and the next step only looks", () => {
  const r = cli(home, [...BASE_SWAP, "--json"], { preload: ["register.mjs"], env: { SATO_STUB_SWAP: "pending" } });
  const doc = machine(r, { command: "swap" });
  assert.equal(r.status, 4);
  assert.ok(doc.pending, "the field the CLI always printed");
  assert.deepEqual([doc.sato_agent.result, doc.sato_agent.next.by, doc.sato_agent.next.action, doc.sato_agent.next.args], ["unknown", "agent", "check_outcome", ["history", "--since", "24h", "--json"]]);
  assert.match(doc.sato_agent.next.message, /Do not send it again/);
  // A signed request that got no answer (exit 1 before this slice, and still): not told as a failure.
  const lost = cli(home, ["referral", "create", "--chain", "base", "--json"]);
  const m = machine(lost).sato_agent;
  // `referral show` reads only this computer, so no command settles it: the owner is told, and nothing says "try again".
  assert.deepEqual([lost.status, m.result, m.next.action, m.next.args], [1, "unknown", "tell_owner", null]);
  assert.match(m.next.message, /`referral show` reads only what is saved on this computer/);
  assert.doesNotMatch(lost.stdout + lost.stderr, /try again/i);
  const joined = asked(["join"]).run();
  assert.deepEqual([joined.status, machine(joined).sato_agent.result], [1, "unknown"], joined.stdout);
  assert.doesNotMatch(joined.stdout + joined.stderr, /run (`join`|the command) again|try again/i);
});

test("denied, asked and failed swaps keep the fields and exit codes they had", () => {
  const ask = cli(home, [...BASE_SWAP, "--json"], { preload: ["register.mjs"], env: { SATO_STUB_SWAP: "approval" } });
  assert.equal(ask.status, 5);
  assert.equal(machine(ask).needs_approval.code, null);
  assert.doesNotMatch(ask.stdout + ask.stderr, /deadbeef/);
  const no = cli(home, ["send", "--chain", "base", "--to", DEAD, "--amount", "20", "--skip-check", "--json"]);
  const doc = machine(no);
  assert.equal(no.status, 3);
  assert.equal(doc.refused[0].rule, doc.sato_agent.error.code);
  assert.deepEqual(Object.keys(doc), ["refused", "sato_agent"], "the refusal, not the owner's policy");
  assert.equal(doc.sato_agent.next.by, "owner");
});

test("a timeout says so, and that nothing was spent", () => {
  const env = { SATO_TEST_PRICE: JSON.stringify({ throw: "timeout" }), SATO_TEST_SPY_LOG: join(mkdtempSync(join(tmpdir(), "sato-agent-spy-")), "log.json"), SATO_TEST_HUB: JSON.stringify({ jwks: { keys: [] } }) };
  const r = cli(home, ["price", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1", "--json"], { preload: ["price-spy.mjs"], env });
  const m = machine(r).sato_agent;
  assert.deepEqual([r.status, m.result, m.error.code, m.next.action], [1, "error", "timeout", "run_again_later"]);
  // Any other command: named from the error itself.
  const late = inline('globalThis.fetch = async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };');
  const other = spawnSync(process.execPath, [late, BIN, "recommend", "a payment agent", "--json"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, SATO_AGENT_HOME: home, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x" } });
  assert.deepEqual([other.status, machine(other).sato_agent.error.code], [1, "timeout"]);
});

test("a spend that breaks after it was written to the ledger is unknown; one the ledger closed as failed is an error", () => {
  const dir = newDir();
  for (const args of [["init"], ["policy", "set", "--chains", "base", "--per-tx", "5", "--per-day", "50"]]) assert.equal(cli(dir, args).status, 0);
  const ledger = JSON.stringify(new URL("../src/ledger.js", import.meta.url).href);
  const pay = (closed) => {
    const breaks = inline(`import { record } from ${ledger}; globalThis.fetch = async () => { const e = record({ kind: "x402", status: "signed", chain: "base", usd: 1 }); ${closed ? 'record({ id: e.id, status: "failed" });' : ""} throw new TypeError("socket closed"); };`);
    return spawnSync(process.execPath, [breaks, BIN, "pay", "https://example.invalid/x", "--chain", "base", "--skip-check", "--json"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, SATO_AGENT_HOME: dir, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x" } });
  };
  const closed = pay(true);
  assert.deepEqual([closed.status, machine(closed, { dir }).sato_agent.result], [1, "error"], closed.stdout + closed.stderr);
  const open = pay(false);
  const m = machine(open, { dir }).sato_agent;
  assert.deepEqual([open.status, m.result, m.next.action], [1, "unknown", "check_outcome"], open.stdout + open.stderr);
  assert.match(m.error.message, /status "signed"/);
});

test("without --json too: a spend that breaks after it was written to the ledger says it may have gone through, where to look, and not to run it again first", () => {
  const dir = newDir();
  for (const args of [["init"], ["policy", "set", "--chains", "base,arbitrum", "--per-tx", "5", "--per-day", "50", "--purchases", "auto"]]) assert.equal(cli(dir, args).status, 0);
  const ledger = JSON.stringify(new URL("../src/ledger.js", import.meta.url).href);
  const to = "0x000000000000000000000000000000000000dEaD";
  const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  // Every network call of the command writes a signed line first, then fails the way `then` says.
  const run = (args, kind, then = "", status = "signed") => {
    const breaks = inline(`import fs from "node:fs"; import { join } from "node:path"; import { record } from ${ledger}; const file = join(process.env.SATO_AGENT_HOME, "ledger.jsonl"); let e; globalThis.fetch = async () => { if (!e) { e = record({ kind: "${kind}", status: "${status}", chain: "base", usd: 1 }); ${then} } throw new TypeError("socket closed"); };`);
    return spawnSync(process.execPath, [breaks, BIN, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, SATO_AGENT_HOME: dir, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x" } });
  };
  const PAY = ["pay", "https://example.invalid/x", "--chain", "base", "--skip-check"];
  const spends = [
    [PAY, "x402", "history --since 24h"],
    [["send", "--chain", "base", "--asset", "USDC", "--to", to, "--amount", "1"], "send", "history --since 24h"],
    [["checkout", `ethereum:${usdc}@8453/transfer?address=${to}&uint256=1000000`], "checkout", "history --since 24h"],
    [["bridge", "--chain", "base", "--to-chain", "arbitrum", "--asset", "USDC", "--amount", "1"], "bridge", "bridge status"],
  ];
  for (const [args, kind, look] of spends) {
    const r = run(args, kind);
    assert.equal(r.status, 1, `${args[0]}: ${r.stderr}`);
    assert.match(r.stderr, /shows a \S+ from this run with the status "signed"\.\nWhat this run sent may have gone through\./, args[0]);
    assert.ok(r.stderr.includes(`Do not run it again before you look: \`sato-agent ${look}\``), `${args[0]}: ${r.stderr}`);
  }
  const swap = cli(dir, BASE_SWAP, { preload: ["register.mjs"], env: { SATO_STUB_SWAP: "sent" } });
  assert.equal(swap.status, 1);
  assert.match(swap.stderr, /EACCES[^\n]*\n[^\n]*"signed"\.\nWhat this run sent may have gone through\. Do not run it again before you look: `sato-agent history --since 24h`/);
  // The ledger closed it as failed: nothing to add.
  assert.doesNotMatch(run(PAY, "x402", `record({ id: e.id, status: "failed" });`).stderr, /may have gone through/);
  // Nor when its row says that nothing left this computer: planned, reserved, or signed and stopped before it was sent.
  for (const status of ["submitted", "reserved", "signed_not_sent"]) {
    const kept = run(PAY, "x402", "", status);
    assert.equal(kept.status, 1, status);
    assert.doesNotMatch(kept.stderr, /gone through|before you look|The ledger shows/, status);
    assert.equal(machine(run([...PAY, "--json"], "x402", "", status), { dir }).sato_agent.result, "error", status);
  }
  // A dry run sent nothing, whatever else is in the ledger: its error is printed as it is.
  assert.doesNotMatch(run([...PAY, "--dry-run"], "x402").stderr, /gone through|before you look|from this run/);
  assert.equal(machine(run([...PAY, "--dry-run", "--json"], "x402"), { dir }).sato_agent.result, "error");
  // The ledger itself cannot be read any more: this run cannot say what it sent, in text and in the document, with the same exit code.
  const gone = `fs.renameSync(file, file + ".aside"); fs.mkdirSync(file);`;
  const back = () => (rmdirSync(join(dir, "ledger.jsonl")), renameSync(join(dir, "ledger.jsonl.aside"), join(dir, "ledger.jsonl")));
  const text = run(PAY, "x402", gone);
  back();
  assert.equal(text.status, 1);
  assert.match(text.stderr, /cannot be read now, so this kit cannot say what this run sent\.\nIf this run sent anything, it may have gone through\. Do not run it again\. This agent's ledger cannot be read, so no command here can show what happened\. Stop and tell the owner\./);
  assert.doesNotMatch(text.stderr, /`sato-agent /, "`history` would fail too");
  const json = run([...PAY, "--json"], "x402", gone);
  back();
  const doc = machine(json, { dir }).sato_agent;
  assert.deepEqual([json.status, doc.result, doc.next.action, doc.next.args], [1, "unknown", "tell_owner", null]);
});

test("a folder with an unfinished spend: `status` names reconcile without a command to run, and `reconcile` never sends the agent in a circle", () => {
  const dir = newDir();
  for (const args of [["init"], ["policy", "set", "--chains", "base", "--per-tx", "5", "--per-day", "50"]]) assert.equal(cli(dir, args).status, 0);
  const ledger = JSON.stringify(new URL("../src/ledger.js", import.meta.url).href);
  const cut = spawnSync(process.execPath, ["--input-type=module", "-e", `import { record } from ${ledger}; record({ kind: "send", status: "submitted", chain: "base", usd: 2 });`], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, SATO_AGENT_HOME: dir } });
  assert.equal(cut.status, 0, cut.stderr);
  const status = machine(cli(dir, ["status", "--json"]), { dir, exits: [0], command: "status" });
  assert.equal(status.unfinished.count, 1);
  const { next } = status.sato_agent;
  assert.deepEqual([next.by, next.action, next.args], ["agent", "reconcile", null], "it writes the ledger, so it is named in words, never as `args`");
  assert.match(next.message, /`sato-agent reconcile`.*signs and sends nothing/);
  const held = machine(cli(dir, ["reconcile", "--json"]), { dir, exits: [0], command: "reconcile" });
  assert.equal(held.sato_agent.next, null, "nothing the agent can do moves it forward");
  assert.deepEqual([held.checked, held.resolved, held.unfinished.count], [1, 0, 1]);
  assert.match(held.spends[0].reason, /nothing to look up/);
});

test("what a command or a library prints on its own goes to stderr", () => {
  const noisy = inline('globalThis.fetch = async () => { console.log("noise one"); console.info("noise two"); console.debug("noise three"); throw new TypeError("fetch failed"); };');
  const r = spawnSync(process.execPath, [noisy, BIN, "recommend", "a payment agent", "--json"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, SATO_AGENT_HOME: home, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x" } });
  machine(r, { command: "recommend" });
  for (const n of ["one", "two", "three"]) assert.match(r.stderr, new RegExp(`noise ${n}`));
});

test("a run that ends without an answer still gives one document, result unknown, never exit 0", () => {
  const silent = inline("globalThis.fetch = () => new Promise(() => {});");
  const r = spawnSync(process.execPath, [silent, BIN, "recommend", "a payment agent", "--json"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, SATO_AGENT_HOME: home, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x" } });
  const m = machine(r, { command: "recommend" }).sato_agent;
  assert.deepEqual([r.status, m.result, m.error.code], [1, "unknown", "no_result"]);
});

test("help and mistakes: every way to type --json is answered in JSON", () => {
  const help = machine(cli(home, ["--json"]), { command: "help" });
  assert.deepEqual(help.commands.map((c) => c.command), COMMANDS.map((c) => c.name));
  assert.deepEqual(Object.keys(help.exit_codes), ["0", "1", "2", "3", "4", "5"]);
  for (const args of [["nonsense", "--json"], ["address", "--json=yes"], ["--json", "address", "--nope"], ["send", "--amount", "--json"], ["swap", "--from-decimals", "x", "--json"]]) {
    const r = cli(home, args);
    assert.equal(r.status, 2, args.join(" "));
    assert.equal(machine(r).sato_agent.result, "usage_error");
  }
  assert.equal(cli(home, ["nonsense"]).stdout, "", "without --json nothing changed");
  assert.equal(wantsJson(["send", "--", "--json"]), false);
});

test("backup and restore: no key in JSON, typed or read", () => {
  for (const args of [["backup"], ["backup", "--reveal"]]) {
    const doc = machine(cli(home, [...args, "--json"]), { exits: [0, 3], command: "backup" });
    assert.equal(doc.sato_agent.next.by, "owner");
  }
  const dir = newDir();
  const back = cli(dir, ["restore", "--json"], { input: BACKUP });
  assert.equal(back.status, 0, back.stderr);
  machine(back, { command: "restore" });
  // Half a backup: it fails, and neither the document nor stderr repeats what was pasted.
  const half = cli(newDir(), ["restore", "--json"], { input: BACKUP.slice(0, BACKUP.indexOf(KEYS[0]) + KEYS[0].length + 3) });
  assert.equal(half.status, 1);
  assert.match(machine(half).sato_agent.error.message, /on stderr/);
  // A key typed where it does not belong is not repeated in the document.
  const typed = cli(home, [KEYS[0], "--json"]);
  assert.equal(typed.status, 2);
  for (const k of KEYS) assert.ok(!typed.stdout.includes(k));
  assert.match(JSON.parse(typed.stdout).sato_agent.error.message, /^unknown command \(not shown: it could be a key\)/);
});

test("a folder that does not match its seal: the owner decides", () => {
  const dir = newDir();
  for (const args of [["init"], ["policy", "set", "--chains", "base", "--per-tx", "5", "--per-day", "50"]]) assert.equal(cli(dir, args).status, 0);
  const file = join(dir, "policy.json");
  writeFileSync(file, readFileSync(file, "utf8").replace(/"max_usd_per_tx": \S+/, '"max_usd_per_tx": 4000,'));
  const r = cli(dir, ["send", "--chain", "base", "--to", DEAD, "--amount", "1", "--skip-check", "--json"]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.deepEqual([machine(r, { dir }).sato_agent.next.by, JSON.parse(r.stdout).sato_agent.next.action], ["owner", "decide_repair"]);
});

/** A machine mode with no CLI around it: `run` gets it, and the one document comes back. */
function direct(words, run, options = {}) {
  const written = [];
  const m = machineMode({ words, version: "0", write: (t) => written.push(t), ...options });
  run(m);
  assert.equal(written.length, 1, "one document");
  return JSON.parse(written[0]);
}

test("the serializer: one document, no key by name, and only the listed fields from backup and restore", () => {
  const twice = direct(["address"], (m) => {
    m.set({ base: "0x1" });
    m.finish(0);
    m.finish(0);
    m.fail(new PlainError("late"));
    m.atExit(0);
  });
  assert.equal(twice.base, "0x1");
  const named = direct(["status"], (m) => (m.set({ private_key: "k1", nested: [{ secretKey: "k2", mnemonic: ["k3"] }], amount: 5n }), m.finish(0)));
  assert.doesNotMatch(JSON.stringify(named), /k1|k2|k3/);
  assert.equal(named.amount, "5");
  for (const command of ["backup", "restore"]) {
    const doc = direct([command], (m) => (m.set({ evm_address: "0xa", base: "0xa", anything: "a key could be here" }), m.finish(0)));
    assert.equal(doc.anything, undefined);
  }
  const loop = {};
  loop.self = loop;
  assert.equal(direct(["status"], (m) => (m.set({ loop }), m.finish(0))).sato_agent.ok, true, "a field that cannot be written costs only the fields");
});

test("what an error becomes: known or not, and who acts", () => {
  const of = (words, err, more, options) => direct(words, (m) => m.fail(err, { text: err.message, ...more }), options).sato_agent;
  assert.deepEqual([errorShape(new UsageError("x"), "x").exit, errorShape(new Refused([{ rule: "r" }]), "x").exit, errorShape(new Pending("x", {}), "x").exit, errorShape(new NeedsApproval({ cmd: "send" }, { code: "aaaaaaaa", expires_at: "t" }), "x").exit, errorShape(new Error("x"), "x").exit], [2, 3, 4, 5, 1]);
  // A spend that left something open in the ledger is not a plain failure; a read has nothing to lose.
  const open = of(["send"], new Error("socket closed"), { unsettled: "The ledger shows a send from this run." });
  assert.deepEqual([open.result, open.exit_code, open.next.action], ["unknown", 1, "check_outcome"]);
  assert.equal(of(["send"], unknownOutcome(new PlainError("no answer"))).result, "unknown");
  assert.equal(of(["send"], unknownOutcome(new PlainError("no answer")), {}, { dryRun: true }).result, "error");
  assert.equal(of(["price"], unknownOutcome(new PlainError("no answer"))).result, "error");
  assert.equal(of(["join"], unknownOutcome(new PlainError("no answer"))).next.args, null, "no read shows it: tell the owner");
  // Refusals: only one that ends by itself may be run again by the agent.
  const refusal = (...rules) => {
    const refused = rules.map((rule) => ({ rule }));
    return of(["send"], new Refused(refused), { extra: { refused } }).next;
  };
  assert.deepEqual([refusal("plan_expired").by, refusal("plan_expired", "max_usd_per_tx").by, refusal("max_usd_per_tx").by, refusal("spending_paused").action, refusal("wallet_tampered").action, refusal("token_unreadable").action], ["agent", "owner", "owner", "wait_or_decide", "decide_repair", "read_refusal"]);
});

test("a refusal after something was signed: it says what was signed, the next step looks, and an open allowance goes to the owner", () => {
  const stopped = (state) => errors.afterSigning(new Refused([{ rule: "plan_expired", message: "stopped; nothing was signed" }]), { step: "the approval", rest: "The send was not signed.", verify: ["history", "--since", "24h"], ...state });
  const closed = jsonOf(["send"], stopped({ note: "It was set back to 0." }));
  assert.deepEqual([closed.sato_agent.result, closed.sato_agent.exit_code, closed.sato_agent.error.code, closed.sato_agent.next.by, closed.sato_agent.next.action, closed.sato_agent.next.args], ["refused", 3, "plan_expired", "agent", "check_outcome", ["history", "--since", "24h", "--json"]]);
  assert.match(closed.sato_agent.error.message, /already signed the approval\. The send was not signed\. It was set back to 0\./);
  assert.doesNotMatch(JSON.stringify(closed), NOTHING_HAPPENED);
  const open = jsonOf(["send"], stopped({ note: "The router may still spend up to 5.", open: true }));
  assert.deepEqual([open.sato_agent.next.by, open.sato_agent.next.action, open.sato_agent.next.args], ["owner", "allowance_open", null]);
  assert.match(open.sato_agent.error.message, /may still spend up to 5/);
  assert.doesNotMatch(JSON.stringify(open), NOTHING_HAPPENED);
  // The text of the error, which the CLI prints without --json, is not touched.
  assert.equal(stopped({}).message, "REFUSED plan_expired: stopped; nothing was signed");
  // A swap or a bridge that went through and left its approval open says so too.
  const done = (fields, more) => direct(["swap"], (m) => (m.set({ warnings: ["w"], ...fields }, more), m.finish(0))).sato_agent;
  assert.deepEqual([done({ allowance: "left_open" }).result, done({ allowance: "left_open" }).next.by, done({ allowance: "left_open" }).next.action], ["ok", "owner", "allowance_open"]);
  assert.match(done({ allowance: "left_open" }, { next: { by: "agent", action: "check_delivery", args: ["bridge", "status", "--json"], message: "Look." } }).next.message, /^Look\. .*still open/);
  assert.equal(done({ allowance: "reset" }).next, null);
});

test("every command that can sign: an unknown outcome or a used code leads to a read, or to the owner, and never says nothing happened", () => {
  for (const { name } of COMMANDS.filter((c) => c.kind === "spend")) {
    for (const err of [unknownOutcome(new PlainError("no answer")), new Error("approval aaaaaaaa not found (it may have been used already or expired)"), new Error("approval aaaaaaaa was already used")]) {
      const { result, next } = jsonOf(name.split(" "), err).sato_agent;
      assert.equal(result, "unknown", name);
      if (!/^perps close/.test(name)) assert.doesNotMatch(next.message, NOTHING_HAPPENED, name);
      if (next.args) assert.equal(findCommand(next.args.filter((a) => !a.startsWith("-"))).kind, "read", name);
      if (/^(referral|join)/.test(name)) assert.match(next.message, /on this computer|Tell the owner/, name);
    }
  }
});

test("every command that can sign, without --json: what may have left is said with the read that shows it; an error before that is printed as it is", () => {
  const { textOf } = errors;
  for (const command of COMMANDS.filter((c) => c.kind === "spend")) {
    const { name, verify } = command;
    assert.equal(textOf(new Error("x"), "error: x", { command }), "error: x", name);
    if (!verify) {
      assert.match(name, /^(referral|join)/); // no read shows them: their own text says what to do
      continue;
    }
    for (const text of [textOf(unknownOutcome(new Error("x")), "error: x", { command }), textOf(new Error("x"), "error: x", { command, unsettled: "The ledger shows one." })]) {
      assert.match(text, /^error: x\n(The ledger shows one\.\n)?What this run sent may have gone through\. Do not run it again before you look: `sato-agent /, name);
      assert.ok(text.includes(`\`sato-agent ${verify.join(" ")}\``), name);
      assert.equal(findCommand(verify.filter((a) => !a.startsWith("-"))).kind, "read", name);
    }
  }
  // After a signed step: what was signed, and what was not. A refusal's own "nothing was signed" gives way to that.
  const swap = findCommand(["swap"]);
  const refused = errors.afterSigning(new Refused([{ rule: "plan_expired", message: "stopped; nothing was signed" }]), { step: "the approval", rest: "The swap was not signed.", note: "It was set back to 0.", verify: ["history", "--since", "24h"] });
  const text = textOf(refused, refused.message, { command: swap });
  assert.equal(text, "REFUSED plan_expired: stopped; the swap was not signed\nThis run had already signed the approval. The swap was not signed. It was set back to 0.\nDo not run it again before you look: `sato-agent history --since 24h`. That command only looks.");
  // A read command never gets these lines.
  assert.equal(textOf(unknownOutcome(new Error("x")), "error: x", { command: findCommand(["history"]) }), "error: x");
});

test("a dry run is told as one only for a command that has one; any other acted for real, so its failure still says to look", () => {
  const { textOf } = errors;
  const lost = () => unknownOutcome(new Error("x"));
  for (const command of COMMANDS.filter((c) => c.kind === "spend" && c.verify)) {
    const text = textOf(lost(), "error: x", { command, dryRun: true });
    const { result, next } = direct(command.name.split(" "), (m) => m.fail(lost(), { text: "x" }), { dryRun: true }).sato_agent;
    if (command.dry === "honoured") {
      assert.equal(text, "error: x", command.name);
      assert.deepEqual([result, next.action], ["error", "tell_owner"], command.name);
    } else {
      assert.match(text, /may have gone through\. Do not run it again before you look/, command.name);
      assert.deepEqual([result, next.action], ["unknown", "check_outcome"], command.name);
    }
  }
});

test("a one-time code that may already have been used: look at what the earlier run did first, in text as in JSON", () => {
  const { textOf } = errors;
  const said = (words, message, more = {}) => textOf(new Error(message), `error: ${message}`, { command: findCommand(words), ...more });
  for (const message of ["approval aaaaaaaa was already used", "approval aaaaaaaa not found (it may have been used already or expired)"]) {
    assert.equal(
      said(["send"], message),
      `error: ${message}\nThis code may already have been used: an earlier run of this command may have gone through. Do not ask the owner for a new code yet. Look first: \`sato-agent history --since 24h\`. That command only looks. Tell the owner what it shows; the owner decides.`,
    );
    assert.match(said(["bridge"], message), /`sato-agent bridge status`\. That command signs and sends nothing, but it can update the bridge's own row in the ledger\./);
    assert.match(said(["perps", "open"], message), /`sato-agent perps orders`/);
    assert.match(said(["unpause"], message), /`sato-agent status`/);
    assert.match(said(["join"], message), /`sato-agent passport status`\. That command only looks\. It shows only what was saved on this computer/);
    for (const c of COMMANDS.filter((x) => x.exits.includes(5))) assert.doesNotMatch(said(c.name.split(" "), message), /What this run sent/, c.name);
  }
  assert.equal(said(["send"], "approval aaaaaaaa expired; ask the owner again"), "error: approval aaaaaaaa expired; ask the owner again");
  // The CLI: a used code of an earlier run, then the same command again.
  const dir = newDir();
  for (const args of [["init"], ["policy", "set", "--chains", "base,arbitrum", "--per-tx", "5", "--per-day", "50", "--approval", "ask"]]) assert.equal(cli(dir, args).status, 0);
  writeFileSync(join(dir, "approvals.json"), JSON.stringify({ abcd1234: { used: true, created_at: Date.now() - 60_000, expires_at: Date.now() + 60_000, intent: "{}" } }));
  const r = cli(dir, ["send", "--chain", "base", "--to", DEAD, "--amount", "1", "--skip-check", "--approve", "abcd1234"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /was already used\nThis code may already have been used: .*Look first: `sato-agent history --since 24h`/);
});

test("the docs name the commands that have no command to look with", () => {
  const without = COMMANDS.filter((c) => c.kind === "spend" && !c.verify).map((c) => c.name);
  for (const doc of ["README.md", "BOT.md", "CHANGELOG.md"]) {
    const line = readFileSync(new URL(`../${doc}`, import.meta.url), "utf8").split("\n").find((l) => l.includes("may have gone through") && l.includes("`referral create`"));
    assert.ok(line, doc);
    for (const name of without) assert.ok(line.includes(`\`${name}\``), `${doc}: ${name}`);
  }
});

test("`bridge status` is never called a command that only looks: it can write the bridge's own row", () => {
  const nexts = [unknownOutcome(new Error("x")), new Error("approval aaaaaaaa was already used"), errors.afterSigning(new Error("x"), { step: "the approval", rest: "The bridge was not signed." })].map((e) => jsonOf(["bridge"], e).sato_agent.next);
  for (const next of nexts) {
    assert.deepEqual(next.args, ["bridge", "status", "--json"]);
    assert.match(next.message, /This command signs and sends nothing, but it can update the bridge's own row in the ledger\./);
    assert.doesNotMatch(next.message, /only looks/);
  }
  for (const doc of ["README.md", "BOT.md", "CHANGELOG.md", "skills/sato-agent/SKILL.md"]) {
    for (const line of readFileSync(new URL(`../${doc}`, import.meta.url), "utf8").split("\n")) assert.doesNotMatch(line, /`(sato-agent )?bridge status`[^.;]*(only looks|read-only)/, doc);
  }
});

test("perps open with a ledger that cannot be read: `perps orders` would fail too, so the next step is `perps positions`", () => {
  const unread = { unsettled: "The ledger cannot be read.", unread: true };
  const text = (words) => errors.textOf(new Error("x"), "error: x", { command: findCommand(words), ...unread });
  assert.match(text(["perps", "open"]), /If this run sent anything, it may have gone through\. Do not run it again before you look: `sato-agent perps positions`\./);
  assert.deepEqual(jsonOf(["perps", "open"], new Error("x"), unread).sato_agent.next.args, ["perps", "positions", "--json"]);
  assert.deepEqual(jsonOf(["perps", "open"], new Pending("x", {}), { unread: true }).sato_agent.next.args, ["perps", "positions", "--json"]);
});

test("with a ledger that cannot be read, no command that can sign names a look that would fail too: another one, or stop and tell the owner", () => {
  const unread = { unsettled: "The ledger cannot be read.", unread: true };
  const signed = (err, more = {}) => errors.afterSigning(err, { step: "the approval", rest: "The rest was not signed.", verify: ["history", "--since", "24h"], ...more });
  const works = (args) => !READS_LEDGER.includes(findCommand(args.filter((a) => !a.startsWith("-"))).name);
  const ends = [
    () => new Error("x"),
    () => unknownOutcome(new Error("x")),
    () => new Pending("x", {}),
    () => new Error("approval aaaaaaaa was already used"),
    () => signed(new Error("x")),
    () => signed(new Refused([{ rule: "plan_expired", message: "x" }])),
  ];
  for (const command of COMMANDS.filter((c) => c.kind === "spend")) {
    const { name } = command;
    const instead = [command.unread, command.verify].find((v) => v && works(v)) ?? null;
    for (const end of ends) {
      const { next } = jsonOf(name.split(" "), end(), unread).sato_agent;
      if (next.args) assert.ok(works(next.args), `${name}: ${next.args.join(" ")}`);
      else assert.match(next.message, /tell the owner/i, name);
      const err = end();
      if (err instanceof Pending) continue; // printed as it is: its own text names the explorer first
      const text = errors.textOf(err, "error: x", { command, ...unread });
      for (const [, named] of text.matchAll(/`sato-agent ([^`]+)`/g)) assert.ok(works(named.split(" ")), `${name}: ${named}`);
      if (command.verify && !instead) assert.match(text, /Stop and tell the owner\.$/, name);
    }
    const { args } = jsonOf(name.split(" "), new Pending("x", {}), unread).sato_agent.next;
    assert.deepEqual(args, instead && [...instead, "--json"], name);
  }
  // A receipt settled all that this run sent, and the error names what finishes it: that stays.
  const done = signed(new Error("x"), { confirmed: ["0x1"], look: "The command above finishes it." });
  assert.match(errors.textOf(done, "error: x", { command: findCommand(["register"]), unread: true }), /The command above finishes it\.$/);
});

test("perps close that did not close everything: positions first, then the close may be repeated", () => {
  for (const words of [["perps", "close"], ["perps", "close-all"]]) {
    const { next } = direct(words, (m) => (m.set({}, { code: "not_all_closed", message: "Not everything was closed." }), m.finish(1))).sato_agent;
    assert.deepEqual(next.args, ["perps", "positions", "--json"]);
    assert.match(next.message, /positions first.*may be run again.*reduce-only.*closes whatever is open by then: not if the position was opened again on purpose/);
  }
});

test("help says what exit 3 covers: an earlier step of a swap or bridge may have been signed", () => {
  const { stdout } = cli(home, ["help"]);
  assert.match(stdout, /3 refused \(what was asked for was not signed; a swap or a bridge may have signed its token approval first/);
  assert.doesNotMatch(stdout, /3 refused \(nothing signed\)/);
});
