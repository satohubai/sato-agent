// Wallet hardening, offline: every change to the limits is in force at once and a raise is logged as one, the ledger is hash-chained and sealed with the policy and the wallet (anything missing, cut short, reordered or edited freezes spending until
// `repair`, which never gives the 24-hour total back), backup and restore, and the approval wait. Nothing reaches a chain.

import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getBase58Decoder } from "@solana/kit";
import { freshHome } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PRELOAD = fileURLToPath(new URL("./approval-preload.js", import.meta.url));
freshHome();
const { setPolicy, loadPolicy, evaluate, PARTS } = await import("../src/policy.js");
const { initWallet, restoreWallet, backupKeys, parseBackup, addresses, evmAccount } = await import("../src/wallet.js");
const { record, reserve, spentLast24h, entries } = await import("../src/ledger.js");
const I = await import("../src/integrity.js");
const { Refused } = await import("../src/errors.js");
const { paths } = await import("../src/store.js");
const { requestApproval, consumeApproval, approvalTiming, APPROVAL_MIN_WAIT_MS } = await import("../src/approvals.js");

const DEAD = "0x000000000000000000000000000000000000dEaD";
const rules = (list) => list.map((r) => r.rule);
const frozenRules = () => rules(I.inspect().problems);
/** A new agent folder with a wallet and limits, as after setup. */
function agent(limits = { chains: "base,solana", perTx: "5", perDay: "20" }) {
  const home = freshHome();
  initWallet();
  setPolicy(limits);
  return home;
}
const file = (name) => join(process.env.SATO_AGENT_HOME, name);
const read = (name) => fs.readFileSync(file(name), "utf8");
const write = (name, text) => fs.writeFileSync(file(name), text);
const spend = async (usd = 1) => reserve(loadPolicy(), { kind: "send", chain: "base", usd, to: DEAD });
// `backup --reveal` prints only to a person at a terminal; the preload's SATO_TEST_TTY stands in for one.
const cli = (args, { home = process.env.SATO_AGENT_HOME, input, env = {} } = {}) =>
  spawnSync(process.execPath, ["--import", PRELOAD, BIN, ...args], { env: { ...process.env, SATO_AGENT_HOME: home, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x", SATO_AGENT_BASE_RPC: "http://127.0.0.1:9", SATO_AGENT_SOLANA_RPC: "http://127.0.0.1:9", ...(args.includes("--reveal") ? { SATO_TEST_TTY: "1" } : {}), ...env }, input, encoding: "utf8" });

// ------------------------------------------------------------------ changes to the limits

const lastPolicyRow = () => entries().filter((e) => e.kind === "policy").at(-1);

test("the help says every change takes effect at once, and offers no way around an approval", () => {
  const help = cli(["help"]).stdout;
  assert.doesNotMatch(help, /--now|--skip-delay|--force/);
  assert.match(help, /Every change takes effect at once/);
  assert.doesNotMatch(help, /24 hours later/);
});

test("a raise is in force at once, and the ledger keeps it as a raise: from, to and what it loosened", () => {
  agent();
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 4, chain: "base" }, 18)), ["max_usd_per_day"], "before: over the limit");
  const r = setPolicy({ perDay: "100" });
  assert.equal(r.raised, true);
  assert.deepEqual(r.raises, ["max_usd_per_day"]);
  assert.deepEqual(r.changes, ["per 24 hours: $20 → $100"]);
  assert.equal("queued" in r, false);
  assert.equal(r.policy.max_usd_per_day, 100);
  assert.equal(loadPolicy().max_usd_per_day, 100);
  assert.equal(Object.hasOwn(JSON.parse(read("policy.json")), "pending"), false);
  const row = lastPolicyRow();
  assert.equal(row.status, "raised");
  assert.deepEqual(row.raises, ["max_usd_per_day"]);
  assert.equal("queued" in row, false);
  assert.deepEqual([row.from.max_usd_per_day, row.to.max_usd_per_day], [20, 100]);
  // evaluate (and so every spend) uses the policy in force
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 4, chain: "base" }, 18)), []);
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 4, chain: "base" }, 97)), ["max_usd_per_day"], "and the new limit binds");
});

test("every kind of loosening is a raise, in force at once and logged; each is its own part", () => {
  /** Each raise is made from the same starting point: a new folder with `start`, then `tighten`. */
  const raise = (start, tighten, opts, part) => {
    agent(start);
    if (tighten) setPolicy(tighten);
    const before = loadPolicy();
    const r = setPolicy(opts);
    const what = `${JSON.stringify(opts)}: ${JSON.stringify(r.changes)}`;
    assert.equal(r.raised, true, what);
    assert.ok(r.changes.length > 0, what);
    const now = loadPolicy();
    assert.deepEqual(now, r.policy, what);
    const p = PARTS.find((x) => x.key === part);
    assert.ok(p.fields.some((f) => JSON.stringify(now[f]) !== JSON.stringify(before[f])), `${what}: ${part} is in force`);
    assert.ok(r.changes.includes(p.text(before, now)), `${what} names ${part}`);
    const row = lastPolicyRow();
    assert.deepEqual([row.status, row.raises], ["raised", r.raises], what);
  };
  const START = { chains: "base", perTx: "5", perDay: "20", allowRecipients: [DEAD], checkGate: "caution", onCheckUnavailable: "refuse", approval: "ask", swapSlippageBps: "100", maxTradesPerDay: "3" };
  const cases = [
    [{ perTx: "none" }, "per_tx"],
    [{ perDay: "none" }, "per_day"],
    [{ chains: "base,solana" }, "chains"],
    [{ allowRecipients: [DEAD, "0x1111111111111111111111111111111111111111"] }, "recipients"],
    [{ allowRecipients: null }, "recipients"],
    [{ checkGate: "no" }, "check_gate"],
    [{ checkGate: "off" }, "check_gate"],
    [{ onCheckUnavailable: "allow" }, "check_gate"],
    [{ approval: "auto" }, "approval"],
    [{ purchases: "auto", approval: "auto" }, "purchases"], // with approval at ask, purchases ask anyway: not a raise on its own
    [{ swaps: "on" }, "swaps"],
    [{ bridges: "on" }, "bridges"],
    [{ unitCaps: [`base:${DEAD}:none:5`] }, "unit_caps"],
  ];
  for (const [opts, part] of cases) raise(START, { swaps: "off", bridges: "off" }, opts, part);
  // slippage and trade caps (with swaps on)
  for (const [opts, part] of [[{ swapSlippageBps: "200" }, "slippage"], [{ swapSlippageBps: "none" }, "slippage"], [{ maxTradesPerDay: "none" }, "trades"]]) raise(START, null, opts, part);
  // modules: a first choice only takes some away; another one after it is a raise
  agent();
  assert.equal(setPolicy({ modules: "payments" }).raised, false);
  raise(START, { modules: "payments" }, { modules: "payments,trading" }, "modules");
  // perps (Hyperliquid, slice 4): turning them on and each perps part
  const PERPS = { perpMarkets: "BTC", perpMaxOrder: "100", perpMaxDay: "200", perpMaxLeverage: "2", perpMaxOrdersPerDay: "5" };
  raise(START, { perps: "off" }, { perps: "on" }, "perps"); // on unless turned off, so only undoing an "off" is a raise
  for (const [opts, part] of [[{ perpMarkets: "BTC,ETH" }, "perp_markets"], [{ perpMaxOrder: "none" }, "perp_order"], [{ perpMaxDay: "300" }, "perp_day"], [{ perpMaxLeverage: "3" }, "perp_leverage"], [{ perpMaxOrdersPerDay: "none" }, "perp_orders"]]) raise(START, PERPS, opts, part);
  // the network fee cap: setting one is no raise; raising or removing it is
  agent();
  assert.equal(setPolicy({ maxGasUsdPerTx: "5" }).raised, false);
  for (const maxGasUsdPerTx of ["6", "none"]) raise(START, { maxGasUsdPerTx: "5" }, { maxGasUsdPerTx }, "gas");
  assert.ok(["gas", "mcp_actions"].every((k) => PARTS.some((p) => p.key === k))); // test/mcp-actions.test.js has the latter
  assert.equal(new Set(PARTS.map((p) => p.key)).size, PARTS.length);
});

