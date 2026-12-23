// `sato-agent auto` through the real CLI: what needs the owner's approval and what does not, two `run-due` at once, and a
// `run-due` killed in the middle of a command. Every spawned CLI runs with test/stubs/only-local.mjs.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { utimesSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { codeAsked, freshHome, raisesTakeEffect } from "./helpers.js";

const home = freshHome();
const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const WORKER = fileURLToPath(new URL("./automation-crash-worker.js", import.meta.url));
const STUB = new URL("./stubs/only-local.mjs", import.meta.url).href;

const { initWallet } = await import("../src/wallet.js");
const { setPolicy } = await import("../src/policy.js");
const { paths } = await import("../src/store.js");
const { buildRule } = await import("../src/automation/rules.js");
const { runDue } = await import("../src/automation/runner.js");
const { commitRules, readRules, runLines, runs } = await import("../src/automation/store.js");

initWallet();
setPolicy({ chains: "base", perTx: "10", perDay: "20" });
raisesTakeEffect();

function spawned(argv) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, argv, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}
const cli = (...args) => spawned(["--import", STUB, BIN, ...args]);
const json = async (...args) => {
  const r = await cli(...args, "--json");
  return { ...r, doc: JSON.parse(r.stdout) };
};
/** The same command with the code the owner was shown. */
async function approved(...args) {
  const asked = await cli(...args);
  assert.equal(asked.status, 5, `${asked.stdout}\n${asked.stderr}`);
  return cli(...args, "--approve", codeAsked(home));
}
const rules = () => readRules().rules;
const mine = (id) => runs(runLines()).filter((r) => r.rule === id);
const send = ["auto", "add", "recurring", "--do", "send", "--chain", "base", "--to", "0x1111111111111111111111111111111111111111", "--amount", "1", "--asset", "USDC", "--schedule", "every 1d", "--max-runs", "5"];

