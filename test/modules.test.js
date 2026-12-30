// The owner's choice of modules (src/modules.js, src/grants.js): every command has one place in the table; a command outside the choice
// ends before a file, a key or the network is touched; what was asked for under a wider choice cannot be used after it is narrowed, and
// can still be looked at, cancelled and reconciled; a wider choice is in force at once and logged as a raise. What a run loads, reads and
// asks for is recorded while it runs (test/stubs/record-run.mjs), never worked out from the source.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { INVOICE, bitrefillWorld } from "./bitrefill-world.js";
import { freshHome } from "./helpers.js";

const { COMMANDS } = await import("../src/commands.js");
const M = await import("../src/modules.js");
const { moduleState, grantProblem } = await import("../src/grants.js");
const { setPolicy, loadPolicy, fold, raisesBetween, policyShapeProblems } = await import("../src/policy.js");
const { initWallet } = await import("../src/wallet.js");
const { reserve, record, entries } = await import("../src/ledger.js");
const { requestApproval, consumeApproval } = await import("../src/approvals.js");
const { openLimitRefusals } = await import("../src/perps/run.js");
const I = await import("../src/integrity.js");

const ROOT = new URL("../", import.meta.url);
const BIN = fileURLToPath(new URL("bin/sato-agent.js", ROOT));
const RECORD = new URL("./stubs/record-run.mjs", import.meta.url).href;
const PRELOAD = new URL("./approval-preload.js", import.meta.url).href;
const OTHER = "0x000000000000000000000000000000000000dEaD";
const dir = fs.mkdtempSync(join(tmpdir(), "sato-agent-modules-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

let runs = 0;
/** One run of the kit in `home`, with what it loaded, touched and asked for. */
function kit(args, { home = process.env.SATO_AGENT_HOME, input = "" } = {}) {
  const log = join(dir, `run-${runs++}.log`);
  // The approval preload loads the approvals code itself, so a run that is judged by what it loads goes without it.
  const r = spawnSync(process.execPath, ["--import", RECORD, BIN, ...args], {
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: home, SATO_TEST_RUN_LOG: log, SATO_TEST_WATCH: home },
  });
  const lines = fs.readFileSync(log, "utf8").split("\n");
  const of = (word) => lines.filter((l) => l.startsWith(`${word} `)).map((l) => l.slice(word.length + 1));
  return {
    ...r,
    loaded: [...new Set(of("load").filter((u) => u.startsWith(ROOT.href) && !u.includes("/node_modules/") && !u.includes("/test/")).map((u) => decodeURIComponent(u.slice(ROOT.href.length))))],
    touched: [...new Set(of("file").map((l) => basename(l.slice(l.indexOf(" ") + 1))))].sort(),
    net: of("net"),
  };
}
/** The same, with approval codes that work at once (as the whole suite runs). */
const cli = (args) => spawnSync(process.execPath, ["--import", PRELOAD, "--import", RECORD, BIN, ...args], { encoding: "utf8", input: "", env: { PATH: process.env.PATH, HOME: dir, TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: process.env.SATO_AGENT_HOME, SATO_TEST_RUN_LOG: join(dir, "cli.log"), SATO_TEST_WATCH: dir } });

const LIMITS = { chains: "base", perTx: "5", perDay: "20" };
function agent(modules, more = {}) {
  const home = freshHome();
  initWallet();
  setPolicy({ ...LIMITS, ...more, ...(modules ? { modules } : {}) });
  return home;
}
const file = (name) => join(process.env.SATO_AGENT_HOME, name);
const codes = () => JSON.parse(fs.readFileSync(file("approvals.json"), "utf8"));
const outside = (err) => err?.refusals?.[0]?.rule === "module_not_enabled";
const HOLDS_KEYS = /^src\/(wallet|approvals|base|solana|rpc|purchase|x402|commerce|checkout|passport[^/]*|settings)\.js$|^src\/(swap|bridge|send|perps)\/(evm|solana|run|hl|setup|signer)|^src\/cli\/(owner|look|settings|trading|perps|payments|identity|sign)\.js$/;

// ---------- the table ----------

test("every command, form, kind of spend and approval has exactly one place in the table", async () => {
  const known = [...M.KIT_MODULES, ...M.ALWAYS];
  for (const c of COMMANDS) assert.ok(known.includes(M.COMMAND_MODULES[c.name]), `${c.name} has no module and is not in the always-there set (src/modules.js)`);
  assert.deepEqual(Object.keys(M.COMMAND_MODULES).filter((n) => !COMMANDS.some((c) => c.name === n)), [], "a row for a command that does not exist");
  for (const f of M.FORMS) assert.ok(known.includes(f.needs) && COMMANDS.some((c) => c.name === f.command), f.name);
  for (const c of COMMANDS) for (const form of Object.keys(c.forms ?? {})) assert.ok(M.FORMS.some((f) => f.command === c.name && f.on({ [form]: true })), `${c.name} --${form} is a form of its own and is not in FORMS`);
  // Every command that signs or spends is under a module, except those that only take something away or close something.
  const free = COMMANDS.filter((c) => c.kind === "spend" && M.ALWAYS.includes(M.COMMAND_MODULES[c.name])).map((c) => c.name).sort();
  assert.deepEqual(free, ["exchange cancel", "passport cancel-claim", "perps close", "perps close-all", "perps revoke"]);
  // What reaches the ledger or an approval, read from the code that writes it.
  const sources = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".js") && sources.push(fs.readFileSync(join(d, e.name), "utf8")); };
  walk(fileURLToPath(new URL("src", ROOT)));
  for (const cmd of new Set(sources.flatMap((s) => [...s.matchAll(/\bcmd: "([^"]+)"/g)].map((m) => m[1])))) assert.ok(M.COMMAND_MODULES[cmd] ?? M.INTENT_MODULES[cmd], `the approval name "${cmd}" is not in src/modules.js`);
  const spends = sources.join("\n").match(/const SPEND_KINDS = \[\.\.\.VALUE_KINDS, ([^\]]+)\]/)[1].match(/[a-z_]+/g);
  const values = sources.join("\n").match(/const VALUE_KINDS = \[([^\]]+)\]/)[1].match(/[a-z0-9_]+/g);
  for (const kind of [...spends, ...values, "perp"]) assert.ok(M.KIT_MODULES.includes(M.KIND_MODULES[kind]), `the ledger kind "${kind}" has no module`);
});