test("tightening is in force at once and is not logged as a raise; a mixed change applies whole and names only what it loosened", () => {
  agent();
  setPolicy({ perDay: "100" });
  const down = setPolicy({ perDay: "10" });
  assert.deepEqual([down.raised, down.raises, down.changes], [false, [], []]);
  assert.equal(loadPolicy().max_usd_per_day, 10);
  assert.equal(lastPolicyRow().status, "changed");
  // one command that tightens one part and loosens another
  const mixed = setPolicy({ perTx: "2", perDay: "50", chains: "base" });
  assert.deepEqual(mixed.raises, ["max_usd_per_day"]);
  const now = loadPolicy();
  assert.equal(now.max_usd_per_tx, 2);
  assert.deepEqual(now.chains, ["base"]);
  assert.equal(now.max_usd_per_day, 50);
  // a list: one chain taken away and another added in the same command
  const swap = setPolicy({ chains: "solana" });
  assert.deepEqual(swap.raises, ["chains widened"]);
  assert.deepEqual(loadPolicy().chains, ["solana"]);
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 1, chain: "base" }, 0)), ["chain_not_allowed"]);
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 1, chain: "solana" }, 0)), []);
});

test("turning a check gate on from off is never a raise, whatever it does when the check can't run", () => {
  agent();
  const r = setPolicy({ checkGate: "no", onCheckUnavailable: "allow" });
  assert.equal(r.raised, false);
  assert.equal(lastPolicyRow().status, "changed");
  assert.equal(loadPolicy().check_gate, "no");
});

test("the first policy takes effect at once, and choosing no limit is not a raise (there was none)", () => {
  freshHome();
  initWallet();
  const r = setPolicy({ chains: "base", perTx: "none", perDay: "none" });
  assert.equal(r.first, true);
  assert.deepEqual(r.raises, []);
  assert.equal(loadPolicy().max_usd_per_tx, null);
});

test("CLI: a raise is in force at once: said so, shown in policy show and status, nothing pending; policy cancel has nothing to cancel", () => {
  agent();
  const set = cli(["policy", "set", "--per-day", "100"]);
  assert.equal(set.status, 0, set.stderr);
  assert.match(set.stdout, /Changed, in effect now \(.*\)\. Logged in the ledger\. Tell the owner what changed\./);
  assert.match(set.stdout, /per 24 hours: {4}\$100/, "the limit in force is the new one");
  const j = JSON.parse(cli(["policy", "set", "--per-tx", "50", "--json"]).stdout);
  assert.deepEqual([j.raised, j.raises], [true, ["max_usd_per_tx"]]);
  for (const gone of ["announce", "queued"]) assert.equal(gone in j, false, gone);
  const st = cli(["status"]).stdout;
  assert.doesNotMatch(st, /PENDING|QUEUED/);
  assert.match(st, /\$100/);
  assert.equal("pending" in JSON.parse(cli(["status", "--json"]).stdout), false);
  assert.match(cli(["policy", "show"]).stdout, /per transaction: +\$50/);
  const before = read("policy.json");
  const c = cli(["policy", "cancel"]);
  assert.equal(c.status, 0);
  assert.match(c.stdout, /No change is waiting: every change to the limits takes effect at once/);
  assert.deepEqual(JSON.parse(cli(["policy", "cancel", "--json"]).stdout).cancelled, []);
  assert.equal(read("policy.json"), before, "and it changes nothing");
});

// ------------------------------------------------------------------ the seal

test("a new folder is sealed from its first line: wallet, policy digest, ledger head", () => {
  agent();
  const seal = JSON.parse(read("integrity.json"));
  assert.equal(seal.schema, "sato-agent.integrity/v1");
  assert.deepEqual(seal.wallet, { evm: addresses().base, solana: addresses().solana });
  assert.equal(seal.policy_sha256, I.sha256(read("policy.json")));
  const L = I.ledgerLines();
  assert.equal(seal.ledger.lines, L.raw.length);
  assert.equal(seal.ledger.head, I.sha256(L.raw.at(-1)));
  assert.equal(L.rows[0].prev, I.ZERO_HASH);
  for (let i = 1; i < L.raw.length; i++) assert.equal(L.rows[i].prev, I.sha256(L.raw[i - 1]));
  assert.deepEqual(frozenRules(), []);
  assert.ok(entries().every((r) => !Object.hasOwn(r, "prev")), "the chain field stays out of every other reader");
});

const tamperings = {
  "the ledger deleted": () => fs.rmSync(file("ledger.jsonl")),
  "the ledger emptied": () => write("ledger.jsonl", ""),
  "the ledger cut short (last line removed)": () => write("ledger.jsonl", read("ledger.jsonl").split("\n").slice(0, -2).join("\n") + "\n"),
  "the ledger cut short (half a line)": () => write("ledger.jsonl", read("ledger.jsonl").slice(0, -20)),
  "a middle line edited": () => write("ledger.jsonl", read("ledger.jsonl").replace('"usd":1', '"usd":0.01')),
  "two lines swapped": () => {
    const l = read("ledger.jsonl").split("\n");
    [l[1], l[2]] = [l[2], l[1]];
    write("ledger.jsonl", l.join("\n"));
  },
  "a line added by hand": () => fs.appendFileSync(file("ledger.jsonl"), JSON.stringify({ id: "x", ts: new Date().toISOString(), status: "failed" }) + "\n"),
  "a line added with a correct prev but no seal": () => {
    const L = I.ledgerLines();
    fs.appendFileSync(file("ledger.jsonl"), JSON.stringify({ id: "x", status: "failed", prev: I.sha256(L.raw.at(-1)) }) + "\n");
  },
  "a blank line inserted": () => write("ledger.jsonl", read("ledger.jsonl").replace("\n", "\n\n")),
  "the seal deleted": () => fs.rmSync(file("integrity.json")),
  "the seal unreadable": () => write("integrity.json", "{nope"),
  "the ledger and the seal deleted": () => ["ledger.jsonl", "integrity.json"].forEach((f) => fs.rmSync(file(f))),
  "the ledger, the seal and policy.json deleted": () => ["ledger.jsonl", "integrity.json", "policy.json"].forEach((f) => fs.rmSync(file(f))),
};

for (const [what, tamper] of Object.entries(tamperings)) {
  test(`${what}: every spend is refused (ledger_tampered), nothing is reserved`, async () => {
    agent();
    await spend(1);
    await spend(2);
    tamper();
    assert.ok(frozenRules().includes("ledger_tampered"), frozenRules().join(","));
    const before = I.ledgerLines().raw.length;
    await assert.rejects(spend(1), (e) => e instanceof Refused && e.refusals.some((r) => r.rule === "ledger_tampered"));
    assert.equal(I.ledgerLines().raw.length, before, "nothing reserved");
    const msg = I.inspect().problems.find((p) => p.rule === "ledger_tampered").message;
    assert.match(msg, /Grok Reset/, "a reset is named as a possible cause");
    assert.match(msg, /Only the owner can ask for `sato-agent repair`/);
    // A frozen ledger stays frozen: kit writes do not move the seal past it.
    record({ kind: "check", status: "skipped" });
    assert.ok(frozenRules().includes("ledger_tampered"));
  });
}

test("policy.json edited by hand, deleted, or added: policy_tampered; limits do not change while frozen", async () => {
  agent();
  write("policy.json", read("policy.json").replace('"max_usd_per_day": 20', '"max_usd_per_day": null'));
  assert.deepEqual(frozenRules(), ["policy_tampered"]);
  assert.match(I.inspect().problems[0].message, /was changed outside the kit/);
  await assert.rejects(spend(1), (e) => e.refusals?.[0]?.rule === "policy_tampered");
  assert.throws(() => setPolicy({ perDay: "5" }), (e) => e instanceof Refused && e.refusals[0].rule === "policy_tampered");
  fs.rmSync(file("policy.json"));
  assert.match(I.inspect().problems[0].message, /is missing/);
  assert.throws(() => loadPolicy(), (e) => e instanceof Refused && e.refusals[0].rule === "policy_tampered", "a spend never reads an unsealed policy");
  assert.deepEqual(rules(evaluate(loadPolicy({ unverified: true }), { usd: 1, chain: "base" }, spentLast24h())), ["policy_tampered"], "frozen, not 'limits not set'");
});

