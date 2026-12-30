// No pauses: an upgrade, a repair and a restore leave spending on, with the owner's limits still counting and the 24-hour total kept.
// `unpause` still answers for whoever learned it from an older version: there is nothing to do, exit 0. It never ends a freeze. A pause
// an older version wrote in the ledger stops nothing any more, and `history` still shows it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freshHome } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PRELOAD = fileURLToPath(new URL("./approval-preload.js", import.meta.url));

const { setPolicy, loadPolicy, evaluate } = await import("../src/policy.js");
const { initWallet } = await import("../src/wallet.js");
const { record, reserve, spentLast24h, entries } = await import("../src/ledger.js");
const I = await import("../src/integrity.js");

const DEAD = "0x000000000000000000000000000000000000dEaD";
const DAY = 24 * 60 * 60 * 1000;
const frozenRules = () => I.inspect().problems.map((p) => p.rule);
const file = (name) => join(process.env.SATO_AGENT_HOME, name);
const read = (name) => fs.readFileSync(file(name), "utf8");
const write = (name, text) => fs.writeFileSync(file(name), text);
const spend = async (usd = 1) => reserve(loadPolicy(), { kind: "send", chain: "base", usd, to: DEAD });
// `backup --reveal` prints only to a person at a terminal; the preload's SATO_TEST_TTY stands in for one.
const cli = (args, { home = process.env.SATO_AGENT_HOME, input } = {}) =>
  spawnSync(process.execPath, ["--import", PRELOAD, BIN, ...args], { env: { ...process.env, SATO_AGENT_HOME: home, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x", SATO_AGENT_BASE_RPC: "http://127.0.0.1:9", SATO_AGENT_SOLANA_RPC: "http://127.0.0.1:9", ...(args.includes("--reveal") ? { SATO_TEST_TTY: "1" } : {}) }, input, encoding: "utf8" });

function agent(limits = { chains: "base,solana", perTx: "5", perDay: "20" }) {
  const home = freshHome();
  initWallet();
  setPolicy(limits);
  return home;
}

/** A folder as v0.5.4 left it (wallet, policy, a ledger with no chain and a $7 spend today, no seal), as in test/hardening.test.js. */
function legacyFolder({ limits = { chains: "base", perTx: "5", perDay: "20" }, older = (p) => p } = {}) {
  const home = freshHome();
  initWallet();
  setPolicy(limits);
  const keep = { wallet: read("wallet.json"), policy: JSON.stringify(older(JSON.parse(read("policy.json"))), null, 2) + "\n" };
  // `older` rewrites the policy as an older kit wrote it, in the file and in the ledger's policy line alike
  const legacy = entries().filter((r) => r.kind !== "wallet").map((r) => JSON.stringify(r.kind === "policy" ? { ...r, to: older(r.to) } : r)).join("\n") + "\n";
  for (const f of fs.readdirSync(home)) fs.rmSync(join(home, f), { recursive: true, force: true });
  write("wallet.json", JSON.stringify({ ...JSON.parse(keep.wallet), version: 1 }, null, 2) + "\n");
  write("policy.json", keep.policy);
  write("ledger.jsonl", legacy + JSON.stringify({ id: "s1", ts: new Date().toISOString(), kind: "send", status: "submitted", chain: "base", usd: 7, to: DEAD }) + "\n");
  return { home, old: JSON.parse(keep.policy) };
}

/** `unpause` here: exit 0, one plain answer, and not a byte of the folder changed. */
function nothingToUnpause(home = process.env.SATO_AGENT_HOME) {
  const before = [read("ledger.jsonl"), read("integrity.json")];
  const r = cli(["unpause"], { home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Nothing to unpause: spending is not paused\./);
  assert.doesNotMatch(r.stdout + r.stderr, /--approve/);
  const j = cli(["unpause", "--json"], { home });
  assert.equal(j.status, 0, j.stderr);
  assert.equal(JSON.parse(j.stdout).paused, false);
  assert.deepEqual([read("ledger.jsonl"), read("integrity.json")], before, "it changes nothing");
}

test("after the upgrade of an older folder: not paused, the recorded limits in force exactly, and the $7 spent before still counts", async () => {
  const { old } = legacyFolder();
  assert.deepEqual(I.inspect().problems, []);
  assert.deepEqual(I.integrityRefusals(), []);
  const now = loadPolicy();
  for (const k of ["max_usd_per_tx", "max_usd_per_day", "chains", "allow_recipients", "approval", "check_gate", "swaps_off", "bridges_off"]) assert.deepEqual(now[k] ?? null, old[k] ?? null, k);
  assert.equal(spentLast24h().usd, 7);
  await spend(4);
  await assert.rejects(spend(6), (e) => e.refusals?.[0]?.rule === "max_usd_per_tx");
  await spend(5);
  await assert.rejects(spend(5), (e) => e.refusals?.[0]?.rule === "max_usd_per_day", "7 + 4 + 5 + 5 is over $20");
  nothingToUnpause();
});

test("an older folder whose policy has no limits spends as it says, with no cap the owner did not set", async () => {
  legacyFolder({ limits: { chains: "base", perTx: "none", perDay: "none" } });
  await spend(5000);
  assert.deepEqual(evaluate(loadPolicy(), { usd: 5000, chain: "solana" }, spentLast24h()).map((r) => r.rule), ["chain_not_allowed"], "the chains it names still bind");
  nothingToUnpause();
});

test("an older folder whose policy names no chains: every chain, and a list set now is in force at once", () => {
  legacyFolder({ older: ({ chains: _c, ...p }) => p });
  assert.deepEqual(frozenRules(), []);
  for (const chain of ["base", "solana", "bnb", "polygon"]) assert.deepEqual(evaluate(loadPolicy(), { usd: 1, chain }, 0), [], chain);
  setPolicy({ chains: "base" });
  assert.deepEqual(evaluate(loadPolicy(), { usd: 1, chain: "bnb" }, 0).map((r) => r.rule), ["chain_not_allowed"]);
});

test("`unpause` never ends a freeze; after the repair the limits and the 24-hour total are kept and spending works", async () => {
  agent();
  await spend(4);
  await spend(3);
  const limits = loadPolicy();
  write("ledger.jsonl", read("ledger.jsonl").split("\n").slice(0, -2).join("\n") + "\n"); // the last spend line removed
  cli(["unpause"]);
  assert.ok(frozenRules().includes("ledger_tampered"), "still frozen");
  await assert.rejects(spend(1), (e) => e.refusals?.[0]?.rule === "ledger_tampered");
  const fixed = cli(["repair"]);
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.doesNotMatch(fixed.stdout, /paused|unpause/);
  assert.deepEqual(loadPolicy(), limits);
  assert.equal(spentLast24h().usd, 4, "what the record still shows: never a reset");
  await spend(1);
  assert.equal(spentLast24h().usd, 5);
  nothingToUnpause();
});

test("after a restore: not paused, and limits set then are in force at once", async () => {
  const home = agent();
  const backup = cli(["backup", "--reveal"], { home }).stdout;
  fs.rmSync(home, { recursive: true }); // a Grok Reset wiped the folder
  const restored = cli(["restore"], { home, input: backup });
  assert.equal(restored.status, 0, restored.stderr);
  assert.doesNotMatch(restored.stdout, /paused|unpause/);
  process.env.SATO_AGENT_HOME = home;
  await spend(1);
  nothingToUnpause();
  setPolicy({ chains: "base", perTx: "5", perDay: "20" });
  assert.deepEqual([loadPolicy().chains, loadPolicy().max_usd_per_tx, loadPolicy().max_usd_per_day], [["base"], 5, 20]);
  await assert.rejects(spend(6), (e) => e.refusals?.[0]?.rule === "max_usd_per_tx");
});

test("a pause an older version wrote stops nothing, and history still shows it; so does the line of an early end", async () => {
  agent();
  const until = new Date(Date.now() + DAY).toISOString();
  record({ kind: "integrity", status: "repaired", paused_until: until });
  assert.deepEqual(I.integrityRefusals(), []);
  await spend(1);
  nothingToUnpause();
  assert.doesNotMatch(cli(["status"]).stdout, /paused until/);
  assert.match(cli(["history"]).stdout, new RegExp(until.replace(/[.]/g, "\\.")));
  record({ kind: "integrity", status: "pause_ended", ended_pause_until: until, approved_with: "0a1b2c3d" });
  assert.match(cli(["history"]).stdout, /unpause +pause_ended +ended the pause until .+ early, with the owner's approval \(code 0a1b2c3d\)/);
  await spend(1);
});

test("nothing to unpause in an ordinary folder; an update of the kit never seals or rewrites a sealed folder again (regression)", async () => {
  const home = agent();
  await spend(2);
  record({ kind: "check", status: "skipped" });
  const ledger = read("ledger.jsonl");
  const seal = read("integrity.json");
  // A kit update replaces only ~/.sato-agent-cli; this folder is read by the new version as it is. Every run reads it again.
  for (const args of [["status"], ["help"], ["policy", "show"], ["history"]]) assert.equal(cli(args, { home }).status, 0);
  assert.equal(read("integrity.json"), seal, "the seal is not rewritten by reads");
  assert.ok(read("ledger.jsonl").startsWith(ledger));
  assert.ok(!entries().some((e) => typeof e.paused_until === "string" || (e.kind === "integrity" && e.status === "started")), "no pause line, no second seal");
  nothingToUnpause(home);
  assert.equal(cli(["unpause", "extra"], { home }).status, 2);
  await spend(1);
});