test("forms that change a command's power, and words the kit does not know", () => {
  const needs = (words, flags = {}) => M.modulesFor(words, flags).map((n) => n.module);
  assert.deepEqual(needs(["bridge"]), ["trading"]);
  assert.deepEqual(needs(["bridge"], { to: OTHER }), ["trading", "payments"], "to another address: both");
  assert.deepEqual(needs(["bridge"], { to: "" }), ["trading", "payments"]);
  assert.deepEqual(needs(["bridge", "status"]), []);
  assert.deepEqual(needs(["backup"]), []);
  assert.deepEqual(needs(["backup"], { reveal: true }), ["payments"]);
  assert.deepEqual(needs(["buy", "https://example.com/pay"]), ["payments"]);
  assert.deepEqual(needs(["order"], { available: true }), ["payments"]);
  assert.deepEqual(needs(["settings", "set"], { referrer: "sunny-otter" }), ["trading"]);
  assert.deepEqual(needs(["settings", "set"], { referrer: " None " }), []);
  assert.deepEqual(needs(["settings", "set"], { "ship-name": "A" }), ["payments"]);
  assert.deepEqual(needs(["settings", "set"], { stdin: true }), ["payments"]);
  assert.deepEqual(needs(["settings", "set"], { "ship-clear": true }), []);
  assert.deepEqual(needs(["perps", "opne"]), ["trading"], "a typo is asked for as the strictest of its family");
  for (const always of [["help"], ["status"], ["reconcile"], ["policy", "cancel"], ["policy", "set"], ["perps", "revoke"], ["perps", "close"], ["perps", "close-all"], ["price"], ["research", "market"]]) assert.deepEqual(needs(always), [], always.join(" "));
  assert.deepEqual(M.modulesForIntent({ cmd: "nobody listed this" }).map((n) => n.module), ["trading", "payments", "identity", "automation"]);
});

test("--modules takes the five names, spelled exactly, and always keeps research", () => {
  assert.deepEqual(M.parseModules("trading"), ["research", "trading"]);
  assert.deepEqual(M.parseModules("automation, payments"), ["research", "payments", "automation"]);
  assert.equal(M.parseModules(undefined), undefined);
  for (const bad of ["", ",", "all", "Trading", "trading,swaps", "none"]) assert.throws(() => M.parseModules(bad), /--modules must be one or more of/, bad);
});

// ---------- nothing chosen ----------

test("no choice: nothing about modules is written, shown or refused, and a new folder is not created by asking", async () => {
  const home = agent();
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file("policy.json"), "utf8")), "modules"), false);
  assert.deepEqual(await moduleState(), { chosen: null, unreadable: null });
  assert.doesNotMatch(kit(["policy", "show"], { home }).stdout, /modules/);
  const help = kit(["help"], { home });
  const { HELP } = await import("../src/cli/usage.js");
  assert.equal(help.stdout.trimEnd(), HELP.trimEnd());
  assert.equal(M.helpFor(HELP, await moduleState()), HELP);
  assert.equal(Object.hasOwn(JSON.parse(kit(["help", "--json"], { home }).stdout), "modules"), false);
  await reserve(loadPolicy(), { kind: "swap", chain: "base", usd: 1 });
  const nowhere = join(dir, "never-made");
  process.env.SATO_AGENT_HOME = nowhere;
  assert.equal(await grantProblem(M.modulesFor(["swap"])), null);
  assert.equal(fs.existsSync(nowhere), false);
});

// ---------- outside the choice ----------

const TYPED = {
  payments: [["send", "--chain", "base", "--to", OTHER, "--amount", "1"], ["sell", "serve"],["pay", "https://example.com/x"], ["buy", "https://example.com/x"], ["checkout", "https://example.com/x"], ["order", "B000000000"], ["order", "--available"], ["giftcard", "search", "x"], ["giftcard", "detail", "x"], ["giftcard", "buy", "x"], ["backup", "--reveal"], ["settings", "set", "--ship-name", "A"], ["settings", "set", "--stdin"]],
  trading: [["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1"], ["bridge", "--chain", "base", "--to-chain", "solana", "--asset", "USDC", "--amount", "1"], ["perps", "setup"], ["perps", "enable"], ["perps", "open", "--market", "BTC"], ["settings", "set", "--referrer", OTHER], ["exchange", "order", "BTC-USD", "buy", "--limit", "1", "--size", "1"], ["exchange", "enable", "--per-order", "1", "--per-day", "1"], ["exchange", "limits"]],
  identity: [["register", "--name", "x"], ["join"], ["passport", "keep"], ["passport", "issue-claim"], ["passport", "prove"], ["passport", "set-wallet"], ["referral", "create"], ["referral", "set-payout", OTHER], ["referral", "offer"]],
};

test("the commands typed below are all the commands and forms under a module", () => {
  for (const [module, lines] of Object.entries(TYPED)) {
    const words = (l) => { const w = l.filter((x) => !x.startsWith("-")); return M.COMMAND_MODULES[`${w[0]} ${w[1]}`] ? `${w[0]} ${w[1]}` : w[0]; };
    const typed = new Set(lines.map(words));
    for (const [name, m] of Object.entries(M.COMMAND_MODULES)) if (m === module) assert.ok(typed.has(name), `${name} is not tried below`);
  }
});