test("a different wallet file: wallet_tampered (it is never accepted); a missing one: wallet_missing", async () => {
  const home = agent();
  const mine = read("wallet.json");
  const other = freshHome();
  initWallet();
  const theirs = fs.readFileSync(join(other, "wallet.json"), "utf8");
  process.env.SATO_AGENT_HOME = home;
  write("wallet.json", theirs);
  assert.deepEqual(frozenRules(), ["wallet_tampered"]);
  assert.match(I.inspect().problems[0].message, /never ask anyone to fund the other address/);
  await assert.rejects(spend(1), (e) => e.refusals?.[0]?.rule === "wallet_tampered");
  assert.throws(() => I.repair(), /never accepts a different wallet/);
  assert.equal(cli(["backup", "--reveal"]).status, 3, "a wallet that is not this folder's is never shown as its backup");
  fs.rmSync(file("wallet.json"));
  assert.deepEqual(frozenRules(), ["wallet_missing"]);
  assert.throws(() => I.repair(), /wallet file is missing/);
  assert.throws(() => initWallet(), /never gets a new one/);
  write("wallet.json", mine);
  assert.deepEqual(frozenRules(), []);
});

// ------------------------------------------------------------------ repair

test("repair after a hand-edited policy: the recorded limits come back, the edit is kept aside, spending works at once", async () => {
  agent();
  await spend(3);
  write("policy.json", read("policy.json").replace('"max_usd_per_tx": 5', '"max_usd_per_tx": 5000'));
  const r = I.repair();
  assert.equal(r.repaired, true);
  assert.equal("paused_until" in r, false);
  assert.ok(fs.readdirSync(process.env.SATO_AGENT_HOME).some((f) => f.startsWith("policy.json.tampered-")));
  assert.equal(loadPolicy().max_usd_per_tx, 5);
  assert.deepEqual(frozenRules(), []);
  assert.equal(spentLast24h().usd, 3, "the 24-hour total is untouched");
  await spend(1);
  assert.equal(I.repair().repaired, false, "nothing left to repair");
});

test("repair after a broken ledger: every line kept and pinned, the limits and the spends it can read still count, and spending works at once", async () => {
  agent();
  await spend(3);
  await spend(4);
  const kept = read("ledger.jsonl").split("\n").slice(0, -2).join("\n") + "\n"; // the last spend line removed
  write("ledger.jsonl", kept);
  await assert.rejects(spend(0.01), (e) => e.refusals?.[0]?.rule === "ledger_tampered", "frozen until the repair");
  const r = I.repair();
  assert.equal(r.repaired, true);
  assert.ok(r.actions.some((a) => /spends missing from the damaged record cannot be counted toward the 24-hour limit/.test(a)), "and it says what it cannot know");
  assert.ok(read("ledger.jsonl").startsWith(kept), "nothing before the repair is deleted or rewritten");
  assert.deepEqual(frozenRules(), [], "sealed again");
  assert.deepEqual(I.integrityRefusals(), [], "no pause");
  assert.equal(loadPolicy().max_usd_per_day, 20, "the owner's limits are kept");
  assert.equal(spentLast24h().usd, 3, "never a reset of the total");
  await assert.rejects(spend(6), (e) => e.refusals?.[0]?.rule === "max_usd_per_tx");
  await spend(0.01);
  // the lines before the repair are pinned: editing them now freezes again
  write("ledger.jsonl", read("ledger.jsonl").replace('"kind":"wallet"', '"kind":"wallat"'));
  assert.ok(frozenRules().includes("ledger_tampered"));
});

test("repair with a broken ledger AND a changed policy: the limits a readable record still holds come back; with none, the found file is kept and said so", () => {
  // The ledger lost its last line only: the recorded change is still readable, and it wins over the edited file.
  agent();
  record({ kind: "check", status: "skipped" });
  write("ledger.jsonl", read("ledger.jsonl").split("\n").slice(0, -2).join("\n") + "\n");
  write("policy.json", read("policy.json").replace('"max_usd_per_day": 20', '"max_usd_per_day": 9999'));
  const r = I.repair();
  assert.ok(r.actions.some((a) => /put back the limits from the last recorded change .*show the owner `sato-agent policy show`/.test(a)), r.actions.join(" | "));
  assert.equal(loadPolicy().max_usd_per_day, 20);
  assert.deepEqual(frozenRules(), []);
  // The ledger emptied: no record to compare with. The limits are never dropped: the file it found is kept, and the owner is told to look.
  agent();
  write("ledger.jsonl", "");
  write("policy.json", read("policy.json").replace('"max_usd_per_day": 20', '"max_usd_per_day": 9999'));
  const bare = I.repair();
  assert.ok(bare.actions.some((a) => /kept the limits in the file it found, because no earlier record of them can be read: show the owner `sato-agent policy show`/.test(a)), bare.actions.join(" | "));
  assert.deepEqual([loadPolicy().max_usd_per_tx, loadPolicy().max_usd_per_day], [5, 9999]);
  assert.ok(fs.readdirSync(process.env.SATO_AGENT_HOME).some((f) => f.startsWith("policy.json.tampered-")));
  assert.deepEqual(frozenRules(), []);
  // The owner sets the limit again: in force at once.
  setPolicy({ perDay: "20" });
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 4, chain: "base" }, 18)), ["max_usd_per_day"]);
});

test("repair of a damaged ledger never comes back looser than the limits the seal vouches for, or than the file it found", () => {
  const limits = () => [loadPolicy().max_usd_per_tx, loadPolicy().max_usd_per_day];
  const plant = (over) => fs.appendFileSync(file("ledger.jsonl"), `${JSON.stringify({ kind: "policy", status: "changed", to: { ...loadPolicy(), ...over } })}\n`);
  // The seal is readable, a looser line was added to the ledger, and policy.json is gone.
  agent();
  plant({ max_usd_per_tx: null, max_usd_per_day: null });
  fs.rmSync(file("policy.json"));
  I.repair();
  assert.deepEqual(limits(), [5, 20], "the seal's own digest names the owner's limits");
  // A crash in the middle of a tightening: policy.json has it, its ledger line was cut off, the seal is the older one.
  agent({ chains: "base,solana", perTx: "100" });
  const [seal, ledger] = [read("integrity.json"), read("ledger.jsonl")];
  setPolicy({ perTx: "20" });
  write("integrity.json", seal);
  write("ledger.jsonl", ledger + '{"kind":"pol');
  const r = I.repair();
  assert.equal(loadPolicy().max_usd_per_tx, 20);
  assert.ok(r.actions.some((a) => /kept the tighter ones in the file it found \(per_tx\)/.test(a)), r.actions.join(" | "));
  // No seal, and an older copy of the ledger with looser limits.
  agent({ chains: "base,solana", perTx: "100" });
  const older = read("ledger.jsonl");
  setPolicy({ perTx: "20" });
  write("ledger.jsonl", older);
  fs.rmSync(file("integrity.json"));
  I.repair();
  assert.equal(loadPolicy().max_usd_per_tx, 20);
  assert.deepEqual(frozenRules(), []);
});

test("repair never takes a part of the file that allows something the vouched limits do not", () => {
  const [mine, theirs] = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"];
  // Damaged ledger; the file it finds was edited: another recipient and another chain, and a tighter dollar limit.
  const damaged = (over) => {
    const edited = { ...JSON.parse(read("policy.json")), ...over };
    write("policy.json", JSON.stringify(edited));
    fs.appendFileSync(file("ledger.jsonl"), '{"kind":"pol');
  };
  agent({ chains: "base", perTx: "50", allowRecipients: [mine] });
  const [recipients, chains] = [loadPolicy().allow_recipients, loadPolicy().chains];
  assert.equal(recipients.length, 1);
  damaged({ allow_recipients: [theirs], chains: ["solana"], max_usd_per_tx: 20 });
  I.repair();
  const after = loadPolicy();
  assert.deepEqual(after.allow_recipients, recipients, "the owner's list stays; the other address never gets in");
  assert.deepEqual(after.chains, chains);
  assert.equal(after.max_usd_per_tx, 20, "a limit that is only tighter is still kept");
});

