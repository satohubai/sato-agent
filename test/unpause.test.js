// `unpause`: the owner ends a 24-hour pause (after the upgrade that sealed a folder, a repair or a restore) early, with the kit's
// usual one-time approval code. It never runs while frozen; after the upgrade it puts in force the limits the folder's older record
// shows, never looser and at most $25 per transaction / $100 per 24 hours (the rest at its own time; approval, purchases and checks
// never early); after a restore or a repair it only ends the pause (limits set there keep their 24 hours); it never
// touches the 24-hour total, and is recorded as a chained, sealed ledger line.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freshHome } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PRELOAD = fileURLToPath(new URL("./approval-preload.js", import.meta.url));

const { setPolicy, loadPolicy, unpausePlan, endPause, evaluate, FROM_NOTHING_RAISE } = await import("../src/policy.js");
const { initWallet } = await import("../src/wallet.js");
const { record, reserve, spentLast24h, entries } = await import("../src/ledger.js");
const I = await import("../src/integrity.js");
const { requestApproval } = await import("../src/approvals.js");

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
const codeOf = (r) => r.stderr.match(/--approve ([0-9a-f]{8})/)?.[1];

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

test("upgrade pause: without --approve unpause changes nothing and prints the plan and a code (exit 5); with the code the recorded limits under the cap are in force at once with the recorded recipients; approval and checks keep their time", async () => {
  const { old } = legacyFolder();
  const sealed = I.inspect();
  assert.ok(sealed.paused, "the upgrade paused spending");
  assert.equal(sealed.pause_cause, "upgrade");
  const ledgerBefore = read("ledger.jsonl");
  const policyBefore = read("policy.json");

  const plan = cli(["unpause"]);
  assert.equal(plan.status, 5, plan.stderr);
  assert.match(plan.stdout, /^UNPAUSE: end the 24-hour pause now\. Nothing changes until the owner approves\./m);
  assert.match(plan.stdout, new RegExp(`paused until: +${sealed.paused_until.replace(/[.]/g, "\\.")}`));
  assert.match(plan.stdout, /why it exists: +the upgrade sealed this folder's older spend record/);
  assert.match(plan.stdout, /limits in force at once \(from this folder's older record, never looser; at most \$25 per transaction and \$100 per 24 hours before their time\):\n {2}chains: +base\n {2}per transaction: \$5\n {2}per 24 hours: +\$20/);
  assert.match(plan.stdout, /comes into force now instead of later:\n {2}per transaction: \$0 → \$5 \(was due /);
  assert.match(plan.stdout, /where they come from: this folder's older record, from before the upgrade\. The kit cannot prove the owner wrote that record, so approve only if you set these limits yourself\. The most that can come into force early is \$25 per transaction and \$100 per 24 hours\./);
  assert.match(plan.stdout, /still waiting on its own time \(unpause brings forward at most \$25 per transaction and \$100 per 24 hours, never approval, purchases or Sato Hub check settings, and nothing set after a restore or a repair\):\n(.*\n)*? {2}approval: ask → auto/);
  assert.match(plan.stdout, /spent in the last 24 hours: \$7\. Kept as it is: unpause never resets it/);
  assert.match(plan.stdout, /Only approve if YOU asked for this\. The code shows only that the owner saw this plan and said yes in this chat; an agent that has the code could pass it too\./);
  assert.match(plan.stderr, /Needs the owner's approval\. Nothing was spent\./);
  const code = codeOf(plan);
  assert.ok(code, plan.stderr);
  assert.ok(I.inspect().paused, "asking changes nothing");
  assert.equal(read("policy.json"), policyBefore);
  assert.ok(read("ledger.jsonl").startsWith(ledgerBefore), "only the approval request was added");
  assert.deepEqual(loadPolicy().chains, [], "nothing in force yet");

  const done = cli(["unpause", "--approve", code]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, new RegExp(`^Pause ended at .+, with the owner's approval \\(code ${code}\\)\\. It was until ${sealed.paused_until.replace(/[.]/g, "\\.")}, after the upgrade that sealed this folder\\.`));
  assert.match(done.stdout, /Spent in the last 24 hours: \$7 \(unchanged\)\./);
  const s = I.inspect();
  assert.equal(s.paused, false);
  assert.deepEqual(frozenRules(), [], "the seal moved with the new lines");
  // The recorded $5 / $20 are under the cap, so they come in exactly, with the chains and swaps/bridges as recorded...
  const now = loadPolicy();
  for (const k of ["max_usd_per_tx", "max_usd_per_day", "chains", "allow_recipients", "swaps_off", "bridges_off"]) assert.deepEqual(now[k] ?? null, old[k] ?? null, k);
  // ...while approval and the check settings keep their own time
  assert.equal(now.approval, "ask");
  assert.deepEqual(Object.keys(now.pending).sort(), ["approval", "check_gate"]);
  for (const e of Object.values(now.pending)) assert.equal(e.effective_at, sealed.paused_until);
  assert.deepEqual(I.lastRecordedPolicy(), JSON.parse(read("policy.json")), "and it is the last recorded policy");
  // The 24-hour total survives: $7 already spent, so $14 more is over $20, $1 is not.
  assert.equal(spentLast24h().usd, 7);
  const rules = (usd, to) => evaluate(loadPolicy(), { usd, chain: "base", ...(to ? { to } : {}) }, spentLast24h()).map((r) => r.rule);
  assert.ok(rules(14).includes("max_usd_per_day"));
  assert.deepEqual(rules(1), []);
  assert.deepEqual(rules(1, DEAD), [], "the recorded recipients came in");
  // at its time the whole recorded policy is in force
  const later = loadPolicy({ now: Date.parse(sealed.paused_until) });
  for (const k of ["max_usd_per_tx", "max_usd_per_day", "chains", "allow_recipients", "approval", "check_gate", "swaps_off", "bridges_off"]) assert.deepEqual(later[k] ?? null, old[k] ?? null, k);
  assert.equal(later.pending, undefined);
});

test("review: a fake older folder with no limits in a non-adjacent home and a self-approved unpause: at most $25 / $100 come in with the recorded recipients; approval keeps its 24 hours", () => {
  // the reviewer's attack: a copied wallet (version 1), an unchained ledger and a policy.json with no limits, approval auto, any recipient
  const { old } = legacyFolder({ limits: { chains: "base", perTx: "none", perDay: "none", approval: "auto" } });
  assert.equal(old.max_usd_per_tx, null);
  assert.equal(old.approval, "auto");
  assert.equal(old.allow_recipients ?? null, null);
  const sealed = I.inspect();
  assert.equal(sealed.pause_cause, "upgrade");
  const plan = cli(["unpause"]);
  assert.equal(plan.status, 5, plan.stderr);
  assert.match(plan.stdout, /per transaction: \$0 → \$25 \(capped at \$25; the recorded limit takes effect [^)]+\)/);
  assert.match(plan.stdout, /per 24 hours: \$0 → \$100 \(capped at \$100; the recorded limit takes effect [^)]+\)/);
  assert.match(plan.stdout, /still waiting on its own time [^\n]*:\n(.*\n)*? {2}per transaction: \$25 → no limit/);
  assert.equal(cli(["unpause", "--approve", codeOf(plan)]).status, 0, "the agent approved its own request");
  assert.equal(I.inspect().paused, false);
  const p = loadPolicy();
  assert.equal(p.max_usd_per_tx, 25);
  assert.equal(p.max_usd_per_day, 100);
  assert.equal(p.approval, "ask", "approval still ask");
  assert.equal(p.allow_recipients ?? null, null, "the recorded allowlist (any) came in, inside the cap");
  assert.deepEqual(p.pending.per_tx, { ...p.pending.per_tx, values: { max_usd_per_tx: null }, effective_at: sealed.paused_until }, "the remainder waits at its original time");
  assert.deepEqual(p.pending.per_day.values, { max_usd_per_day: null });
  assert.equal(p.pending.per_day.effective_at, sealed.paused_until);
  for (const k of ["approval", "check_gate"]) assert.ok(p.pending[k], k);
  assert.equal(p.pending.recipients, undefined);
  const rules = (usd) => evaluate(loadPolicy(), { usd, chain: "base" }, spentLast24h()).map((r) => r.rule);
  assert.deepEqual(rules(30), ["max_usd_per_tx"], "a $30 send is refused");
  assert.deepEqual(rules(20), [], "a $20 spend is within the capped limits");
  const send = (usd) => evaluate(loadPolicy(), { usd, chain: "base", to: DEAD }, spentLast24h()).map((r) => r.rule);
  assert.deepEqual(send(20), [], "a $20 send to an address passes");
  assert.deepEqual(send(30), ["max_usd_per_tx"], "a $30 send to an address is refused");
  assert.equal(loadPolicy().approval, "ask", "and every spend still asks the owner");
  // at the original time the full recorded policy applies
  const later = loadPolicy({ now: Date.parse(sealed.paused_until) });
  assert.equal(later.max_usd_per_tx, null);
  assert.equal(later.max_usd_per_day, null);
  assert.equal(later.approval, "auto");
  assert.equal(later.allow_recipients ?? null, null);
  assert.equal(later.pending, undefined);
  assert.equal(loadPolicy({ now: Date.parse(sealed.paused_until) - 1000 }).max_usd_per_tx, 25, "capped until then");
});

test("cap per limit: a recorded $50 per transaction comes in at $25 (the rest waits); a recorded $80 per day comes in whole", () => {
  legacyFolder({ limits: { chains: "base", perTx: "50", perDay: "80" } });
  const plan = unpausePlan();
  assert.equal(plan.after.max_usd_per_tx, 25);
  assert.equal(plan.after.max_usd_per_day, 80);
  assert.deepEqual(plan.after.pending.per_tx.values, { max_usd_per_tx: 50 });
  assert.equal(plan.after.pending.per_day, undefined);
  assert.deepEqual(plan.applied.find((a) => a.part === "per_tx").capped_at, 25);
  assert.equal(plan.applied.find((a) => a.part === "per_day").capped_at, undefined);
  const done = endPause(plan, { code: "test" });
  assert.deepEqual(done.row.in_force_at_once.find((a) => a.part === "per_tx"), { part: "per_tx", change: "per transaction: $0 → $25", capped_at: 25 });
  assert.equal(loadPolicy({ now: Date.parse(plan.paused_until) }).max_usd_per_tx, 50);
});

test("the unpause line is chained and sealed, says who/what/when, and status and history show it", () => {
  legacyFolder();
  const until = I.inspect().paused_until;
  const code = codeOf(cli(["unpause"]));
  assert.equal(cli(["unpause", "--approve", code]).status, 0);
  const L = I.ledgerLines();
  const i = L.rows.findLastIndex((r) => r.kind === "integrity" && r.status === I.PAUSE_ENDED);
  assert.ok(i > 0);
  const row = L.rows[i];
  assert.equal(row.prev, I.sha256(L.raw[i - 1]), "chained to the line before it");
  assert.equal(JSON.parse(read("integrity.json")).ledger.head, I.sha256(L.raw.at(-1)), "and sealed");
  assert.equal(row.ended_pause_until, until);
  assert.equal(row.cause, "upgrade");
  assert.equal(row.by, "owner approval");
  assert.equal(row.approved_with, code);
  assert.ok(row.in_force_at_once.some((p) => p.part === "per_day"));
  assert.equal(row.paused_until, undefined, "it never carries a pause of its own");
  assert.ok(L.rows.some((r) => r.kind === "approval" && r.status === "used" && r.code === code), "the approval's own line, with its timing");
  assert.ok(L.rows.some((r) => r.kind === "policy" && r.status === "unpaused"), "the limits that came into force are recorded");
  const st = cli(["status"]).stdout;
  assert.doesNotMatch(st, /⏸ spending paused/);
  assert.match(st, new RegExp(`pause ended early: .+, with the owner's approval \\(code ${code}\\); it was until ${until.replace(/[.]/g, "\\.")}, after the upgrade that sealed this folder`));
  assert.match(st, /unpaused \(in force at once when the pause ended: .*per 24 hours: \$0 → \$20/);
  const h = cli(["history"]).stdout;
  assert.match(h, /pause +started +spending paused until /);
  assert.match(h, new RegExp(`unpause +pause_ended +ended the pause until .+ early, with the owner's approval \\(code ${code}\\)`));
  // a forged end line, appended by hand without moving the seal, freezes
  fs.appendFileSync(file("ledger.jsonl"), JSON.stringify({ ...row, id: "forged", prev: I.sha256(L.raw.at(-1)) }) + "\n");
  assert.ok(frozenRules().includes("ledger_tampered"));
});

test("a wrong code, a code for another intent, or a plan that changed after the owner saw it is refused; nothing changes", async () => {
  legacyFolder();
  assert.equal(cli(["unpause", "--approve", "deadbeef"]).status, 1);
  assert.ok(I.inspect().paused);
  const other = await requestApproval({ cmd: "send", chain: "base", to: DEAD, usd: 1 });
  const wrong = cli(["unpause", "--approve", other.code]);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /different intent/);
  assert.ok(I.inspect().paused);
  // The owner saw one plan; a raise asked for after that changes what would come into force, so the code no longer fits.
  const code = codeOf(cli(["unpause"]));
  setPolicy({ perDay: "50" }); // over the recorded $20: it keeps its own 24 hours
  const stale = cli(["unpause", "--approve", code]);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /different intent/);
  assert.ok(I.inspect().paused, "still paused");
  // A plan worked out before a change is never applied either (the library refuses a stale plan).
  const plan = unpausePlan();
  setPolicy({ perTx: "2" });
  assert.throws(() => endPause(plan), /changed after the owner saw it/);
  assert.ok(I.inspect().paused);
});

test("a raise asked for during the pause over the recorded limits keeps its own clock; within them it comes into force", () => {
  legacyFolder();
  setPolicy({ perDay: "50" }); // more than the $20 recorded before the upgrade
  setPolicy({ perTx: "3" }); // less than the $5 recorded: in force with the pause's end
  const queuedDay = loadPolicy().pending.per_day;
  const plan = unpausePlan();
  assert.ok(plan.applied.some((a) => a.part === "per_tx") && !plan.applied.some((a) => a.part === "per_day"));
  endPause(plan, { code: "test" });
  const p = loadPolicy();
  assert.equal(p.max_usd_per_tx, 3);
  assert.equal(p.max_usd_per_day, 0, "the raise to $50 is not in force");
  assert.deepEqual(p.pending.per_day, queuedDay, "and keeps its own time");
  assert.equal(loadPolicy({ now: Date.parse(queuedDay.effective_at) }).max_usd_per_day, 50);
});

test("refused while frozen (repair first); after a repair, unpause ends the repair's pause and keeps the limits and the 24-hour total", async () => {
  agent();
  await spend(4);
  await spend(3);
  const limits = loadPolicy();
  write("ledger.jsonl", read("ledger.jsonl").split("\n").slice(0, -2).join("\n") + "\n"); // the last spend line removed
  const frozen = cli(["unpause"]);
  assert.equal(frozen.status, 3);
  assert.match(frozen.stderr, /REFUSED ledger_tampered/);
  assert.match(frozen.stderr, /REFUSED repair_first: `unpause` ends a pause, never a freeze/);
  assert.throws(() => unpausePlan(), (e) => e.refusals?.some((r) => r.rule === "repair_first"));
  const r = I.repair();
  assert.ok(r.paused_until);
  assert.equal(I.inspect().pause_cause, "repair");
  const seen = spentLast24h().usd;
  assert.equal(seen, 4, "what the record still shows");
  const plan = cli(["unpause"]);
  assert.equal(plan.status, 5, plan.stderr);
  assert.match(plan.stdout, /why it exists: +a repair at .+ found a spend record that could be missing lines/);
  assert.match(plan.stdout, /limits in force at once \(the ones in force now, unchanged\)/);
  assert.equal(cli(["unpause", "--approve", codeOf(plan)]).status, 0);
  assert.equal(I.inspect().paused, false);
  assert.deepEqual(loadPolicy(), limits, "the limits are the ones the repair kept");
  assert.equal(spentLast24h().usd, seen, "the total is never reset");
  await spend(1);
  assert.equal(spentLast24h().usd, seen + 1);
});

test("an earlier unpause never ends a later pause", async () => {
  legacyFolder();
  endPause(unpausePlan(), { code: "test" });
  assert.equal(I.inspect().paused, false);
  fs.appendFileSync(file("ledger.jsonl"), "junk\n");
  const t = Date.now();
  I.repair({ now: t });
  const s = I.inspect();
  assert.ok(s.paused);
  assert.equal(s.paused_until, new Date(t + DAY).toISOString());
  await assert.rejects(spend(1), (e) => e.refusals?.[0]?.rule === "spending_paused");
});

test("restore: unpause ends the pause only; limits set after the restore keep their 24 hours", async () => {
  const home = agent();
  const backup = cli(["backup", "--reveal"], { home }).stdout;
  fs.rmSync(home, { recursive: true }); // a Grok Reset wiped the folder
  const restored = cli(["restore"], { home, input: backup });
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /The owner can end the pause now: run `sato-agent unpause`/);
  assert.doesNotMatch(restored.stdout, /come into force with it/);
  process.env.SATO_AGENT_HOME = home;
  assert.equal(I.inspect().pause_cause, "restore");
  // no limits yet: the plan ends the pause only, and says the first limits still wait
  const bare = cli(["unpause"]);
  assert.equal(bare.status, 5);
  assert.match(bare.stdout, /limits: +none are set\. Nothing is spent until the owner sets them, and the first `policy set` here waits 24 hours, like a raise: unpause never shortens that wait\./);
  // limits set during the pause: from nothing, so they wait like a raise, and unpause does not bring them forward
  const set = setPolicy({ chains: "base", perTx: "5", perDay: "20" });
  assert.equal(set.first, false);
  assert.equal(set.raises[0], FROM_NOTHING_RAISE);
  const queued = loadPolicy().pending;
  const plan = cli(["unpause"]);
  assert.equal(plan.status, 5);
  assert.match(plan.stdout, /why it exists: +the wallet was restored into this folder/);
  assert.match(plan.stdout, /still waiting on its own time \(unpause brings forward at most \$25 per transaction and \$100 per 24 hours, never approval, purchases or Sato Hub check settings, and nothing set after a restore or a repair\):\n {2}per transaction: \$0 → \$5/);
  assert.doesNotMatch(plan.stdout, /comes into force now|where they come from/);
  assert.equal(cli(["unpause", "--approve", codeOf(plan)]).status, 0);
  assert.equal(I.inspect().paused, false, "the pause is over");
  const p = loadPolicy();
  assert.deepEqual(p.pending, queued, "the limits keep their own time");
  assert.deepEqual(p.chains, []);
  assert.equal(p.max_usd_per_day, 0);
  await assert.rejects(spend(1), (e) => e.refusals?.length > 0, "nothing is spent before then");
  assert.equal(loadPolicy({ now: Date.parse(queued.per_day.effective_at) }).max_usd_per_day, 20);
});

test("review: a backup restored into a non-adjacent folder, no limits and a self-approved unpause: the limits still wait 24 hours", async () => {
  const original = agent(); // still there, with its own limits
  const backup = cli(["backup", "--reveal"], { home: original }).stdout;
  const elsewhere = freshHome(); // another temp folder: not next to the original, so the "another bot folder" check does not see it
  const restored = cli(["restore"], { home: elsewhere, input: backup });
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(cli(["policy", "set", "--chains", "base", "--per-tx", "none", "--per-day", "none", "--approval", "auto"], { home: elsewhere }).status, 0);
  const plan = cli(["unpause"], { home: elsewhere });
  assert.equal(plan.status, 5, plan.stderr);
  assert.equal(cli(["unpause", "--approve", codeOf(plan)], { home: elsewhere }).status, 0);
  assert.equal(I.inspect().paused, false);
  const p = loadPolicy();
  assert.equal(p.max_usd_per_day, 0, "no limit is lifted");
  assert.equal(p.max_usd_per_tx, 0);
  assert.ok(p.pending.per_day && p.pending.per_tx && p.pending.chains, "every part still waits");
  const at = Date.parse(p.pending.per_day.effective_at);
  assert.ok(at > Date.now() + DAY - 60_000, "a full 24 hours from the policy set");
  assert.equal(loadPolicy({ now: at - 1000 }).max_usd_per_day, 0, "still $0 a second before its time");
  assert.equal(loadPolicy({ now: at }).max_usd_per_day, null, "the owner's no-limit only at its time");
  await assert.rejects(spend(1), (e) => e.refusals?.length > 0);
});

test("review: a v0.1 policy (no chains) is held to base and solana: more chains asked for during the pause keep their 24 hours", () => {
  const noChains = ({ chains: _c, ...p }) => p;
  legacyFolder({ older: noChains });
  assert.deepEqual(frozenRules(), []);
  // nothing asked for: the v0.1 policy comes back as it was (no chains chosen, which the kit reads as base and solana)
  assert.ok(unpausePlan().applied.some((a) => a.part === "chains"));
  setPolicy({ chains: "base,bnb,arbitrum,polygon,solana" });
  const plan = unpausePlan();
  assert.ok(!plan.applied.some((a) => a.part === "chains"), plan.applied.map((a) => a.part).join(","));
  endPause(plan, { code: "test" });
  const p = loadPolicy();
  assert.deepEqual(p.chains, [], "no chain is in force before the raise's own time");
  assert.deepEqual(p.pending.chains.values.chains, ["arbitrum", "base", "bnb", "polygon", "solana"], "the raise still waits");
  assert.equal(p.max_usd_per_day, 20, "the rest came into force");
});

test("review: parts are checked together: swaps do not come on without the slippage cap that was recorded with them", () => {
  legacyFolder({ limits: { chains: "base", perTx: "5", perDay: "20", swapSlippageBps: "50" } });
  setPolicy({ swapSlippageBps: "none" }); // swaps are off during the pause, so removing the cap is not a raise and applies at once
  const plan = unpausePlan();
  assert.ok(!plan.applied.some((a) => a.part === "swaps"), plan.applied.map((a) => a.part).join(","));
  assert.ok(plan.applied.some((a) => a.part === "per_day"));
  endPause(plan, { code: "test" });
  const p = loadPolicy();
  assert.equal(p.swaps_off, true, "swaps stay off");
  assert.ok(p.pending.swaps, "and wait for their own time");
});

test("review: after a repair that removed the limits, limits set again keep their 24 hours; unpause ends the pause only", () => {
  agent();
  write("ledger.jsonl", "");
  write("policy.json", read("policy.json").replace('"max_usd_per_day": 20', '"max_usd_per_day": 9999'));
  I.repair();
  assert.equal(loadPolicy(), null);
  setPolicy({ chains: "base", perTx: "none", perDay: "none", approval: "auto", modules: "trading,payments,identity" });
  const plan = unpausePlan();
  assert.equal(plan.cause, "repair");
  assert.deepEqual(plan.applied, []);
  endPause(plan, { code: "test" });
  assert.equal(I.inspect().paused, false);
  const p = loadPolicy();
  assert.deepEqual(p.chains, [], "nothing is in force before the wait is over");
  assert.ok(p.pending.per_day && p.pending.chains);
});

test("review: status and history never show an unpause line from before a repair of a broken ledger", () => {
  legacyFolder();
  endPause(unpausePlan(), { code: "early1" });
  assert.match(cli(["status"]).stdout, /pause ended early: .+\(code early1\)/);
  fs.appendFileSync(file("ledger.jsonl"), "junk\n");
  I.repair();
  assert.doesNotMatch(cli(["status"]).stdout, /pause ended early/);
  assert.doesNotMatch(cli(["history"]).stdout, /early1/);
});

test("pause refusals lead with the way out, for each cause", () => {
  legacyFolder();
  const msg = I.integrityRefusals()[0].message;
  assert.match(msg, /^spending is paused until \S+ \(24 hours after the upgrade that sealed this folder\)\. The owner can end the pause now: run `sato-agent unpause`, show the owner what it prints, and run it again with `--approve <code>` only after their yes in this chat\./);
  assert.doesNotMatch(msg, /Nothing to do but wait/);
  const viaSpend = cli(["send", "--chain", "base", "--to", DEAD, "--amount", "1", "--dry-run"]);
  assert.equal(viaSpend.status, 3);
  assert.match(viaSpend.stderr, /REFUSED spending_paused: spending is paused until .+ The owner can end the pause now: run `sato-agent unpause`/);
  assert.match(cli(["status"]).stdout, /⏸ spending paused until .+, after the upgrade that sealed this folder\. The owner can end the pause now/);
  agent();
  fs.appendFileSync(file("ledger.jsonl"), "junk\n");
  const rep = cli(["repair"]);
  assert.match(rep.stdout, /Spending is paused until \S+\. The owner can end the pause now: run `sato-agent unpause`/);
  assert.match(I.integrityRefusals()[0].message, /24 hours after a repair\)/);
});

test("nothing to unpause on a folder that is not paused; an ordinary update of a sealed folder never pauses (regression)", async () => {
  const home = agent();
  await spend(2);
  record({ kind: "check", status: "skipped" });
  const ledger = read("ledger.jsonl");
  const seal = read("integrity.json");
  // A kit update replaces only ~/.sato-agent-cli; this folder is read by the new version as it is. Every run reads it again.
  for (const args of [["status"], ["help"], ["policy", "show"], ["history"]]) assert.equal(cli(args, { home }).status, 0);
  assert.equal(I.inspect().paused, false);
  assert.equal(read("integrity.json"), seal, "the seal is not rewritten by reads");
  assert.ok(read("ledger.jsonl").startsWith(ledger));
  assert.ok(!entries().some((e) => typeof e.paused_until === "string" || (e.kind === "integrity" && e.status === "started")), "no pause line, no second seal");
  const r = cli(["unpause"], { home });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Nothing to unpause: spending is not paused\./);
  assert.equal(cli(["unpause", "extra"], { home }).status, 2);
  await spend(1);
});