for (const [module, lines] of Object.entries(TYPED)) {
  const others = M.KIT_MODULES.filter((m) => m !== module && m !== "automation").join(",");
  test(`without ${module}: each of its commands ends with exit 3 before a key, the ledger or the network, naming the next step`, () => {
    const home = agent(others);
    const before = fs.readdirSync(home).sort();
    const ledgerBefore = fs.readFileSync(file("ledger.jsonl"), "utf8");
    for (const line of lines) {
      const r = kit([...line, "--json"], { home });
      const name = line.join(" ");
      assert.equal(r.status, 3, `${name}: ${r.stdout}${r.stderr}`);
      const d = JSON.parse(r.stdout);
      assert.deepEqual(d.refused.map((x) => x.rule), ["module_not_enabled"], name);
      assert.deepEqual([d.sato_agent.ok, d.sato_agent.result, d.sato_agent.exit_code, d.sato_agent.error.code], [false, "refused", 3, "module_not_enabled"]);
      assert.deepEqual([d.sato_agent.next.by, d.sato_agent.next.action], ["owner", "choose_modules"]);
      assert.equal(d.refused[0].command, "sato-agent policy set --modules research,trading,payments,identity");
      assert.deepEqual(r.touched, ["integrity.json", "policy.json", "practice.json"], `${name} read only the choice and its seal`);
      assert.deepEqual(r.net, [], name);
      assert.deepEqual(r.loaded.filter((f) => HOLDS_KEYS.test(f) || f === "src/ledger.js"), [], name);
    }
    const r = kit(lines[0], { home });
    assert.equal(r.status, 3);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, new RegExp(`^REFUSED module_not_enabled: \`${lines[0][0]}\` needs the ${module} module, and the owner chose [a-z, ]+ for this agent\\. Nothing was signed or sent\\. Only the owner can add it: \`sato-agent policy set --modules research,trading,payments,identity\`\\. That command is for the owner; an AI never runs it by itself\\. It takes effect at once\\.\\n$`));
    assert.deepEqual(fs.readdirSync(home).sort(), before, "no file made");
    assert.equal(fs.readFileSync(file("ledger.jsonl"), "utf8"), ledgerBefore, "nothing recorded");
  });
}

test("a dry run is refused too: there is no preview to keep", () => {
  const home = agent("payments");
  const r = kit(["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1", "--dry-run"], { home });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /module_not_enabled/);
  assert.deepEqual(r.net, []);
});

test("trading alone does not cover paying: `bridge --to` needs payments as well, a plain bridge does not", () => {
  const home = agent("trading");
  const to = kit(["bridge", "--chain", "base", "--to-chain", "solana", "--asset", "USDC", "--amount", "1", "--to", OTHER], { home });
  assert.equal(to.status, 3);
  assert.match(to.stderr, /`bridge --to` needs the payments module/);
  assert.deepEqual(to.net, []);
  assert.doesNotMatch(kit(["bridge", "--chain", "base", "--to-chain", "solana", "--asset", "USDC", "--amount", "1"], { home }).stderr, /module_not_enabled/);
});

test("a referral address on standard input is asked for the trading module before it is looked up or saved", () => {
  const home = agent("payments");
  const r = kit(["settings", "set", "--stdin"], { home, input: JSON.stringify({ referrer: "sunny-otter" }) });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /`settings set --referrer` needs the trading module/);
  assert.deepEqual(r.net, []);
  assert.equal(fs.existsSync(file("settings.json")), false);
});

test("research, price, looking, cancelling and closing are there with every choice", () => {
  const home = agent("research");
  for (const line of [["research", "market"], ["price", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1"], ["address"], ["status"], ["history"], ["reconcile"], ["policy", "show"], ["policy", "cancel"], ["settings", "show"], ["settings", "set", "--referrer", "none"], ["settings", "set", "--ship-clear"], ["perps", "status"], ["perps", "revoke"], ["perps", "close-all"], ["orders"], ["doctor"], ["backup"], ["referral", "decline"], ["bridge", "status"]]) {
    const r = kit(line, { home });
    assert.doesNotMatch(r.stdout + r.stderr, /module_not_enabled|modules_unreadable/, line.join(" "));
  }
  for (const line of [["research", "market"], ["price", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1"]]) assert.deepEqual(kit(line, { home }).touched, [], `${line[0]} touches none of the agent's files`);
});

// ---------- help ----------

test("help shows what is there, and says what was left out and why; the --json list agrees with it and with the door", async () => {
  const home = agent("payments");
  const r = kit(["help"], { home });
  assert.equal(r.status, 0);
  assert.deepEqual(r.touched, ["integrity.json", "policy.json"]);
  const [shown, rest] = r.stdout.split("\nLeft out. ");
  assert.match(shown, /^ {2}pay <url>/m);
  assert.match(shown, /^ {2}settings set --referrer none/m);
  assert.doesNotMatch(shown, /^ {2}(swap|register|join|perps open|perps setup|perps enable|referral create)\b/m);
  assert.match(shown, /^ {2}perps revoke/m);
  assert.match(rest, /^The owner chose these modules for this agent: research, payments\./);
  assert.match(rest, /\n {2}trading: swap, bridge, settings set --referrer, perps setup, perps enable, perps open, exchange order, exchange enable, exchange limits\n/);
  const d = JSON.parse(kit(["help", "--json"], { home }).stdout);
  const listed = d.commands.map((c) => c.command);
  assert.deepEqual(listed, COMMANDS.map((c) => c.name).filter((n) => ![..."trading identity automation".split(" ")].includes(M.COMMAND_MODULES[n])));
  assert.deepEqual(d.modules.chosen, ["research", "payments"]);
  for (const { command, module } of d.modules.left_out) {
    assert.ok(["trading", "identity", "automation"].includes(module));
    assert.equal(listed.includes(command), false, command);
  }
  assert.match(kit(["help"], { home: agent("automation") }).stdout, /auto run-due/);
});

// ---------- narrowing and widening ----------

test("narrowing and widening are both in force at once; widening is logged as a raise and said in the owner's words", async () => {
  agent("trading,payments");
  const narrowed = setPolicy({ modules: "payments" });
  assert.deepEqual(narrowed.policy.modules, ["research", "payments"]);
  assert.equal(narrowed.raised, false);
  assert.deepEqual((await moduleState()).chosen, ["research", "payments"]);
  const swap = ["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1"];
  const r = kit(swap);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /^REFUSED module_not_enabled: /);

  const wider = cli(["policy", "set", "--modules", "payments,trading"]);
  assert.equal(wider.status, 0, wider.stderr);
  assert.match(wider.stdout, /Changed, in effect now \(modules widened\)/);
  assert.match(wider.stdout, /modules: +research, trading, payments/);
  const row = entries().filter((e) => e.kind === "policy").at(-1);
  assert.deepEqual([row.status, row.raises], ["raised", ["modules widened"]]);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file("policy.json"), "utf8")), "pending"), false);
  assert.deepEqual((await moduleState()).chosen, ["research", "trading", "payments"]);
  assert.doesNotMatch(kit(swap).stderr, /module_not_enabled/, "the module no longer stands in its way");
});