test("a wallet, and no ledger or seal next to it, is frozen (never a fresh install); repair ends it, with no pause", async () => {
  freshHome();
  initWallet();
  ["ledger.jsonl", "integrity.json"].forEach((f) => fs.rmSync(file(f)));
  assert.deepEqual(frozenRules(), ["ledger_tampered"]);
  assert.match(I.inspect().problems[0].message, /the seal file \(integrity\.json\) is missing/, "its wallet file says it was sealed: never a pre-chain folder");
  assert.throws(() => setPolicy({ chains: "base", perTx: "none", perDay: "none" }), Refused, "no limits can be set on it either");
  await assert.rejects(spend(1), (e) => e.refusals?.[0]?.rule === "ledger_tampered");
  const r = I.repair();
  assert.equal(r.repaired, true);
  assert.deepEqual(frozenRules(), []);
  await spend(1);
});

test("a forged repair line appended without moving the seal does not unfreeze", () => {
  agent();
  write("ledger.jsonl", read("ledger.jsonl").replace('"kind":"wallet"', '"kind":"x"'));
  const L = I.ledgerLines();
  const forged = { id: "f", ts: new Date().toISOString(), kind: "integrity", status: "repaired", prefix_sha256: I.sha256(L.text), prev: I.sha256(L.raw.at(-1)) };
  fs.appendFileSync(file("ledger.jsonl"), JSON.stringify(forged) + "\n");
  assert.ok(frozenRules().includes("ledger_tampered"));
});

test("CLI: frozen → status says so; policy set is refused (exit 3); repair (exit 0) tells the owner what it found and did", () => {
  agent();
  fs.rmSync(file("ledger.jsonl"));
  const st = cli(["status"]).stdout;
  assert.match(st, /⛔ FROZEN \(ledger_tampered\)/);
  assert.match(st, /^wallet: +0x[0-9a-fA-F]{40} \(Base, BNB Chain, Arbitrum, Polygon, Ethereum, Optimism\) · Solana /m);
  assert.equal(cli(["policy", "set", "--per-day", "1"]).status, 3);
  assert.equal(cli(["register", "--name", "a", "--description", "b"]).status, 3, "register signs with the key: frozen too");
  const r = cli(["repair"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /What was wrong:\n {2}ledger_tampered/);
  assert.match(r.stdout, /Tell the owner what was wrong and what repair did/);
  assert.doesNotMatch(r.stdout, /paused/);
  const after = cli(["status"]).stdout;
  assert.doesNotMatch(after, /FROZEN|paused until/);
  assert.match(after, /\$20/, "the limits are still there");
  const over = cli(["send", "--chain", "base", "--to", DEAD, "--amount", "6", "--dry-run"]);
  assert.equal(over.status, 3, "and still bind");
  assert.match(over.stdout + over.stderr, /max_usd_per_tx/);
  assert.doesNotMatch(over.stdout + over.stderr, /ledger_tampered|spending_paused/);
  assert.match(cli(["repair"]).stdout, /Nothing to repair/);
});

// ------------------------------------------------------------------ upgrading a pre-chain folder

/** A folder as v0.5.4 left it: wallet.json, policy.json and a ledger with no chain, no seal. */
function legacyFolder({ edit } = {}) {
  const home = freshHome();
  initWallet();
  setPolicy({ chains: "base", perTx: "5", perDay: "20" });
  const keep = { wallet: read("wallet.json"), policy: read("policy.json") };
  const rows = entries();
  const legacy = rows.filter((r) => r.kind !== "wallet").map((r) => JSON.stringify(r)).join("\n") + "\n";
  for (const f of fs.readdirSync(home)) fs.rmSync(join(home, f), { recursive: true, force: true });
  write("wallet.json", JSON.stringify({ ...JSON.parse(keep.wallet), version: 1 }, null, 2) + "\n"); // as v0.5.4 wrote it
  write("policy.json", edit ? edit(keep.policy) : keep.policy);
  write("ledger.jsonl", legacy + JSON.stringify({ id: "s1", ts: new Date().toISOString(), kind: "send", status: "submitted", chain: "base", usd: 7, to: DEAD }) + "\n");
  return home;
}

test("upgrade: a pre-chain ledger is sealed as it is on the first read, its 24-hour total kept, its old lines pinned, its limits in force and spending not paused", async () => {
  legacyFolder();
  assert.deepEqual(frozenRules(), [], "an upgraded folder is not frozen");
  assert.equal(spentLast24h().usd, 7);
  assert.deepEqual(I.integrityRefusals(), [], "and not paused");
  assert.deepEqual([loadPolicy().max_usd_per_tx, loadPolicy().max_usd_per_day, loadPolicy().chains], [5, 20, ["base"]]);
  await assert.rejects(spend(6), (e) => e.refusals?.[0]?.rule === "max_usd_per_tx");
  record({ kind: "check", status: "skipped" });
  const L = I.ledgerLines();
  const start = L.rows.findIndex((r) => r.kind === "integrity" && r.status === "started");
  assert.ok(start > 0);
  assert.equal(L.rows[start].prev, I.sha256(L.raw.slice(0, start).map((l) => l + "\n").join("")));
  assert.equal(JSON.parse(read("integrity.json")).wallet.evm, addresses().base);
  assert.equal(spentLast24h().usd, 7);
  write("ledger.jsonl", read("ledger.jsonl").replace('"usd":7', '"usd":0'));
  assert.ok(frozenRules().includes("ledger_tampered"), "an old line edited after the upgrade");
});

test("upgrade: a policy.json hand-edited before the upgrade to allow more than recorded is frozen; a stricter edit is accepted", () => {
  legacyFolder({ edit: (t) => t.replace('"max_usd_per_day": 20', '"max_usd_per_day": null') });
  assert.deepEqual(frozenRules(), ["policy_tampered"]);
  I.repair();
  assert.equal(loadPolicy().max_usd_per_day, 20, "the recorded limit comes back, in force at once");
  assert.deepEqual(I.integrityRefusals(), []);
  legacyFolder({ edit: (t) => t.replace('"max_usd_per_day": 20', '"max_usd_per_day": 2') });
  assert.deepEqual(frozenRules(), []);
  assert.equal(loadPolicy().max_usd_per_day, 2);
});

test("upgrade: a legacy ledger with the chain stripped by hand (an integrity line left in) is not taken for a pre-chain one", () => {
  agent();
  write("ledger.jsonl", read("ledger.jsonl").replace(/,"prev":"[0-9a-f]{64}"/g, ""));
  fs.rmSync(file("integrity.json"));
  record({ kind: "integrity", status: "started" }); // as if an upgrade had run once
  write("ledger.jsonl", read("ledger.jsonl").replace(/,"prev":"[0-9a-f]{64}"/g, ""));
  assert.ok(frozenRules().includes("ledger_tampered"));
});

// ------------------------------------------------------------------ backup and restore

test("CLI backup: without --reveal no key is printed and nothing is logged; with it, the keys match the wallet and the showing is logged", () => {
  agent();
  const w = JSON.parse(read("wallet.json"));
  const plain = cli(["backup"]);
  assert.equal(plain.status, 0);
  assert.doesNotMatch(plain.stdout, new RegExp(w.evm.private_key.slice(2)));
  assert.match(plain.stdout, /backup --reveal/);
  assert.equal(entries().filter((e) => e.status === "backup_shown").length, 0);
  const shown = cli(["backup", "--reveal"]);
  assert.equal(shown.status, 0);
  assert.match(shown.stdout, new RegExp(`EVM private key: ${w.evm.private_key}`));
  assert.match(shown.stdout, /The wallet needs them to sign; the risk is sending them to someone else/);
  assert.match(shown.stdout, /Keep them in a password manager or offline/);
  const k = backupKeys();
  assert.match(shown.stdout, new RegExp(`Solana private key \\(base58\\): ${k.solana_private_key}`));
  const rows = entries().filter((e) => e.status === "backup_shown");
  assert.equal(rows.length, 1);
  assert.doesNotMatch(read("ledger.jsonl"), new RegExp(w.evm.private_key.slice(2)), "the ledger never holds a key");
  assert.doesNotMatch(read("ledger.jsonl"), new RegExp(k.solana_private_key));
  assert.match(cli(["status"]).stdout, /backup: +shown 1 time, last /);
});

/** Every form this folder's two private keys can take in output (a throwaway wallet made in this test's temp home). */
function keyForms() {
  const w = JSON.parse(read("wallet.json"));
  const k = backupKeys();
  const sol = Buffer.from(w.solana.secret_key_b64, "base64");
  const seed = sol.subarray(0, 32);
  return [
    w.evm.private_key.slice(2).toLowerCase(),
    BigInt(w.evm.private_key).toString(),
    k.solana_private_key,
    w.solana.secret_key_b64,
    sol.toString("hex"),
    seed.toString("hex"),
    getBase58Decoder().decode(seed),
    seed.toString("base64").replace(/=+$/, ""),
    [...sol].join(","), // the 64-number array parseBackup accepts
    [...seed].join(","),
  ];
}
/** Is any form in `text`? Letter case is ignored, and so is white space (a byte array can be printed one number per line). */
const holdsKey = (text, forms) => {
  const t = text.toLowerCase();
  const packed = t.replace(/\s+/g, "");
  return forms.some((f) => t.includes(f.toLowerCase()) || packed.includes(f.toLowerCase()));
};

test("CLI backup --json never carries a key: --reveal --json is refused (exit 3) with the command to run in a terminal, and nothing is logged", async () => {
  agent();
  await requestApproval({ cmd: "test" }); // so there is an approvals.json to look in
  const forms = keyForms();
  assert.equal(new Set(forms).size, 10);
  assert.ok(forms.every((f) => f.length >= 40 && holdsKey(`x ${f} x`, [f])));
  assert.ok(holdsKey(JSON.stringify(forms[8].split(",").map(Number), null, 2), [forms[8]]), "a pretty-printed byte array is caught");
  const r = cli(["backup", "--reveal", "--json"]);
  assert.equal(holdsKey(r.stdout + r.stderr, forms), false, "no form of either private key in machine-readable output");
  assert.equal(r.status, 3, "a handled refusal, not a crash");
  const body = JSON.parse(r.stdout);
  assert.equal(body.refused.length, 1);
  const [refusal] = body.refused;
  assert.equal(refusal.rule, "backup_keys_not_in_json");
  assert.match(refusal.message, /never in --json output/);
  assert.match(refusal.message, /the owner runs `command` in their own terminal/);
  assert.match(refusal.command, / backup --reveal$/);
  assert.doesNotMatch(refusal.command, /--json/);
  assert.equal(entries().filter((e) => e.status === "backup_shown").length, 0, "nothing was shown, so no showing is recorded");
  for (const f of ["ledger.jsonl", "approvals.json"]) assert.equal(holdsKey(read(f), forms), false, `${f} holds no form of a key`);
  // Without --reveal: the addresses, still no key, and nothing about where the folder is.
  const plain = cli(["backup", "--json"]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(holdsKey(plain.stdout + plain.stderr, forms), false);
  const { sato_agent: mode, ...own } = JSON.parse(plain.stdout);
  assert.equal(mode.next.by, "owner", "the backup is the owner's step");
  assert.deepEqual(own, { reveal: false, keys_in_json: false, evm_address: addresses().base, solana_address: addresses().solana });
  assert.equal((plain.stdout + plain.stderr).includes(process.env.SATO_AGENT_HOME), false, "a successful answer does not print the home path");
  // The text path for the owner is unchanged: --reveal without --json still prints both keys.
  const shown = cli(["backup", "--reveal"]);
  assert.equal(shown.status, 0);
  assert.ok(shown.stdout.includes(forms[0]) && shown.stdout.includes(forms[2]));
});

test("the refusal's command runs as given: the binary that is running, this folder's home, spaces and single quotes included", () => {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "sato-agent-cmd-")));
  const elsewhere = join(base, "elsewhere");
  fs.mkdirSync(elsewhere);
  // As npm installs it: a link named sato-agent in a .bin folder that is not on PATH.
  const bin = join(base, "the owner's cli", ".bin", "sato-agent");
  fs.mkdirSync(dirname(bin), { recursive: true });
  fs.symlinkSync(BIN, bin);
  // HOME is a temp folder everywhere here, so no case can reach a real agent folder. NODE_OPTIONS names a file by relative path.
  const env = (extra = {}) => {
    const e = { ...process.env, HOME: join(base, "user"), SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x", SATO_AGENT_BASE_RPC: "http://127.0.0.1:9", SATO_AGENT_SOLANA_RPC: "http://127.0.0.1:9" };
    delete e.SATO_AGENT_HOME;
    delete e.NODE_OPTIONS;
    return { ...e, ...extra };
  };
  const cases = [
    { name: "plain", set: join(base, "plain") },
    { name: "a space and a single quote", set: join(base, "the bot's own", "agent 'one'") },
    { name: "relative", set: "rel home", folder: join(base, "rel home") },
    { name: "not set", set: undefined, folder: join(base, "user", ".sato-agent") },
  ];
  for (const { name, set, folder = set } of cases) {
    const vars = env(set === undefined ? {} : { SATO_AGENT_HOME: set });
    const run = (args) => spawnSync(process.execPath, [bin, ...args], { cwd: base, env: vars, encoding: "utf8" });
    assert.equal(run(["init"]).status, 0, name);
    const refused = run(["backup", "--reveal", "--json"]);
    assert.equal(refused.status, 3, name);
    const { command } = JSON.parse(refused.stdout).refused[0];
    assert.equal(command.startsWith("SATO_AGENT_HOME="), set !== undefined, name);
    // The owner types it at a terminal: the preload stands in for one.
    const got = spawnSync("/bin/sh", ["-c", command], { cwd: elsewhere, env: env({ NODE_OPTIONS: `--import=${pathToFileURL(PRELOAD)}`, SATO_TEST_TTY: "1" }), encoding: "utf8" });
    assert.equal(got.status, 0, `${name}: the command runs`);
    process.env.SATO_AGENT_HOME = folder;
    const forms = keyForms();
    assert.ok(/^WALLET BACKUP/.test(got.stdout) && got.stdout.includes(forms[0]) && got.stdout.includes(forms[2]), `${name}: it is this folder's text backup`);
    assert.equal(entries().filter((e) => e.status === "backup_shown").length, 1, `${name}: only the text run is recorded`);
  }
});