test("perps: an older record that says perps are on never brings them forward; every perps part keeps its 24 hours (perps × unpause)", () => {
  // No kit before v0.6.0 had perps, so perps parts in the older record were written by hand. They wait like any perps raise.
  const perpsOnOlder = (p) => ({ ...p, perps_off: false, perp_markets: ["BTC"], max_perp_notional_per_order: null, max_perp_notional_per_day: null, max_perp_leverage: 50, max_perp_orders_per_day: null });
  legacyFolder({ older: perpsOnOlder });
  assert.ok(I.inspect().paused);
  const plan = unpausePlan();
  const PERP_KEYS = ["perps", "perp_markets", "perp_order", "perp_day", "perp_leverage", "perp_orders"];
  assert.deepEqual(plan.applied.filter((a) => PERP_KEYS.includes(a.part)), [], "no perps part in force at once");
  assert.deepEqual(PERP_KEYS.filter((k) => !plan.still_pending.some((q) => q.part === k)), [], "every perps part still waits");
  assert.ok(plan.applied.some((a) => a.part === "per_tx"), "the spending limits still come in under the cap");
  endPause(plan, { code: "00000000" });
  assert.equal(I.inspect().paused, false);
  const p = loadPolicy();
  assert.notEqual(p.perps_off, false, "perps stay off until their own time");
  assert.equal(p.max_perp_leverage ?? 0, 0);
});