test("one change that takes one module and adds another: both at once, logged as a raise", async () => {
  agent("trading");
  assert.deepEqual(setPolicy({ modules: "payments" }).raises, ["modules widened"]);
  assert.deepEqual((await moduleState()).chosen, ["research", "payments"]);
  setPolicy({ modules: "research" });
  assert.deepEqual((await moduleState()).chosen, ["research"]);
});

test("the first choice in a folder with limits is a tightening; every module again is a raise", async () => {
  agent();
  const first = setPolicy({ modules: "trading" });
  assert.deepEqual([first.policy.modules, first.raised], [["research", "trading"], false]);
  const all = setPolicy({ modules: M.KIT_MODULES.join(",") });
  assert.deepEqual([...all.policy.modules].sort(), [...M.KIT_MODULES].sort());
  assert.deepEqual(all.raises, ["modules widened"]);
  assert.deepEqual(raisesBetween({ modules: ["research"] }, {}).filter((x) => /modules/.test(x)), ["modules widened"], "taking the field away is a raise as well");
});

test("a module an older version left waiting is in force, and the reader agrees with the limits' own fold", async () => {
  agent("payments");
  const wider = ["research", "payments", "identity"];
  const pending = { modules: { values: { modules: wider }, effective_at: new Date(Date.now() + 60_000_000).toISOString() } };
  I.commitPolicy(I.policyFileText({ ...loadPolicy(), pending }), { kind: "test", status: "x" });
  const stored = JSON.parse(fs.readFileSync(file("policy.json"), "utf8"));
  assert.ok(stored.pending, "the file is still as the older version wrote it");
  assert.deepEqual(M.modulesInForce(stored), wider);
  assert.deepEqual(fold(stored).modules, wider);
  assert.deepEqual((await moduleState()).chosen, wider);
  setPolicy({ perTx: "10" });
  assert.deepEqual((await moduleState()).chosen, wider, "another change leaves the modules alone");
});

// ---------- what was made under a wider choice ----------

test("an approval code asked for before the narrowing: not used, still listed, and it stays unused", async () => {
  agent("trading,payments");
  const swap = { cmd: "swap", chain: "base", from: "USDC", to: "ETH", amount: "1" };
  const send = { cmd: "send", chain: "base", to: OTHER, amount: "1" };
  const code = (await requestApproval(swap)).code ?? Object.keys(codes())[0];
  setPolicy({ modules: "payments" });
  const kept = codes()[code];
  assert.ok(kept);
  const r = kit(["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1", "--approve", code]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /module_not_enabled/);
  // and past the door, where the code would be used
  await assert.rejects(consumeApproval(code, swap), outside);
  assert.deepEqual(codes()[code], kept, "the code is as it was");
  for (const cmd of ["perps enable", "perps open", "bridge", "settings set --referrer", "join", "something new"]) await assert.rejects(consumeApproval(code, { cmd }), outside, cmd);
  // a code for something still chosen works as before
  const other = (await requestApproval(send)).code ?? Object.keys(codes()).find((c) => c !== code);
  await consumeApproval(other, send);
});

test("narrowed while a command was already running: the ledger reserves nothing, perps open nothing", async () => {
  agent("trading,payments", { swapSlippageBps: "100", perps: "on", perpMarkets: "BTC", perpMaxOrder: "50", perpMaxDay: "50", perpMaxLeverage: "2", perpMaxOrdersPerDay: "5" });
  const ctx = { coin: "BTC", leverage: 1, marketMax: 40, notional: 10, band: null, totals: { orders: 0, opened_notional_usd: 0 }, account: { equity: 150, open_notional: 0 } };
  assert.deepEqual(openLimitRefusals(loadPolicy(), ctx), [], "with trading, it may open");
  const early = loadPolicy(); // what the running command read when it started
  setPolicy({ modules: "payments" });
  for (const kind of ["swap", "bridge", "perp", "register", "nobody listed this"]) await assert.rejects(reserve(early, { kind, chain: "base", usd: 1 }), (e) => e.refusals.some((r) => r.rule === "module_not_enabled"), kind);
  await reserve(loadPolicy(), { kind: "send", chain: "base", usd: 1, to: OTHER });
  assert.deepEqual(openLimitRefusals(loadPolicy(), ctx).map((r) => r.rule), ["module_not_enabled"]);
});

test("an unfinished swap from before the narrowing can be looked at and reconciled, not run again", async () => {
  const home = agent("trading,payments");
  const { id } = await reserve(loadPolicy(), { kind: "swap", chain: "base", usd: 2, from: "USDC", to: "ETH" });
  setPolicy({ modules: "payments" });
  assert.match(kit(["status"], { home }).stdout, /\$2/);
  assert.match(kit(["history"], { home }).stdout, /swap/);
  const r = kit(["reconcile", "--json"], { home });
  assert.doesNotMatch(r.stdout, /module_not_enabled/);
  assert.ok(r.stdout.includes(id), r.stdout);
  await record({ id, kind: "swap", status: "failed" }); // what a reconcile that found proof writes
  assert.equal(entries().filter((e) => e.id === id).at(-1).status, "failed");
  assert.equal(kit(["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1"], { home }).status, 3);
});

test("swaps turned on under a wider choice: once trading is taken away, the swap stays refused", async () => {
  agent("trading", { swaps: "off" });
  setPolicy({ swaps: "on" });
  assert.notEqual(loadPolicy().swaps_off, true);
  setPolicy({ modules: "payments" });
  await assert.rejects(reserve(loadPolicy(), { kind: "swap", chain: "base", usd: 1 }), (e) => e.refusals.some((r) => r.rule === "module_not_enabled"));
  assert.equal((await grantProblem(M.modulesFor(["swap"]))).refusals[0].rule, "module_not_enabled");
});

// ---------- a choice that cannot be read ----------