test("an EVM key in wallet.json that viem cannot use is never echoed in an error message", () => {
  agent();
  // A value at or above the curve order: viem's own error prints it in decimal. Synthetic, written into this test's temp home.
  const bad = `0x${"f".repeat(64)}`;
  const w = JSON.parse(read("wallet.json"));
  w.evm.private_key = bad;
  write("wallet.json", JSON.stringify(w, null, 2) + "\n");
  assert.throws(() => evmAccount(), (e) => !e.message.includes(BigInt(bad).toString()) && !e.message.toLowerCase().includes(bad.slice(2)) && /cannot be read/.test(e.message));
});

test("restore into a new folder: the same addresses come back, spending is not paused, and it is logged", async () => {
  const home = agent();
  const text = cli(["backup", "--reveal"], { home }).stdout;
  const before = addresses();
  fs.rmSync(home, { recursive: true }); // a Grok Reset wiped the folder
  const r = cli(["restore"], { home, input: text });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Restored this agent's wallet/);
  assert.doesNotMatch(r.stdout, /paused/);
  assert.doesNotMatch(r.stdout + r.stderr, /private key|0x[0-9a-f]{64}/i, "restore never prints a key");
  process.env.SATO_AGENT_HOME = home;
  assert.deepEqual(addresses(), before);
  assert.equal(entries().find((e) => e.kind === "wallet").status, "restored");
  assert.deepEqual(I.integrityRefusals(), []);
  await spend(1);
  setPolicy({ chains: "base", perTx: "5", perDay: "none" });
  await assert.rejects(spend(6), (e) => e.refusals?.[0]?.rule === "max_usd_per_tx", "limits set after a restore bind at once");
  assert.match(cli(["status"]).stdout, /restored from a backup/);
});

test("restore puts back this folder's own wallet file with no pause; a different wallet is never taken", () => {
  const home = agent();
  const text = cli(["backup", "--reveal"]).stdout;
  const other = freshHome();
  initWallet();
  const otherText = cli(["backup", "--reveal"], { home: other }).stdout;
  process.env.SATO_AGENT_HOME = home;
  assert.match(cli(["restore"], { input: text }).stdout, /already here/);
  assert.match(cli(["restore"], { input: otherText }).stderr, /already holds a different wallet/);
  fs.rmSync(file("wallet.json"));
  assert.match(cli(["restore"], { input: otherText }).stderr, /belonged to another wallet/);
  const back = cli(["init", "--import"], { input: text });
  assert.equal(back.status, 0, back.stderr);
  assert.doesNotMatch(back.stdout, /paused/);
  assert.deepEqual(frozenRules(), []);
  assert.equal(loadPolicy().max_usd_per_day, 20, "the limits are the ones the owner set");
});