test("adding a rule is the owner's: exit 5 and nothing added until the code; a dry run adds nothing", async () => {
  const dry = await json(...send, "--dry-run");
  assert.deepEqual([dry.status, dry.doc.dry_run, dry.doc.would_need_approval], [0, true, true]);
  assert.match(dry.doc.commands[0], /^sato-agent send --chain base --to 0x1111/);
  const asked = await cli(...send);
  assert.equal(asked.status, 5, asked.stderr);
  assert.match(asked.stdout, /A rule that will run with no further approval/);
  assert.match(asked.stdout, /Runs `sato-agent send/);
  assert.equal(rules().length, 0);
  // The code is for this rule: another amount is another rule.
  const code = codeAsked(home);
  const other = await cli(...send.map((a) => (a === "1" ? "9" : a)), "--approve", code);
  assert.notEqual(other.status, 0);
  assert.equal(rules().length, 0);
  const done = await cli(...send, "--approve", code);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(rules().length, 1);
});

test("pausing and narrowing need no approval; resuming does", async () => {
  const [{ id }] = rules();
  assert.equal((await cli("auto", "pause", id)).status, 0);
  assert.equal(rules()[0].paused, true);
  const narrowed = await json("auto", "set", id, "--max-runs", "2");
  assert.deepEqual([narrowed.status, narrowed.doc.applied, narrowed.doc.pending], [0, ["max-runs"], null]);
  assert.equal(rules()[0].caps.max_runs, 2);
  const resumed = await approved("auto", "resume", id);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(rules()[0].paused, false);
});

test("widening needs the owner and then waits 24 hours; a stop in between drops it", async () => {
  const [{ id }] = rules();
  const wide = await approved("auto", "set", id, "--max-runs", "50");
  assert.equal(wide.status, 0, wide.stderr);
  assert.match(wide.stdout, /Waiting until /);
  assert.deepEqual([rules()[0].caps.max_runs, rules()[0].pending.changes.map((c) => c.value)], [2, [50]]);
  const due = Date.parse(rules()[0].pending.at);
  const io = { run: async () => ({ exit: 3, doc: { refused: [{ rule: "price_bound" }] }, timedOut: false }) };
  await runDue({ io, clock: () => due - 60_000 });
  assert.equal(rules()[0].caps.max_runs, 2, "not before its time");
  await runDue({ io, clock: () => due + 60_000 });
  assert.deepEqual([rules()[0].caps.max_runs, rules()[0].pending], [50, null]);

  assert.equal((await approved("auto", "set", id, "--max-runs", "99")).status, 0);
  assert.equal((await cli("stop")).status, 0);
  const stopped = await cli("auto", "run-due");
  assert.equal(stopped.status, 3, stopped.stdout);
  assert.match(stopped.stderr, /REFUSED kit_stopped/);
  const resumed = await approved("resume");
  assert.equal(resumed.status, 0, resumed.stderr);
  await runDue({ io, clock: () => Date.parse(rules()[0].pending.at) + 60_000 });
  assert.deepEqual([rules()[0].caps.max_runs, rules()[0].pending], [50, null], "the raise queued before the stop is gone");
});

test("a `when` rule runs once by default; --once and --repeat are both accepted, and never together", async () => {
  const when = ["auto", "add", "when", "--do", "status", "--price", "ETH", "--above", "2000", "--dry-run"];
  for (const [extra, repeat] of [[[], false], [["--once"], false], [["--repeat"], true]]) {
    const r = await json(...when, ...extra);
    assert.deepEqual([r.status, r.doc.rule.repeat], [0, repeat], extra.join(" "));
  }
  const both = await cli(...when, "--once", "--repeat");
  assert.equal(both.status, 2, both.stdout);
  assert.match(both.stderr, /opposite/);
  const scheduled = await cli(...send, "--once", "--dry-run");
  assert.equal(scheduled.status, 2, scheduled.stdout);
});

test("a limit order killed after `started` never spends again by itself; `auto resume` lets it fire once more", async () => {
  const rule = keep("raaaaaaa9", "limit", { chain: "base", from: "USDC", to: "ETH", amount: "5", "max-price": "3000" });
  const at = Date.parse(rule.created_at) + 500;
  const killed = await spawned([WORKER, String(at)]);
  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  assert.deepEqual(mine(rule.id).map((r) => r.state), ["unknown"]);
  assert.equal(mine(rule.id)[0].job_id, `auto:${rule.id}:once:${rule.created_at}`);
  const old = new Date(Date.now() - 180_000);
  utimesSync(paths.lock("automation-run"), old, old);
  const calls = [];
  const io = { price: async () => 2500, run: async (c, o = {}) => (calls.push({ c, dry: Boolean(o.dryRun) }), { exit: 0, doc: { dry_run: Boolean(o.dryRun), usd: 5 }, timedOut: false }) };
  // Past the cooldown, with the condition still true.
  await runDue({ io, clock: () => at + 2 * 3_600_000 });
  assert.equal(calls.length, 0);
  assert.equal(rules()[0].enabled, false);
  assert.match(rules()[0].disabled_reason, /^fired: a run was started and its end is not known/);

  const asked = await cli("auto", "resume", rule.id);
  assert.equal(asked.status, 5, asked.stderr);
  assert.match(asked.stdout, /It was already used \(a run was started and its end is not known/);
  const resumed = await cli("auto", "resume", rule.id, "--approve", codeAsked(home));
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.notEqual(rules()[0].armed_at, undefined);
  await runDue({ io, clock: () => at + 3 * 3_600_000 });
  const spent = calls.filter((x) => !x.dry);
  assert.equal(spent.length, 1, "once more");
  assert.equal(spent[0].c.args.at(-1), `--job-id=auto:${rule.id}:once:${rules()[0].armed_at}`);
  await runDue({ io, clock: () => at + 5 * 3_600_000 });
  assert.equal(calls.filter((x) => !x.dry).length, 1);
  assert.equal(rules()[0].enabled, false);
});

test("a pay rule's card gives the size and digest of the body and query; `auto show` prints them, but never to an MCP tool", async () => {
  const digest = (v) => createHash("sha256").update(v).digest("hex");
  const data = '{"q":"weather"}';
  const add = ["auto", "add", "recurring", "--do", "pay", "--url", "https://api.example.test/x?city=oslo&days=3", "--data", data, "--method", "POST", "--schedule", "every 1d"];
  const card = await cli(...add);
  assert.equal(card.status, 5, card.stdout + card.stderr);
  assert.ok(card.stdout.includes(`request body is not shown here: ${data.length} bytes, sha256 ${digest(data)}`), card.stdout);
  assert.ok(card.stdout.includes(`query of the link (after \`?\`) is not shown here: 16 bytes, sha256 ${digest("city=oslo&days=3")}`), card.stdout);
  assert.ok(!card.stdout.includes("city=oslo") && !card.stdout.includes("weather"), card.stdout);
  const added = await cli(...add, "--approve", /--approve ([0-9a-f]{8})/.exec(card.stdout + card.stderr)[1]);
  assert.equal(added.status, 0, added.stdout + added.stderr);
  const { id } = rules().at(-1);
  const shown = await cli("auto", "show", id);
  assert.ok(shown.stdout.includes("city=oslo&days=3") && shown.stdout.includes(JSON.stringify(data)), shown.stdout);
  assert.deepEqual((await json("auto", "show", id)).doc.full, { data, query: "city=oslo&days=3" });
  process.env.SATO_AGENT_MCP = "1"; // what the MCP server sets for the command it runs
  try {
    const asTool = await cli("auto", "show", id, "--json");
    assert.ok(!asTool.stdout.includes("city=oslo") && !asTool.stdout.includes("weather"), asTool.stdout);
  } finally {
    delete process.env.SATO_AGENT_MCP;
  }
  assert.equal((await cli("auto", "remove", id)).status, 0);
});