const DAMAGE = {
  "cut off": (t) => t.slice(0, 40),
  "changed outside the kit": (t) => t.replace('"payments"', '"payments","trading"'),
  "the choice taken out": (t) => { const p = JSON.parse(t); delete p.modules; return JSON.stringify(p, null, 2) + "\n"; },
  missing: () => null,
  empty: () => "",
};
for (const [what, damage] of Object.entries(DAMAGE)) {
  test(`policy.json ${what}: everything under a module is refused, naming the file and nothing in it; looking and repair still work`, async () => {
    const home = agent("payments");
    const marker = ["not", "for", "printing"].join("-");
    const damaged = damage(fs.readFileSync(file("policy.json"), "utf8"));
    if (damaged === null) fs.rmSync(file("policy.json"));
    else fs.writeFileSync(file("policy.json"), damaged + (what === "cut off" ? marker : ""));
    for (const line of [["pay", "https://example.com/x"], ["swap"], ["register", "--name", "x"], ["join"], ["perps", "enable"]]) {
      const r = kit([...line, "--json"], { home });
      assert.equal(r.status, 3, `${line}: ${r.stdout}`);
      const d = JSON.parse(r.stdout);
      assert.equal(d.refused[0].rule, "modules_unreadable");
      assert.ok(d.refused[0].message.includes(file("policy.json")));
      assert.match(d.refused[0].message, /--modules included\.$/, "not cut off");
      assert.equal(d.sato_agent.next.by, "owner");
      assert.equal(d.sato_agent.next.action, "decide_repair");
      assert.doesNotMatch(r.stdout + r.stderr, new RegExp(marker));
      assert.deepEqual(r.net, []);
      assert.deepEqual(r.loaded.filter((f) => HOLDS_KEYS.test(f)), []);
    }
    await assert.rejects(consumeApproval("00000000", { cmd: "send" }), (e) => e.refusals?.[0].rule === "modules_unreadable");
    assert.match(kit(["help"], { home }).stdout, /Left out\. which modules the owner chose for this agent, if any, cannot be told/);
    assert.doesNotMatch(kit(["status"], { home }).stderr, /modules_unreadable/);
    assert.doesNotMatch(kit(["repair"], { home }).stderr, /modules_unreadable/);
    assert.deepEqual((await moduleState()).chosen, ["research", "payments"], "a repair puts the recorded choice back");
  });
}

test("policy.json gone or edited and no line in the ledger to say what it was: refused, because the seal is still there", async () => {
  for (const edit of [() => fs.rmSync(file("policy.json")), () => fs.writeFileSync(file("policy.json"), "{}")]) {
    agent("payments");
    edit();
    fs.writeFileSync(file("ledger.jsonl"), "");
    assert.equal((await moduleState()).unreadable, file("policy.json"));
    assert.equal((await grantProblem(M.modulesFor(["swap"]))).refusals[0].rule, "modules_unreadable");
  }
});

test("a value the kit never writes, sealed or not, refuses what spends", async () => {
  for (const modules of [[], ["everything"], "trading", null, { trading: true }]) {
    agent();
    I.commitPolicy(I.policyFileText({ ...loadPolicy(), modules }), { kind: "test", status: "x" });
    assert.deepEqual(policyShapeProblems(JSON.parse(fs.readFileSync(file("policy.json"), "utf8"))), ["modules"]);
    assert.equal((await moduleState()).unreadable, file("policy.json"), JSON.stringify(modules));
    assert.equal(kit(["pay", "https://example.com/x"]).status, 3);
  }
});

test("a repair puts the choice back with the limits it was recorded with", async () => {
  agent("payments");
  await reserve(loadPolicy(), { kind: "send", chain: "base", usd: 1, to: OTHER });
  // the last ledger line gone and the limits edited: the change that set them is still in the record
  fs.writeFileSync(file("ledger.jsonl"), fs.readFileSync(file("ledger.jsonl"), "utf8").split("\n").slice(0, -2).join("\n") + "\n");
  fs.writeFileSync(file("policy.json"), fs.readFileSync(file("policy.json"), "utf8").replace('"max_usd_per_day": 20', '"max_usd_per_day": 9999'));
  I.repair();
  assert.equal(loadPolicy().max_usd_per_day, 20);
  assert.deepEqual((await moduleState()).chosen, ["research", "payments"]);
});

test("a repair that finds no limits although modules were chosen: refused until the owner names them again, and then in force at once", async () => {
  agent("payments");
  // the ledger emptied and policy.json gone: only the seal still says that the owner chose, not what
  fs.writeFileSync(file("ledger.jsonl"), "");
  fs.rmSync(file("policy.json"));
  I.repair();
  assert.equal(fs.existsSync(file("policy.json")), false);
  assert.equal((await moduleState()).unreadable, file("policy.json"));
  setPolicy(LIMITS);
  assert.equal((await moduleState()).unreadable, file("policy.json"), "limits alone bring no module back");
  assert.deepEqual(setPolicy({ modules: "payments" }).raises, ["modules widened"], "measured from research alone, so it is logged as a raise");
  assert.deepEqual((await moduleState()).chosen, ["research", "payments"]);
});

// ---------- the kit is never led to believe that nobody ever chose ----------

const rowsNow = () => fs.readFileSync(file("ledger.jsonl"), "utf8").split("\n").filter(Boolean);
const writeRows = (rows) => fs.writeFileSync(file("ledger.jsonl"), rows.map((r) => r + "\n").join(""));
const namesModules = (row) => row.includes('"modules"');
const without = (v) => JSON.stringify(v, (k, x) => (k === "modules" ? undefined : x));
/** `modules` taken out of policy.json, everything else as it was. */
const choiceOut = () => fs.writeFileSync(file("policy.json"), I.policyFileText(JSON.parse(without(JSON.parse(fs.readFileSync(file("policy.json"), "utf8"))))));
const remove = (...names) => names.forEach((n) => fs.rmSync(file(n), { force: true }));
const editSeal = (change) => { const s = JSON.parse(fs.readFileSync(file("integrity.json"), "utf8")); change(s); fs.writeFileSync(file("integrity.json"), JSON.stringify(s, null, 2) + "\n"); };