test("restore refuses a wallet another bot folder on this computer already uses", () => {
  const home = agent();
  const text = cli(["backup", "--reveal"]).stdout;
  const twin = join(home, "..", "twin");
  const r = cli(["restore"], { home: twin, input: text });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already in use on this computer/);
  assert.equal(fs.existsSync(join(twin, "wallet.json")), false);
});

test("parseBackup: the four lines, the bare keys, a 64-number array or a wallet.json; a typo or a mismatched address is refused, never echoed", () => {
  agent();
  const w = JSON.parse(read("wallet.json"));
  const k = backupKeys();
  const a = { evm: w.evm.address, solana: w.solana.address };
  const lines = cli(["backup", "--reveal"]).stdout;
  assert.deepEqual([parseBackup(lines).evm, parseBackup(lines).solana], [a.evm, a.solana]);
  assert.equal(parseBackup(`${k.solana_private_key}\n${k.evm_private_key}`).solana, a.solana);
  const arr = JSON.stringify([...Buffer.from(w.solana.secret_key_b64, "base64")]);
  assert.equal(parseBackup(`${k.evm_private_key} ${arr}`).solana, a.solana);
  assert.equal(parseBackup(read("wallet.json")).evm, a.evm);
  // One wrong last character, always another than the real one: the key is random, and about 1 in 58 ends in any given character.
  const typo = k.solana_private_key.slice(0, -1) + (k.solana_private_key.endsWith("2") ? "3" : "2");
  const bad = [
    ["", /standard input/],
    [k.solana_private_key, /No EVM private key/],
    [k.evm_private_key, /No Solana private key/],
    [`${k.evm_private_key}\n${typo}`, /does not hold together|No Solana private key/],
    [lines.replace(a.evm, "0x" + "1".repeat(40)), /The EVM address in the backup is not the address of its key/],
    [lines.replace(`Solana address: ${a.solana}`, "Solana address: 11111111111111111111111111111111"), /The Solana address in the backup is not the address of its key/],
    [lines.replace(`Solana address: ${a.solana}`, `Solana address: ${k.solana_private_key}`), /The Solana address in the backup is not the address of its key/],
  ];
  for (const [text, re] of bad) {
    assert.throws(() => parseBackup(text), (e) => re.test(e.message) && !e.message.includes(k.evm_private_key.slice(2)) && !e.message.includes(k.solana_private_key));
  }
});

test("restore never reads a key from the command line", () => {
  agent();
  const k = backupKeys();
  const r = cli(["restore", k.evm_private_key]);
  assert.equal(r.status, 2, "an extra word is refused");
  assert.ok(!`${r.stdout}${r.stderr}`.includes(k.evm_private_key.slice(2, 12)), "and not repeated");
  assert.equal(cli(["restore"]).status, 1, "standard input is empty");
});

// ------------------------------------------------------------------ approvals

test("an approval code works only from 10 s after it was asked; a reflex use is refused, the code is kept, and the use records how long it took", async () => {
  agent();
  approvalTiming.minWaitMs = APPROVAL_MIN_WAIT_MS;
  try {
    assert.equal(APPROVAL_MIN_WAIT_MS, 10_000);
    const intent = { cmd: "send", to: DEAD, amount: "1" };
    const { code } = await requestApproval(intent);
    await assert.rejects(consumeApproval(code, intent), /was asked for 0 s ago\. Nothing was spent\. Show the owner the intent and wait for their yes in this chat; a code works from 10 s after it was asked\. Never approve your own request\./);
    // ten seconds later (the request's time moved back, as the clock would)
    const f = join(process.env.SATO_AGENT_HOME, "approvals.json");
    const all = JSON.parse(fs.readFileSync(f, "utf8"));
    all[code].created_at -= 12_000;
    fs.writeFileSync(f, JSON.stringify(all));
    await consumeApproval(code, intent);
    const used = entries().filter((e) => e.kind === "approval" && e.status === "used").at(-1);
    assert.equal(used.after_s, 12);
  } finally {
    approvalTiming.minWaitMs = 0;
  }
});

test("CLI: the exit-5 message says only the owner's yes counts and when the code works; status lists approvals with their timing", () => {
  agent({ chains: "base", perTx: "5", perDay: "20", approval: "ask" });
  const ask = cli(["register", "--name", "a", "--description", "b"]);
  assert.equal(ask.status, 5);
  assert.match(ask.stderr, /Only the owner's yes in this chat counts: never approve your own request\. The code works from 10 s after it was asked\./);
  const code = /--approve ([0-9a-f]{8})/.exec(ask.stderr)[1];
  const reflex = cli(["register", "--name", "a", "--description", "b", "--approve", code], { env: { SATO_TEST_APPROVAL_WAIT: "1" } });
  assert.equal(reflex.status, 1);
  assert.match(reflex.stderr, /was asked for \d+ s ago/);
  cli(["register", "--name", "a", "--description", "b", "--approve", code]); // fails later at the closed RPC; the approval is used
  assert.match(cli(["status"]).stdout, /approvals used \(latest 5\):\n {2}\S+ code [0-9a-f]{8}, \d+ s after it was asked/);
});

// ------------------------------------------------------------------ the chain under concurrency

test("four processes writing at once keep one valid chain", async () => {
  agent();
  const worker = `import { record } from ${JSON.stringify(new URL("../src/ledger.js", import.meta.url).href)}; for (let i = 0; i < 25; i++) record({ kind: "check", status: "skipped", n: i });`;
  await Promise.all(
    [0, 1, 2, 3].map(
      () =>
        new Promise((resolve, reject) => {
          const p = spawn(process.execPath, ["--input-type=module", "-e", worker], { env: process.env, stdio: "inherit" });
          p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(`exit ${c}`))));
        }),
    ),
  );
  assert.deepEqual(frozenRules(), []);
  assert.equal(entries().filter((e) => e.kind === "check").length, 100);
});

// ------------------------------------------------------------------ review round 1: the attacks it reproduced

test("R1 C1: deleting the seal and leaving a one-line ledger is not an upgrade: frozen (the wallet file says it was sealed)", async () => {
  agent();
  await spend(5);
  fs.rmSync(file("integrity.json"));
  write("ledger.jsonl", "{}\n");
  assert.ok(frozenRules().includes("ledger_tampered"));
  await assert.rejects(spend(1), (e) => e.refusals?.some((r) => r.rule === "ledger_tampered"));
  write("policy.json", read("policy.json").replace('"max_usd_per_tx": 5', '"max_usd_per_tx": null'));
  await assert.rejects(spend(500), (e) => e instanceof Refused);
});

test("R1 C1: an upgraded folder's wallet is stamped, so the same trick fails after an upgrade too; a legacy policy with a queued raise is refused", async () => {
  legacyFolder();
  I.inspect(); // the upgrade seals it at the first read
  assert.equal(JSON.parse(read("wallet.json")).version, I.SEALED_WALLET_VERSION);
  fs.rmSync(file("integrity.json"));
  write("ledger.jsonl", "{}\n");
  assert.ok(frozenRules().includes("ledger_tampered"));
  legacyFolder({ edit: (t) => t.replace('"max_usd_per_day": 20', `"max_usd_per_day": 20,\n  "pending": { "per_day": { "values": { "max_usd_per_day": null }, "effective_at": "2020-01-01T00:00:00.000Z" } }`) });
  assert.deepEqual(frozenRules(), ["policy_tampered"]);
});

test("R1 H1: reserve decides on the policy as it is on disk, not only on the caller's copy", async () => {
  agent();
  const loose = { ...loadPolicy(), max_usd_per_tx: null, max_usd_per_day: null };
  await assert.rejects(reserve(loose, { kind: "send", chain: "base", usd: 500, to: DEAD }), (e) => e.refusals?.some((r) => r.rule === "max_usd_per_tx"));
  assert.equal(spentLast24h().usd, 0, "nothing reserved");
});