test("removing needs no approval, and a rule that spends is not added to a wallet whose owner asks before every spend", async () => {
  assert.equal((await cli("auto", "remove", "all")).status, 0);
  assert.equal(rules().length, 0);
  setPolicy({ approval: "ask" });
  const no = await cli(...send);
  assert.equal(no.status, 3, no.stdout);
  assert.match(no.stderr, /REFUSED approval_mode_ask/);
  assert.equal(rules().length, 0);
});

/** A rule put there without the approval step, to be run. */
function keep(id, type, flags) {
  const rule = { id, ...buildRule(type, flags), created_at: new Date(Date.now() - 1000).toISOString(), expires_at: null, enabled: true, paused: false, disabled_reason: null, pending: null };
  commitRules(() => [rule], { status: "test", rule: id }, { fromNothing: true });
  return rule;
}

test("run-due started several times at once runs each occurrence once", async () => {
  keep("raaaaaaa1", "recurring", { do: "status", schedule: "every 1d" });
  const all = await Promise.all([0, 1, 2, 3].map(() => cli("auto", "run-due", "--json")));
  for (const r of all) assert.equal(r.status, 0, r.stderr);
  const docs = all.map((r) => JSON.parse(r.stdout));
  assert.equal(docs.reduce((n, d) => n + d.runs.length, 0), 1, JSON.stringify(docs));
  assert.equal(runLines().filter((l) => l.rule === "raaaaaaa1" && l.state === "started").length, 1);
  assert.deepEqual(mine("raaaaaaa1").map((r) => r.state), ["ok"]);
});

test("a run-due killed during a command leaves an unknown run that is never repeated", async () => {
  const rule = keep("raaaaaaa2", "recurring", { do: "send", chain: "base", to: "0x1111111111111111111111111111111111111111", amount: "1", schedule: "every 1d" });
  const at = Date.parse(rule.created_at) + 500;
  const killed = await spawned([WORKER, String(at)]);
  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  assert.deepEqual(mine(rule.id).map((r) => r.state), ["unknown"]);
  // The lock it left is taken over once it is two minutes old.
  const old = new Date(Date.now() - 180_000);
  utimesSync(paths.lock("automation-run"), old, old);
  const calls = [];
  const io = { run: async (c) => (calls.push(c), { exit: 0, doc: {}, timedOut: false }) };
  const again = await runDue({ io, clock: () => at + 60_000 });
  assert.deepEqual([again.busy, calls.length], [false, 0]);
  const listed = await json("auto", "runs", rule.id);
  assert.deepEqual(listed.doc.runs.map((r) => r.state), ["unknown"]);
});

test("the daemon refuses to start twice and ends cleanly on SIGTERM", async () => {
  keep("raaaaaaa3", "recurring", { do: "status", schedule: "every 1d" });
  const first = spawn(process.execPath, ["--import", STUB, BIN, "auto", "daemon"], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  first.stdout.on("data", (d) => (out += d));
  const closed = new Promise((resolve) => first.on("close", (status) => resolve(status)));
  try {
    for (let i = 0; i < 200 && !runLines().some((l) => l.rule === "raaaaaaa3" && l.state === "ok"); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(runLines().some((l) => l.rule === "raaaaaaa3" && l.state === "ok"), out);
    const second = await cli("auto", "daemon", "--once");
    assert.equal(second.status, 1, second.stdout);
    assert.match(second.stderr, /already/);
  } finally {
    first.kill("SIGTERM");
  }
  assert.equal(await closed, 0, out);
});
