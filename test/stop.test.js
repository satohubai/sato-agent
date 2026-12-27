// `stop` and `resume` as commands, and the state behind them (src/stop.js): a bad folder, a folder or a link in the stop's place, two
// processes at once, one record deleted by hand, the approval codes from before a stop, and no network. The stop in the middle of each
// kind of spend is tested with that spend ("the owner's stop, at every moment of ...").
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freshHome } from "./helpers.js";
import { COMMANDS, refusesWhileStopped } from "../src/commands.js";
import * as I from "../src/integrity.js";
import { entries, record, reserve, spentLast24h } from "../src/ledger.js";
import { loadPolicy, setPolicy } from "../src/policy.js";
import { forgetStart, readStop, setStop, startUnderStop, stopRefusals } from "../src/stop.js";
import { backupKeys, initWallet } from "../src/wallet.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PRELOAD = fileURLToPath(new URL("./approval-preload.js", import.meta.url));
const DEAD = "0x000000000000000000000000000000000000dEaD";

// Nothing answers at these addresses: a command that needs a network fails, one that needs none does not notice.
const env = (home) => ({ ...process.env, SATO_AGENT_HOME: home, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x", SATO_AGENT_BASE_RPC: "http://127.0.0.1:9", SATO_AGENT_SOLANA_RPC: "http://127.0.0.1:9" });
const argv = (args) => ["--import", PRELOAD, BIN, ...args];
const cli = (args, { home = process.env.SATO_AGENT_HOME, input } = {}) => spawnSync(process.execPath, argv(args), { env: env(home), encoding: "utf8", input });
const started = (args, home = process.env.SATO_AGENT_HOME) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, argv(args), { env: env(home) });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
const codeOf = (r) => (r.stderr + r.stdout).match(/--approve ([0-9a-f]{8})/)?.[1];
const said = (r) => `exit ${r.status}\n${r.stdout}\n${r.stderr}`;
const at = (name) => join(process.env.SATO_AGENT_HOME, name);
const SEND = ["send", "--chain", "base", "--to", DEAD, "--amount", "1", "--skip-check"];

function agent(limits = { chains: "base,solana", perTx: "5", perDay: "20" }) {
  const home = freshHome();
  forgetStart();
  initWallet();
  setPolicy(limits);
  return home;
}
/** `resume` in its two steps. */
function resume() {
  const asked = cli(["resume"]);
  assert.equal(asked.status, 5, said(asked));
  const code = codeOf(asked);
  const r = cli(["resume", "--approve", code]);
  assert.equal(r.status, 0, said(r));
  return { r, code };
}
const refusedByStop = (r) => {
  assert.equal(r.status, 3, said(r));
  assert.match(r.stdout + r.stderr, /kit_stopped/, said(r));
  assert.equal(codeOf(r), undefined, "no approval code is handed out for a run that would be refused");
};

test("stop, then what still works, then resume with no code, a wrong code, an old code and the right one", () => {
  agent();
  const early = codeOf(cli(["policy", "set", "--per-tx", "9"])) ?? null; // whatever this kit asks for a raise, it is from before the stop
  const s = cli(["stop"]);
  assert.equal(s.status, 0, said(s));
  assert.match(s.stdout, /^STOPPED, since \d{4}-/);
  assert.match(s.stdout, /read back from the disk/);
  assert.match(s.stdout, /version from before `stop` existed/);
  assert.match(s.stdout, /cannot tell who types a command/);
  assert.match(s.stdout, /already sent/);
  assert.equal(readStop().file, "there");
  assert.equal(readStop().ledger, "stopped");
  assert.deepEqual(I.inspect().problems, [], "the line is in the seal like any other");

  refusedByStop(cli(SEND));
  for (const args of [["status"], ["history"], ["reconcile"], ["policy", "show"], ["address"], ["backup"], ["help"]]) {
    const r = cli(args);
    assert.equal(r.status, 0, `${args.join(" ")}: ${said(r)}`);
  }
  assert.match(cli(["status"]).stdout, /STOPPED: the owner's stop is on since/);
  assert.match(cli(["history"]).stdout, /stop +stopped/);
  assert.equal(JSON.parse(cli(["doctor", "--json"]).stdout).stopped.reason, "owner");
  const lower = cli(["policy", "set", "--per-tx", "2"]);
  assert.equal(lower.status, 0, said(lower));
  assert.equal(loadPolicy().max_usd_per_tx, 2);

  const again = JSON.parse(cli(["stop", "--json"]).stdout);
  assert.deepEqual([again.stopped, again.already, again.recorded_in], [true, true, ["stop.json", "ledger.jsonl"]]);

  const asked = cli(["resume"]);
  assert.equal(asked.status, 5, said(asked));
  assert.match(asked.stdout + asked.stderr, /RESUME: end the stop/);
  assert.ok(readStop().stopped, "asking changes nothing");
  const old = codeOf(asked);
  const wrong = cli(["resume", "--approve", old === "00000000" ? "11111111" : "00000000"]);
  assert.notEqual(wrong.status, 0);
  assert.ok(readStop().stopped, "a wrong code changes nothing");
  if (early) assert.notEqual(cli(["resume", "--approve", early]).status, 0, "a code for something else");
  assert.ok(readStop().stopped);
  assert.equal(cli(["stop"]).status, 0);
  const late = cli(["resume", "--approve", old]);
  assert.notEqual(late.status, 0, "a code from before the newest stop does not end it");
  assert.ok(readStop().stopped);

  const { r, code } = resume();
  assert.match(r.stdout, /Resumed at .*This folder can sign and send again/s);
  assert.equal(readStop().stopped, false);
  assert.equal(fs.existsSync(at("stop.json")), false);
  assert.match(cli(["history"]).stdout, /resume +resumed +ended the stop, with the owner's approval/);
  assert.notEqual(cli(["resume", "--approve", code]).stdout.includes("Resumed"), true, "a code works once");
  assert.doesNotMatch(cli(SEND).stderr, /kit_stopped/, "after resume the stop is no longer the reason");
});

test("every command that can sign is refused at its start, before it asks a server or the owner for anything", () => {
  agent();
  setStop();
  const can = COMMANDS.filter(refusesWhileStopped);
  for (const name of ["send", "pay", "swap", "bridge", "buy", "order", "checkout", "register", "join", "perps open", "perps setup", "perps enable", "passport set-wallet", "referral create"]) {
    assert.ok(can.some((c) => c.name === name), `${name} is one of them`);
  }
  for (const name of ["perps close", "perps close-all", "perps revoke", "passport cancel-claim", "status", "history", "reconcile", "backup", "doctor", "policy set", "policy cancel", "stop", "resume"]) {
    assert.ok(!can.some((c) => c.name === name), `${name} is not`);
  }
  for (const args of [SEND, ["pay", "https://example.com/x"], ["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1"], ["bridge", "--chain", "base", "--to-chain", "solana", "--asset", "USDC", "--amount", "1"], ["perps", "open", "--market", "BTC", "--side", "buy", "--size", "0.001", "--leverage", "2"], ["register", "--name", "a", "--description", "b"]]) {
    refusedByStop(cli(args));
  }
});

test("a form that only looks runs while stopped; every form of the same command that can sign or reserve does not", () => {
  // The table: `looks` is written on one form, and only the flag as typed (true) opens it.
  const looks = COMMANDS.flatMap((c) => Object.entries(c.forms ?? {}).filter(([, f]) => f.looks).map(([flag]) => `${c.name} --${flag}`));
  assert.deepEqual(looks, ["order --available"], "read the code of a new one to its end before adding it here");
  const order = COMMANDS.find((c) => c.name === "order");
  assert.equal(refusesWhileStopped(order, { available: true }), false);
  for (const flags of [undefined, {}, { available: false }, { available: undefined }, { "dry-run": true }]) assert.equal(refusesWhileStopped(order, flags), true, JSON.stringify(flags));
  for (const c of COMMANDS.filter((x) => refusesWhileStopped(x) && x !== order)) assert.equal(refusesWhileStopped(c, { available: true }), true, c.name);

  agent();
  setStop();
  const before = fs.readFileSync(at("ledger.jsonl"), "utf8");
  // Nothing answers in this test, so the read fails: at the network, not at the stop.
  const r = cli(["order", "--available"]);
  assert.equal(r.status, 1, said(r));
  assert.match(r.stderr, /Sato Hub did not answer .* whether Amazon orders are on is unknown/);
  assert.doesNotMatch(r.stdout + r.stderr, /kit_stopped/);
  assert.equal(fs.readFileSync(at("ledger.jsonl"), "utf8"), before, "it writes nothing");
  refusedByStop(cli(["order", "B000000000"]));
  assert.equal(cli(["order", "B000000000", "--available"]).status, 2, "an order with the flag added is a command typed wrong, not a way past the stop");
  refusedByStop(cli(["checkout", "--available"]));
  refusedByStop(cli(["passport", "pending"]));
});

test("`passport keep` while stopped says that a waiting removal keeps running out, and what the owner can do", () => {
  agent();
  setStop();
  const r = cli(["passport", "keep"]);
  refusedByStop(r);
  assert.match(r.stderr, /A wallet removal already waiting on the passport keeps running out while the kit is stopped\./);
  assert.match(r.stderr, /To cancel it with `passport keep`, the owner has to end the stop first; a linked owner can also cancel it on satohub\.ai\./);
  assert.match(JSON.parse(cli(["passport", "keep", "--json"]).stdout).refused[0].message, /keeps running out .* satohub\.ai\.$/, "the whole sentence, not cut");
  assert.doesNotMatch(cli(["passport", "issue-claim"]).stderr, /wallet removal/, "only there");
});

test("stop waits only a moment for a ledger that another live process holds", { timeout: 60_000 }, async () => {
  agent();
  const lock = at("ledger.lock");
  // Another process of the kit that has the ledger and stays alive, so its lock is never taken for a left-over one.
  const holder = spawn(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], process.pid + ' ' + new Date().toISOString() + '\\n'); console.log('held'); setInterval(() => {}, 1000);", lock], { env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    const t = Date.now();
    const r = cli(["stop"]);
    const took = Date.now() - t;
    assert.equal(r.status, 0, said(r));
    assert.match(r.stdout, /^STOPPED, since/);
    assert.ok(took < 15_000, `stop took ${took} ms; one full wait for the ledger is 30 s`);
    assert.equal(readStop().file, "there");
    assert.equal(readStop().ledger, "not", "no line was written past the other process");
    assert.ok(fs.existsSync(lock), "and its lock is left alone");
    refusedByStop(cli(SEND));
  } finally {
    holder.kill("SIGKILL");
    await new Promise((resolve) => (holder.exitCode !== null || holder.signalCode !== null ? resolve() : holder.once("exit", resolve)));
    fs.rmSync(lock, { force: true });
  }
  // With the ledger free again the same command adds the line.
  assert.deepEqual(JSON.parse(cli(["stop", "--json"]).stdout).recorded_in, ["stop.json", "ledger.jsonl"]);
});

test("a damaged approvals.json: resume changes nothing, the stop stays on, and it names the file and what the owner has to do", () => {
  agent();
  assert.equal(cli(["stop"]).status, 0);
  const code = codeOf(cli(["resume"]));
  const good = fs.readFileSync(at("approvals.json"), "utf8");
  for (const [what, bytes] of [["cut short", good.slice(0, 20)], ["empty", ""], ["a list", "[]"], ["an entry that is no approval", '{"0a1b2c3d":null}']]) {
    fs.writeFileSync(at("approvals.json"), bytes);
    for (const args of [["resume"], ["resume", "--approve", code]]) {
      const r = cli(args);
      assert.equal(r.status, 1, `${what}: ${said(r)}`);
      assert.ok(r.stderr.includes(at("approvals.json")), `${what}: it names the file: ${said(r)}`);
      assert.match(r.stderr, /No command of this kit repairs that file\. The owner \(not the agent\) has to move it out of this folder, then run `resume` again\./);
      assert.match(r.stderr, /The kit is still stopped\./);
      assert.equal(codeOf(r), undefined);
    }
    assert.equal(fs.readFileSync(at("approvals.json"), "utf8"), bytes, `${what}: the file is not touched`);
    assert.deepEqual([readStop().stopped, readStop().file, readStop().ledger], [true, "there", "stopped"], what);
  }
  assert.equal(JSON.parse(cli(["resume", "--json"]).stdout).sato_agent.error.code, "stop_not_ended");
  refusedByStop(cli(SEND));
  // The step it names works, and the code from the file that was moved away does not.
  fs.renameSync(at("approvals.json"), `${at("approvals.json")}.moved`);
  assert.notEqual(cli(["resume", "--approve", code]).status, 0);
  assert.equal(readStop().stopped, true);
  resume();
  assert.equal(readStop().stopped, false);
});

test("a code the owner gave before the stop is refused while stopped and after resume, and the kit says why", async () => {
  agent({ chains: "base", perTx: "5", perDay: "20" });
  const { requestApproval, consumeApproval } = await import("../src/approvals.js");
  const intent = { cmd: "send", chain: "base", usd: 1, to: DEAD };
  const asked = await requestApproval(intent).catch((e) => e);
  const code = asked?.code ?? asked?.details?.code ?? codeOf({ stdout: "", stderr: JSON.stringify(asked) + String(asked?.message ?? asked) }) ?? fs.readFileSync(at("approvals.json"), "utf8").match(/"([0-9a-f]{8})"/)[1];
  assert.match(code, /^[0-9a-f]{8}$/);
  assert.equal(cli(["stop"]).status, 0);
  refusedByStop(cli([...SEND, "--approve", code]));
  resume();
  await assert.rejects(consumeApproval(code, intent), /from before the kit was stopped/);
  const next = await requestApproval(intent).catch((e) => e);
  assert.ok(next, "a new approval can be asked for");
});

test("stop works with no wallet, no limits, a bad policy, a damaged ledger, a frozen folder and a pause; resume says what remains", () => {
  freshHome();
  const none = cli(["stop"]);
  assert.equal(none.status, 0, said(none));
  assert.match(none.stdout, /no wallet in this folder/);
  assert.ok(readStop().stopped);

  agent();
  fs.writeFileSync(at("policy.json"), "{ not json");
  assert.equal(cli(["stop"]).status, 0);
  refusedByStop(cli(SEND));
  const frozen = cli(["resume"]);
  assert.match(frozen.stdout + frozen.stderr, /still frozen/, said(frozen));

  agent();
  const whole = fs.readFileSync(at("ledger.jsonl"), "utf8");
  fs.writeFileSync(at("ledger.jsonl"), whole.slice(0, -20) + "\n");
  const damaged = cli(["stop"]);
  assert.equal(damaged.status, 0, said(damaged));
  assert.equal(readStop().file, "there");
  refusedByStop(cli(SEND));
  assert.ok(I.inspect().problems.length, "the ledger is as damaged as before");

  agent();
  fs.appendFileSync(at("ledger.jsonl"), "{}\n");
  const did = cli(["repair"]);
  assert.equal(did.status, 0, said(did));
  assert.ok(I.inspect().paused, "paused for 24 hours after the repair");
  assert.equal(cli(["stop"]).status, 0);
  const { r } = resume();
  assert.match(r.stdout, /still paused: +until .*`resume` does not end a pause/s);
  assert.ok(I.inspect().paused, "resume did not end the pause");
});

test("unpause and repair do not end a stop, and say it is still on", () => {
  agent();
  fs.appendFileSync(at("ledger.jsonl"), "{}\n");
  assert.equal(cli(["stop"]).status, 0);
  assert.ok(I.inspect().problems.length, "a stop does not seal a ledger that somebody changed");
  const repaired = cli(["repair"]);
  assert.equal(repaired.status, 0, said(repaired));
  assert.match(repaired.stdout, /STILL STOPPED/);
  assert.ok(readStop().stopped);
  const un = cli(["unpause"]);
  const done = cli(["unpause", "--approve", codeOf(un)]);
  assert.equal(done.status, 0, said(done));
  assert.match(done.stdout, /STILL STOPPED/);
  assert.ok(readStop().stopped);
  refusedByStop(cli(SEND));
  resume();
  assert.equal(readStop().stopped, false);
});

test("restore into a stopped folder does not end the stop", () => {
  agent();
  const backup = JSON.stringify(backupKeys()); // a throwaway wallet made by this test
  freshHome();
  assert.equal(cli(["stop"]).status, 0);
  const r = cli(["restore"], { input: backup });
  assert.equal(r.status, 0, said(r));
  assert.match(r.stdout, /STILL STOPPED/);
  assert.ok(readStop().stopped);
  refusedByStop(cli(SEND));
});

test("one record deleted by hand: the other one still stops the folder", () => {
  agent();
  setStop();
  fs.unlinkSync(at("stop.json"));
  assert.deepEqual([readStop().file, readStop().ledger, readStop().stopped], ["absent", "stopped", true]);
  refusedByStop(cli(SEND));
  assert.match(cli(["status"]).stdout, /STOPPED/);
  resume();
  assert.equal(readStop().stopped, false);

  setStop();
  const keep = fs.readFileSync(at("ledger.jsonl"), "utf8").trim().split("\n");
  fs.writeFileSync(at("ledger.jsonl"), keep.slice(0, -1).join("\n") + "\n"); // the stop's own line
  assert.ok(readStop().stopped, "the file is still there");
  assert.ok(I.inspect().problems.length, "and a ledger with a line taken out is frozen");
});

test("anything with the stop's name stops the folder: a folder, a dangling link, an empty file; so does a way to it that cannot be read", () => {
  for (const put of [(p) => fs.mkdirSync(p), (p) => fs.symlinkSync("/nowhere/at/all", p), (p) => fs.writeFileSync(p, "")]) {
    agent();
    put(at("stop.json"));
    assert.ok(readStop().stopped);
    refusedByStop(cli(SEND));
    const again = cli(["stop"]);
    assert.equal(again.status, 0, said(again));
    assert.ok(readStop().stopped);
    const folder = fs.lstatSync(at("stop.json")).isDirectory();
    if (folder) {
      const r = cli(["resume"]);
      assert.equal(r.status, 1, said(r));
      assert.match(r.stderr, /is a folder.*still stopped/s);
      fs.rmdirSync(at("stop.json"));
    }
    resume();
    assert.equal(readStop().stopped, false, "and resume ends it");
  }
});

test("a folder that cannot be read counts as stopped, and stop does not claim that it was recorded", { skip: process.getuid?.() === 0 ? "root reads everything" : false }, () => {
  const home = agent();
  fs.chmodSync(dirname(home), 0o000);
  try {
    assert.equal(readStop().stopped, true);
    assert.equal(readStop().file, "unseen");
    assert.equal(stopRefusals()[0].rule, "kit_stopped");
    const r = cli(["stop"]);
    assert.equal(r.status, 1, said(r));
    assert.match(r.stderr, /NOT STOPPED for certain/);
    assert.doesNotMatch(r.stdout, /STOPPED/);
    assert.equal(cli(["resume"]).status, 1);
  } finally {
    fs.chmodSync(dirname(home), 0o700);
  }
  assert.equal(readStop().stopped, false, "nothing was recorded");
});

test("a stop from another process reaches a command that is already running, and still counts for it after resume", async () => {
  agent();
  assert.deepEqual(startUnderStop(), []);
  const spend = () => reserve(loadPolicy(), { kind: "send", chain: "base", asset: "USDC", usd: 1, to: DEAD });
  const kept = await spend(); // the same process could spend before
  record({ id: kept.id ?? kept, status: "signed", tx: "0x" + "ab".repeat(32) });
  assert.equal((await started(["stop"])).status, 0);
  await assert.rejects(spend, (e) => e.refusals?.some((x) => x.rule === "kit_stopped"));
  resume();
  await assert.rejects(spend, /the owner has resumed it since/);
  assert.equal(spentLast24h().usd, 1, "what was signed before the stop stays counted");
  assert.ok(entries().some((e) => e.status === "signed"), "and stays in the ledger for reconcile");
  forgetStart(); // a new command
  await spend();
});

test("two processes at once: several stops, and a stop against a resume, always end stopped", async () => {
  agent();
  const all = await Promise.all([1, 2, 3, 4].map(() => started(["stop"])));
  assert.deepEqual(all.map((r) => r.status), [0, 0, 0, 0], all.map(said).join("\n"));
  assert.ok(readStop().stopped);
  assert.deepEqual(I.inspect().problems, []);
  for (let i = 0; i < 4; i++) {
    const code = codeOf(cli(["resume"]));
    const [r, s] = await Promise.all([started(["resume", "--approve", code]), started(["stop"])]);
    assert.equal(s.status, 0, said(s));
    // Resume first, then stop: stopped again. Stop first: the approval no longer fits. Never "STOPPED" and running.
    assert.ok(readStop().stopped, `${said(r)}\n${said(s)}`);
    assert.deepEqual(I.inspect().problems, []);
  }
  assert.deepEqual(fs.readdirSync(process.env.SATO_AGENT_HOME).filter((f) => /\.tmp|\.lock/.test(f)), []);
});