const TAMPERED = {
  "a. modules out of policy.json, the ledger row that names them deleted": () => { choiceOut(); writeRows(rowsNow().filter((r) => !namesModules(r))); },
  "b. modules out of policy.json and out of the ledger rows": () => { choiceOut(); writeRows(rowsNow().map((r) => without(JSON.parse(r)))); },
  "c. modules out of policy.json, the ledger row that names them corrupted": () => { choiceOut(); writeRows(rowsNow().map((r) => (namesModules(r) ? r.slice(0, 30) : r))); },
  "d. policy.json, integrity.json and ledger.jsonl deleted": () => remove("policy.json", "integrity.json", "ledger.jsonl"),
  "e. the ledger emptied and policy.json edited": () => { choiceOut(); fs.writeFileSync(file("ledger.jsonl"), ""); },
  "f. as a, and the mark taken out of the seal": () => { choiceOut(); writeRows(rowsNow().filter((r) => !namesModules(r))); editSeal((s) => delete s.modules_chosen); },
  "g. as a, and the seal damaged": () => { choiceOut(); writeRows(rowsNow().filter((r) => !namesModules(r))); fs.writeFileSync(file("integrity.json"), "{"); },
  "h. the seal and policy.json deleted, the ledger one line without a chain": () => { remove("policy.json", "integrity.json"); writeRows(['{"kind":"note"}']); },
  "i. all three deleted, a new seal made while wallet.json was elsewhere": () => {
    remove("policy.json", "integrity.json", "ledger.jsonl");
    fs.renameSync(file("wallet.json"), file("elsewhere"));
    setPolicy(LIMITS);
    fs.renameSync(file("elsewhere"), file("wallet.json"));
  },
};
const SIGNS = [["backup", "--reveal"], ["referral", "create", "--chain", "base"], ["referral", "set-payout", OTHER], ["join"], ["passport", "keep"], ["passport", "issue-claim"], ["passport", "prove"], ["passport", "set-wallet", "--agent-id", "1"]];

// In a, b, c and e something in the folder still says that the owner chose modules. In the others every such record is gone, and only
// what says so counts: after the repair the kit reads the folder as one where no module was ever chosen.
const stillSaid = ([state]) => /^[abce]\./.test(state);

for (const [state, tamper] of Object.entries(TAMPERED).filter((s) => !stillSaid(s))) {
  test(`${state}: nothing is spent until a repair, and with no record of a choice left, none is assumed`, async () => {
    agent();
    setPolicy({ modules: "research" });
    tamper();
    const wallet = fs.readFileSync(file("wallet.json"), "utf8");
    const spend = () => cli(["send", "--chain", "base", "--to", OTHER, "--amount", "1", "--skip-check"]);
    const frozen = spend();
    assert.equal(frozen.status, 3, frozen.stderr);
    assert.match(frozen.stderr, /^REFUSED (ledger_tampered|policy_tampered|wallet_tampered|modules_unreadable): /);
    // Until the repair, what signs or shows a key is refused too.
    for (const line of SIGNS) {
      const r = cli(line);
      assert.equal(r.status, 3, `${line.join(" ")}: ${r.stderr}`);
      assert.match(r.stderr, /^REFUSED (modules_unreadable|wallet_tampered): /, line.join(" "));
      assert.equal(r.stdout, "");
    }
    assert.equal(cli(["repair"]).status, 0);
    assert.deepEqual(await moduleState(), { chosen: null, unreadable: null });
    assert.doesNotMatch(spend().stderr, /REFUSED (modules_unreadable|module_not_enabled)/);
    assert.equal(fs.readFileSync(file("wallet.json"), "utf8"), wallet);
  });
}

for (const [state, tamper] of Object.entries(TAMPERED).filter(stillSaid)) {
  test(`${state}: what signs or shows a key stays refused before and after a repair, and after new limits, until --modules`, async () => {
    agent();
    setPolicy({ modules: "research" });
    fs.writeFileSync(file("settings.json"), JSON.stringify({ referral_name: "sunny-otter", referral_chain: "base" }));
    tamper();
    const wallet = fs.readFileSync(file("wallet.json"), "utf8");
    const refused = (when) => {
      for (const line of SIGNS) {
        const r = cli(line);
        assert.equal(r.status, 3, `${when}, ${line.join(" ")}: ${r.stderr}`); // (stdout could hold the test wallet's keys)
        assert.match(r.stderr, /^REFUSED (modules_unreadable|wallet_tampered): /, `${when}, ${line.join(" ")}`);
        assert.equal(r.stdout, "");
      }
    };
    const limits = ["policy", "set", "--chains", "base", "--per-tx", "5", "--per-day", "20"];
    const works = (when) => { for (const line of [["status"], ["history"], ["reconcile"]]) assert.doesNotMatch(cli(line).stderr, /modules/, `${when}, ${line}`); };
    refused("before");
    works("before");
    assert.equal(cli(limits).status, 3, "limits are frozen until the repair");
    const fixed = cli(["repair"]);
    assert.equal(fixed.status, 0, fixed.stderr);
    refused("after");
    works("after");
    assert.equal((await grantProblem(M.modulesFor(["join"]))).refusals[0].rule, "modules_unreadable");
    // Limits alone are the owner's to set; they bring no module back.
    const bare = cli(limits);
    assert.equal(bare.status, 0, bare.stderr);
    assert.equal((await moduleState()).unreadable, file("policy.json"), "and no module comes back");
    refused("after new limits");
    assert.equal(cli(["repair"]).status, 0);
    refused("after a second repair");
    // The owner's way out: naming the modules, in force at once.
    assert.equal(cli([...limits, "--modules", "identity"]).status, 0);
    assert.deepEqual((await moduleState()).chosen, ["research", "identity"]);
    assert.equal(fs.readFileSync(file("wallet.json"), "utf8"), wallet);
  });
}

/** State j: all three deleted, `init` run while wallet.json was elsewhere, and the owner's wallet put back over the new one. */
function otherSeal(damage = (wallet) => wallet) {
  agent();
  setPolicy({ modules: "research" });
  fs.writeFileSync(file("settings.json"), JSON.stringify({ referral_name: "sunny-otter", referral_chain: "base" }));
  remove("policy.json", "integrity.json", "ledger.jsonl");
  const wallet = fs.readFileSync(file("wallet.json"), "utf8");
  remove("wallet.json");
  initWallet();
  fs.writeFileSync(file("wallet.json"), damage(wallet));
}
const NOT_WHOLE = { "the owner's wallet": undefined, "a damaged wallet file": (w) => w.slice(0, 40), "a wallet file without addresses": (w) => JSON.stringify({ ...JSON.parse(w), evm: { private_key: JSON.parse(w).evm.private_key } }) };