test("R1 H2: with the seal deleted or unreadable, the ledger still names the folder's wallet: init, restore and repair refuse another", () => {
  const home = agent();
  const mine = addresses();
  const other = freshHome();
  initWallet();
  const otherText = cli(["backup", "--reveal"], { home: other }).stdout;
  for (const seal of ["delete", "corrupt"]) {
    process.env.SATO_AGENT_HOME = home;
    const keep = read("wallet.json");
    if (seal === "delete") fs.rmSync(file("integrity.json"));
    else write("integrity.json", "x");
    fs.rmSync(file("wallet.json"));
    assert.throws(() => initWallet(), new RegExp(`it was ${mine.base}`));
    const r = cli(["restore"], { input: otherText });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /belonged to another wallet/);
    write("wallet.json", JSON.parse(JSON.stringify(fs.readFileSync(join(other, "wallet.json"), "utf8"))));
    assert.ok(frozenRules().includes("wallet_tampered"));
    assert.throws(() => I.repair(), /never accepts a different wallet/);
    write("wallet.json", keep);
    I.repair();
    assert.deepEqual(frozenRules(), []);
  }
});

test("R1 M1: with no seal to vouch for it, a loosened policy.json is not kept by repair: the last recorded limits come back", () => {
  agent();
  fs.rmSync(file("integrity.json"));
  write("policy.json", read("policy.json").replace('"max_usd_per_day": 20', '"max_usd_per_day": null'));
  const r = I.repair();
  assert.ok(r.actions.some((a) => /put back the limits from the last recorded change/.test(a)), r.actions.join(" | "));
  assert.equal(loadPolicy().max_usd_per_day, 20);
});

test("R1 M1: a policy line planted before a repair never comes back as 'the last recorded change'", () => {
  agent();
  const own = loadPolicy();
  assert.ok(own.max_usd_per_tx > 0 && own.max_usd_per_day > 0);
  fs.appendFileSync(file("ledger.jsonl"), JSON.stringify({ kind: "policy", status: "changed", to: { ...own, max_usd_per_tx: null, max_usd_per_day: null } }) + "\n");
  I.repair();
  fs.rmSync(file("policy.json"));
  I.repair();
  // What comes back is what the owner set, which the first repair wrote down; never the planted line.
  for (const p of [loadPolicy(), I.lastRecordedPolicy()]) assert.deepEqual([p.max_usd_per_tx, p.max_usd_per_day], [own.max_usd_per_tx, own.max_usd_per_day]);
});

// ------------------------------------------------------------------ v0.6.0 docs

test("v0.6.0: the docs say what the limits protect against (and what not), the backup step comes right after funding, and no claim overstates", () => {
  const ROOT = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
  const bot = fs.readFileSync(ROOT("BOT.md"), "utf8");
  const readme = fs.readFileSync(ROOT("README.md"), "utf8");
  const skill = fs.readFileSync(ROOT("skills/sato-agent/SKILL.md"), "utf8");
  assert.equal(JSON.parse(fs.readFileSync(ROOT("package.json"), "utf8")).version, "0.8.1");
  for (const [name, text] of [["BOT.md", bot], ["README.md", readme]]) {
    assert.match(text, /What the limits protect against/, name);
    assert.match(text, /[Ff]und (it|the wallet) like a spending account/, name);
    assert.match(text, /no secret/, `${name}: the chain's honest scope`);
    assert.doesNotMatch(text, /can(no|')t be (overridden|bypassed)/i, name);
  }
  const fund = bot.indexOf("**Ask the owner to fund the wallet");
  const backup = bot.indexOf("**Back up the wallet, once**");
  const referral = bot.indexOf("**Referral, once**");
  assert.ok(fund > 0 && backup > fund && referral > backup, "backup comes right after funding, before the referral step");
  assert.match(bot, /After upgrading to 0\.6\.0/);
  assert.match(readme, /Upgrading to v0\.6\.0/);
  assert.match(bot, /backup --reveal/);
  // a backup holds the keys: every guide has the owner restore from a file or their own terminal, and never asks for it in chat
  for (const [name, text] of [["BOT.md", bot], ["SKILL.md", skill]]) {
    assert.match(text, /restore --from <file>/, name);
    assert.match(text, /Never ask for a backup or a key in chat/, name);
  }
  assert.match(readme, /Do not paste a backup into a chat with an agent/);
  for (const [name, text] of [["BOT.md", bot], ["SKILL.md", skill], ["README.md", readme]]) {
    assert.doesNotMatch(text, /<<'BACKUP'|only (with|from) a backup the owner (pasted|gives) in this chat/, name);
  }
  // the messages the kit prints say the same: a file, or the owner's own terminal
  const owner = fs.readFileSync(ROOT("src/cli/owner.js"), "utf8");
  assert.match(owner, /run `restore` in your own terminal and paste these four lines there.*Never paste them in a chat/);
  const seal = fs.readFileSync(ROOT("src/integrity.js"), "utf8");
  assert.equal((seal.match(/sato-agent restore/g) ?? []).length, (seal.match(/sato-agent restore --from <file>/g) ?? []).length);
  // the raise queue is gone: every change is in force at once, and the bot never offers to cancel or wait for one
  assert.match(bot, /takes effect at once/);
  assert.doesNotMatch(bot, /policy cancel|24 hours later/);
  // the words the owner's copy rules ban, in what this release added
  // (each section up to the next heading: the Rules quote those words in "never call ... safe")
  const section = (text, head) => {
    const from = text.indexOf(head);
    const next = text.indexOf("\n## ", from + head.length);
    return text.slice(from, next < 0 ? undefined : next);
  };
  const added = [section(bot, "## What the limits protect against"), section(readme, "What the limits protect against")].join("\n");
  assert.doesNotMatch(added, /\b(safe|secure|trusted|verified|guaranteed)\b/i);
});

// ------------------------------------------------------------------ review round 2

test("R2 H-A: a sealed folder dressed up as pre-chain (seal deleted, ledger rewritten, wallet version set back to 1) is sealed again as it is, and the limits left in the file bind", async () => {
  agent();
  await spend(5);
  fs.rmSync(file("integrity.json"));
  write("ledger.jsonl", "{}\n");
  write("wallet.json", read("wallet.json").replace(`"version": ${I.SEALED_WALLET_VERSION}`, '"version": 1'));
  write("policy.json", read("policy.json").replace('"max_usd_per_tx": 5', '"max_usd_per_tx": null'));
  // Someone who can rewrite every file here can also write the limits. What the kit keeps to: the limits it finds are never dropped,
  // and the folder is sealed again, so the next edit freezes it.
  assert.deepEqual(I.inspect().problems, []);
  assert.deepEqual([loadPolicy().max_usd_per_tx, loadPolicy().max_usd_per_day], [null, 20]);
  await assert.rejects(spend(500), (e) => e instanceof Refused && e.refusals[0].rule === "max_usd_per_day");
  assert.equal(JSON.parse(read("wallet.json")).version, I.SEALED_WALLET_VERSION);
  write("policy.json", read("policy.json").replace('"max_usd_per_day": 20', '"max_usd_per_day": null'));
  assert.deepEqual(frozenRules(), ["policy_tampered"]);
});

test("R2 H-B: a policy.json swapped to approval auto is never acted on: the send is refused, nothing is reserved", () => {
  agent({ chains: "base", perTx: "5", perDay: "20", approval: "ask" });
  write("policy.json", read("policy.json").replace('"approval": "ask"', '"approval": "auto"'));
  const r = cli(["send", "--chain", "base", "--to", DEAD, "--amount", "1", "--skip-check"]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /policy_tampered/);
  assert.equal(entries().filter((e) => e.status === "submitted").length, 0);
});

test("R2 H-C: with no seal, a ledger naming a second wallet is frozen, and repair keeps neither", () => {
  agent();
  const other = { evm: "0x1111111111111111111111111111111111111111", solana: "11111111111111111111111111111112" };
  fs.appendFileSync(file("ledger.jsonl"), JSON.stringify({ kind: "wallet", status: "created", ...other }) + "\n");
  fs.rmSync(file("integrity.json"));
  assert.ok(frozenRules().includes("wallet_tampered"));
  assert.match(I.inspect().problems.find((p) => p.rule === "wallet_tampered").message, /names more than one wallet/);
});

test("R2 M-A: after a repair, setting limits binds at once", async () => {
  agent();
  fs.appendFileSync(file("ledger.jsonl"), "{}\n");
  I.repair();
  setPolicy({ chains: "base", perTx: "5", perDay: "none" });
  assert.deepEqual([loadPolicy().chains, loadPolicy().max_usd_per_tx], [["base"], 5]);
  await assert.rejects(spend(6), (e) => e.refusals?.[0]?.rule === "max_usd_per_tx");
});

test("R2 M-B: an unreadable line pinned under a repair no longer stops spending", async () => {
  agent();
  fs.appendFileSync(file("ledger.jsonl"), "junk\n");
  assert.ok(spentLast24h().unreadable.length);
  await assert.rejects(spend(1), (e) => e instanceof Refused);
  I.repair();
  assert.deepEqual(spentLast24h().unreadable, []);
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 1, chain: "base" }, spentLast24h())), []);
  await spend(1);
});