for (const [what, damage] of Object.entries(NOT_WHOLE)) {
  test(`j. all three deleted, a new seal made by \`init\`, then ${what} put back: nothing signs with it, and repair does not accept it`, () => {
    otherSeal(damage);
    const refused = (when) => {
      for (const line of [...SIGNS, ["referral", "create", "--chain", "solana"], ["referral", "create", "--chain", "base", "--payout", OTHER]]) {
        const r = kit(line);
        assert.equal(r.status, 3, `${when}, ${line.join(" ")}: ${r.stderr}`);
        assert.match(r.stderr, /^REFUSED wallet_tampered: /, `${when}, ${line.join(" ")}`);
        assert.equal(r.stdout, "");
        assert.deepEqual(r.net, [], `${when}, ${line.join(" ")}`);
      }
    };
    refused("before");
    assert.notEqual(cli(["repair"]).status, 0);
    refused("after");
    for (const line of [["status"], ["history"], ["reconcile"]]) assert.doesNotMatch(cli(line).stderr, /modules/, line.join(" "));
  });
}

test("the Bitrefill sign-in: signed only with the wallet the seal names, for every gift card command; as before in a healthy folder", async () => {
  const B = await import("../src/bitrefill.js");
  const asks = {
    search: (deps) => B.searchProducts("amazon", {}, deps),
    detail: (deps) => B.productDetail("amazon-us", deps),
    status: (deps) => B.invoiceStatus(INVOICE, deps),
    "buy --dry-run": (deps) => B.buyGiftcard({ product: "amazon-us", value: "25", dryRun: true }, deps),
  };
  const signedIn = (world) => world.log.filter((l) => l.siwx).length;
  for (const [name, ask] of Object.entries(asks)) {
    otherSeal();
    const world = bitrefillWorld();
    // (`giftcard status` turns anything that stops its lookup into "pending" with the reason, so a code already saved is still shown.)
    if (name === "status") assert.match((await ask({ fetchImpl: world.fetch })).reason, /^REFUSED wallet_tampered: /);
    else await assert.rejects(ask({ fetchImpl: world.fetch }), (e) => e.refusals?.[0]?.rule === "wallet_tampered", name);
    assert.equal(world.log.length, 0, `${name}: Bitrefill is asked nothing`);
    for (const healthy of [() => agent(), () => agent("research"), ...(name.startsWith("buy") ? [] : [() => olderFolder({ limits: true })])]) {
      healthy();
      const w = bitrefillWorld();
      // (The card costs more than these limits allow: refused after the sign-in, as before.)
      await ask({ fetchImpl: w.fetch }).catch((e) => assert.equal(e.refusals?.[0]?.rule, "max_usd_per_tx", `${name}: ${e.message}`));
      assert.equal(signedIn(w), 1, `${name}: ${healthy}`);
    }
  }
  // A saved session needs no signature, so a card already paid for can still be looked up with it.
  agent();
  await asks.status({ fetchImpl: bitrefillWorld().fetch });
  editSeal((s) => { s.wallet = { evm: OTHER, solana: s.wallet.solana }; });
  const again = bitrefillWorld();
  await asks.status({ fetchImpl: again.fetch });
  assert.equal(signedIn(again), 0);
});

const seal = () => JSON.parse(fs.readFileSync(file("integrity.json"), "utf8"));

test("limits that are still in force beside a lost choice: changing them, down or up, brings no module back; naming the modules does", async () => {
  agent("trading");
  choiceOut();
  editSeal((s) => { s.policy_sha256 = createHash("sha256").update(fs.readFileSync(file("policy.json"))).digest("hex"); });
  const lost = async (when) => {
    assert.equal((await moduleState()).unreadable, file("policy.json"), when);
    assert.equal(seal().modules_chosen, true, when);
    assert.doesNotMatch(fs.readFileSync(file("policy.json"), "utf8"), /"modules"/, when);
  };
  await lost("before");
  for (const [change, raised] of [[{ perDay: "10" }, false], [{ swaps: "off" }, false], [{ perDay: "50" }, true], [{ perTx: "none" }, true], [{ chains: "base,solana" }, true]]) {
    assert.equal(setPolicy(change).raised, raised, JSON.stringify(change));
    await lost(`after ${JSON.stringify(change)}`);
  }
  assert.deepEqual([loadPolicy().max_usd_per_day, loadPolicy().max_usd_per_tx], [50, null]);
  cli(["perps", "revoke"]);
  assert.equal(loadPolicy().perps_off, true);
  await lost("after perps revoke");
  assert.deepEqual(setPolicy({ modules: "trading" }).raises, ["modules widened"], "measured from research alone");
  assert.deepEqual((await moduleState()).chosen, ["research", "trading"]);
});

test("the seal says that modules were chosen once they were, through every later write and repair; a folder where nobody chose never does", () => {
  agent();
  const writes = [
    () => record({ kind: "note", status: "x" }),
    () => I.commitPerps("{}\n", { kind: "note", status: "x" }),
    () => setPolicy({ perDay: "10" }),
    () => { fs.writeFileSync(file("policy.json"), "{"); I.repair(); }, // the recorded limits come back
    () => { fs.writeFileSync(file("ledger.jsonl"), rowsNow().slice(0, -1).map((r) => r + "\n").join("")); I.repair(); }, // a new ledger line pins the rest
  ];
  for (const write of writes) {
    write();
    assert.equal("modules_chosen" in seal(), false, String(write));
  }
  setPolicy({ modules: "payments" });
  for (const write of writes) {
    write();
    assert.equal(seal().modules_chosen, true, String(write));
  }
});

test("damage to one file where nobody chose modules: the commands under a module stay as they were, and limits are set without --modules", async () => {
  for (const damage of [() => fs.writeFileSync(file("ledger.jsonl"), ""), () => fs.writeFileSync(file("policy.json"), "{"), () => remove("policy.json"), () => remove("ledger.jsonl")]) {
    agent();
    damage();
    assert.deepEqual(await moduleState(), { chosen: null, unreadable: null }, String(damage));
    I.repair();
    assert.deepEqual(await moduleState(), { chosen: null, unreadable: null }, String(damage));
    setPolicy(LIMITS);
    assert.equal(loadPolicy().modules, undefined);
  }
});

/** What v0.1 to v0.5.4 left: a version 1 wallet with no seal, and after the first `policy set` the limits and a ledger without a chain. */
function olderFolder({ limits }) {
  const home = agent();
  const wallet = JSON.parse(fs.readFileSync(file("wallet.json"), "utf8"));
  const policy = fs.readFileSync(file("policy.json"), "utf8");
  for (const f of fs.readdirSync(home)) fs.rmSync(join(home, f), { recursive: true, force: true });
  fs.writeFileSync(file("wallet.json"), JSON.stringify({ ...wallet, version: 1 }));
  if (!limits) return;
  fs.writeFileSync(file("policy.json"), policy);
  writeRows([JSON.stringify({ id: "p", ts: new Date().toISOString(), kind: "policy", to: JSON.parse(policy) })]);
}
const nothingChosen = { chosen: null, unreadable: null };

test("a folder of a version before the seal, with limits: nothing changes, and its seal says nothing of modules", async () => {
  olderFolder({ limits: true });
  assert.deepEqual(await moduleState(), nothingChosen);
  const r = kit(["referral", "create", "--chain", "base"]);
  assert.doesNotMatch(r.stderr, /REFUSED/);
  assert.ok(r.net.length > 0, "it goes on to ask Sato Hub, as before");
  assert.equal(I.inspect().sealed, true);
  assert.equal("modules_chosen" in seal(), false);
  setPolicy({ perDay: "10" });
  assert.deepEqual(await moduleState(), nothingChosen);
});

test("a folder of a version before the seal that never had limits, only a wallet: what signs waits for `repair`, then nothing is left of it", async () => {
  olderFolder({ limits: false });
  const r = kit(["referral", "create", "--chain", "base"]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /^REFUSED wallet_tampered: this folder has no seal naming its wallet/);
  assert.match(kit(["status"]).stdout, /0x/);
  I.repair();
  assert.deepEqual(await moduleState(), nothingChosen);
  assert.equal("modules_chosen" in seal(), false);
  setPolicy(LIMITS);
  assert.equal(loadPolicy().modules, undefined);
});

test("a choice that cannot be told leaves the owner looking, cancelling, narrowing, unpausing, revoking and closing", async () => {
  agent("trading,payments");
  setPolicy({ modules: "trading,payments,identity" });
  choiceOut();
  writeRows(rowsNow().filter((r) => !namesModules(r)));
  I.repair();
  assert.equal((await moduleState()).unreadable, file("policy.json"));
  for (const line of [["status"], ["history"], ["reconcile"], ["repair"], ["unpause"], ["policy", "show"], ["policy", "cancel"], ["perps", "revoke"], ["perps", "close-all"], ["passport", "cancel-claim"]]) assert.doesNotMatch(cli(line).stderr, /modules_unreadable|module_not_enabled/, line.join(" "));
  setPolicy({ ...LIMITS, modules: "trading" });
  setPolicy({ modules: "research" });
  assert.deepEqual((await moduleState()).chosen, ["research"]);
});

// ---------- what a refusal offers ----------

test("a refusal offers the command that keeps the modules there are, and running it ends the refusal at once", async () => {
  agent("trading");
  const r = kit(["pay", "https://example.com/x"]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /`sato-agent policy set --modules research,trading,payments`\. That command is for the owner; an AI never runs it by itself\. It takes effect at once\.\n$/);
  await assert.rejects(reserve(loadPolicy(), { kind: "send", chain: "base", usd: 1, to: OTHER }), (e) => e.refusals.some((x) => x.command === "sato-agent policy set --modules research,trading,payments"));
  setPolicy({ modules: "research,trading,payments" });
  assert.deepEqual((await moduleState()).chosen, ["research", "trading", "payments"]);
  await reserve(loadPolicy(), { kind: "send", chain: "base", usd: 1, to: OTHER });
});

test("the module taken away after the door, before the code is used: `settings set --referrer` and the identity commands refuse by the rule (exit 3)", async (t) => {
  const { begin } = await import("../src/cli/io.js");
  t.after(() => begin({ flags: {}, machine: null }));
  agent("trading,identity");
  const intent = { cmd: "join" };
  const join1 = await requestApproval(intent);
  const referrer = await requestApproval({ cmd: "settings set --referrer", referrer: "sunny-otter" });
  setPolicy({ modules: "trading" });
  begin({ flags: { approve: join1.code }, machine: null });
  const { authorizeOwner } = await import("../src/cli/sign.js");
  await assert.rejects(authorizeOwner(intent, []), outside);

  // here the owner takes trading away while Sato Hub is asked about the name
  t.mock.method(globalThis, "fetch", async () => {
    setPolicy({ modules: "research" });
    return new Response(JSON.stringify({ ok: true, active: true }), { status: 200 });
  });
  begin({ flags: { referrer: "sunny-otter", approve: referrer.code }, machine: null });
  const { main } = await import("../src/cli/settings.js");
  await assert.rejects(main("settings", ["set"]), outside);
  assert.ok(codes()[referrer.code], "the code is unused");
  assert.equal(fs.existsSync(file("settings.json")), false);
});

test("`passport set-wallet` asks again before it signs", async () => {
  const { setAgentWallet } = await import("../src/base.js");
  const { addresses } = await import("../src/wallet.js");
  agent("identity");
  const me = addresses().base;
  let signed = 0;
  const c = {
    chainKey: "base",
    account: { address: me, signTypedData: async () => signed++ },
    pub: {
      readContract: async ({ functionName }) => (functionName === "ownerOf" ? me : OTHER),
      getBalance: async () => 1n,
      getBlock: async () => { setPolicy({ modules: "research" }); return { timestamp: 1n }; },
    },
  };
  await assert.rejects(setAgentWallet({ agentId: "1", chain: "base" }, c), outside);
  assert.equal(signed, 0);
});