test("R2 L-A: a folder wiped and restored from a copy: not paused, and the first limits are in force at once", () => {
  const home = agent();
  const copy = read("wallet.json");
  fs.rmSync(home, { recursive: true });
  const r = cli(["restore"], { home, input: copy });
  assert.equal(r.status, 0, r.stderr);
  process.env.SATO_AGENT_HOME = home;
  assert.deepEqual(I.integrityRefusals(), []);
  setPolicy({ chains: "base", perTx: "none", perDay: "none" });
  assert.deepEqual(loadPolicy().chains, ["base"]);
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 1, chain: "solana" }, 0)), ["chain_not_allowed"]);
});

// ------------------------------------------------------------------ review round 3

test("R3 M-1: the upgrade keeps an older folder's policy exactly as it is, in force at once and shown", () => {
  legacyFolder();
  const old = JSON.parse(read("policy.json"));
  I.inspect(); // sealed at the first read
  assert.deepEqual(JSON.parse(read("policy.json")), old, "the file is not rewritten");
  const now = loadPolicy();
  assert.equal(now.max_usd_per_day, old.max_usd_per_day);
  assert.deepEqual(now.chains, old.chains);
  const st = cli(["status"]).stdout;
  assert.match(st, /per 24 hours: +\$20/);
  assert.doesNotMatch(st, /PENDING|paused/);
});

test("R3 M-1: after an upgrade, a deleted policy.json freezes spending and repair puts the limits back", async () => {
  legacyFolder();
  I.inspect();
  fs.rmSync(file("policy.json"));
  await assert.rejects(spend(500), (e) => e.refusals?.[0]?.rule === "policy_tampered");
  I.repair();
  assert.equal(loadPolicy()?.max_usd_per_day, 20, "the ledger still holds them");
});

test("after a repair of a broken ledger, a deleted policy.json is still put back by the next repair", () => {
  agent();
  const day = loadPolicy().max_usd_per_day;
  assert.ok(day > 0);
  fs.appendFileSync(file("ledger.jsonl"), '{"kind":"planted"}\n');
  I.repair();
  assert.equal(loadPolicy().max_usd_per_day, day);
  fs.rmSync(file("policy.json"));
  I.repair();
  assert.equal(loadPolicy()?.max_usd_per_day, day, "the repair wrote down the limits it left in force");
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: day + 1, chain: "base" }, 0)).includes("max_usd_per_day"), true);
});

test("limits recorded only before a line that no longer counts come back when the seal's digest names them, and only then", () => {
  for (const vouched of [true, false]) {
    agent();
    const day = loadPolicy().max_usd_per_day;
    fs.appendFileSync(file("ledger.jsonl"), '{"kind":"planted"}\n');
    I.repair();
    // As an older version left it: the repair line says nothing about the limits.
    const lines = read("ledger.jsonl").trimEnd().split("\n");
    const { policy, ...old } = JSON.parse(lines.at(-1));
    assert.equal(policy.max_usd_per_day, day);
    lines[lines.length - 1] = JSON.stringify(old);
    write("ledger.jsonl", lines.join("\n") + "\n");
    const seal = JSON.parse(read("integrity.json"));
    seal.ledger.head = I.sha256(lines.at(-1));
    if (!vouched) seal.policy_sha256 = "0".repeat(64);
    write("integrity.json", JSON.stringify(seal));
    fs.rmSync(file("policy.json"));
    const r = I.repair();
    if (vouched) assert.equal(loadPolicy()?.max_usd_per_day, day);
    else {
      assert.equal(loadPolicy(), null);
      assert.match(r.actions.join("\n"), /none are set now and spending has no limit/);
      setPolicy({ perTx: "5" }); // set again: in force at once
      assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 6, chain: "base" }, 0)), ["max_usd_per_tx"]);
    }
  }
});

test("limits that went missing are never shown as 'none set'", () => {
  agent();
  fs.rmSync(file("policy.json"));
  const overview = cli(["overview"]).stdout;
  assert.match(overview, /FROZEN/);
  assert.match(overview, /Limits: could not be read/);
  assert.doesNotMatch(overview, /none set by the owner|per payment none/);
  assert.doesNotMatch(cli(["status"]).stdout, /per payment none/);
});

test("R3 M-1: a hand-written older ledger with a loose policy line: what is in force is shown to the owner as it is", () => {
  agent();
  const loose = { ...loadPolicy(), max_usd_per_tx: null, max_usd_per_day: null, approval: "auto" };
  fs.rmSync(file("integrity.json"));
  write("ledger.jsonl", JSON.stringify({ kind: "policy", status: "changed", to: loose }) + "\n");
  write("policy.json", I.policyFileText(loose));
  write("wallet.json", read("wallet.json").replace(`"version": ${I.SEALED_WALLET_VERSION}`, '"version": 1'));
  I.inspect();
  assert.equal(loadPolicy().max_usd_per_day, null);
  assert.match(cli(["policy", "show"]).stdout, /per 24 hours: +no limit/);
  // The owner sets a limit: in force at once.
  setPolicy({ perDay: "0.5" });
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 1, chain: "base" }, 0)), ["max_usd_per_day"]);
});

// ------------------------------------------------------------------ review round 4

/** An older folder dressed up by hand: no seal, a wallet file in the old format, one recorded policy line and a matching file. */
function handMadeOlderFolder(to) {
  agent();
  fs.rmSync(file("integrity.json"));
  write("wallet.json", read("wallet.json").replace(`"version": ${I.SEALED_WALLET_VERSION}`, '"version": 1'));
  write("ledger.jsonl", JSON.stringify({ kind: "policy", status: "changed", to }) + "\n");
  write("policy.json", I.policyFileText(to));
}

test("R4: an older policy with its limits missing reads as 'no limit', and policy show says so; the chain list in it still binds", () => {
  handMadeOlderFolder({ chains: ["base"], allow_recipients: null, check_gate: "off", approval: "auto", swaps_off: false, bridges_off: false });
  assert.deepEqual(I.inspect().problems, []);
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 5000, chain: "base", to: DEAD }, 0)), []);
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 5000, chain: "solana" }, 0)), ["chain_not_allowed"]);
  assert.match(cli(["policy", "show"]).stdout, /per 24 hours: +no limit/);
});

test("R4: a limit or list of a shape the kit never writes fails closed: frozen before an upgrade, refused (policy_invalid) by evaluate", () => {
  handMadeOlderFolder({ chains: ["base"], max_usd_per_tx: "5000", max_usd_per_day: "x", allow_recipients: null });
  assert.deepEqual(frozenRules(), ["policy_tampered"]);
  for (const bad of [{ max_usd_per_tx: "5" }, { max_usd_per_day: Number.NaN }, { max_usd_per_day: -1 }, { allow_recipients: "any" }, { chains: "base" }, { approval: "yes" }, { max_trades_per_day: 1.5 }]) {
    const pol = { chains: ["base"], max_usd_per_tx: 5, max_usd_per_day: 20, allow_recipients: null, ...bad };
    assert.deepEqual(rules(evaluate(pol, { usd: 1, chain: "base" }, 0)), ["policy_invalid"], JSON.stringify(bad));
  }
});

test("R4: an older policy with no allowlist key is read as 'any recipient' (no crash on the first read)", () => {
  handMadeOlderFolder({ chains: ["base"], max_usd_per_tx: 5, max_usd_per_day: 20, check_gate: "off", approval: "auto", swaps_off: false, bridges_off: false });
  assert.deepEqual(I.inspect().problems, []);
  assert.deepEqual(rules(evaluate(loadPolicy(), { usd: 1, chain: "base", to: DEAD }, 0)), []);
});
