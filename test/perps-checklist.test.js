// `perps status` checklist: the four steps between "perps off" and a first order, each with its live state and the exact next
// command. A state the kit cannot read is "unknown" with the reason; the kit never fills in a market or a limit.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverTypedDataAddress } from "viem";
import { freshHome } from "./helpers.js";

freshHome();
const { setPolicy, RAISE_DELAY_MS, PERPS_SET_COMMAND } = await import("../src/policy.js");
const { initWallet } = await import("../src/wallet.js");
const { NeedsApproval } = await import("../src/errors.js");
const { hlClient } = await import("../src/perps/hl.js");
const { HL_BUILDER_TENTHS_BPS, percentToTenthsBps, userTypedData } = await import("../src/perps/signer.js");
const { perpsEnable, perpsStatus, perpsStatusLines, perpsChecklist, perpsChecklistLines } = await import("../src/perps/setup.js");

const ALL = { perps: "on", perpMarkets: "ETH,BTC", perpMaxOrder: "100", perpMaxDay: "300", perpMaxLeverage: "3", perpMaxOrdersPerDay: "10" };
const LATER = () => Date.now() + RAISE_DELAY_MS + 1000;

/** A Hyperliquid testnet in memory: legalCheck, maxBuilderFee, extraAgents, clearinghouseState; every /exchange write is accepted. */
function fakeHl({ legal = { ipAllowed: true, acceptedTerms: true, userAllowed: true }, fee = 0, value = "0.0", spot = [], spotRaw = undefined, valueRaw = undefined, down = new Set() } = {}) {
  const world = { legal, fee, value, spot, spotRaw, valueRaw, agents: [], down, info: [], exchange: [] };
  const answer = (x) => ({ ok: true, status: 200, text: async () => JSON.stringify(x) });
  world.fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith("/info")) {
      world.info.push(body.type);
      if (world.down.has(body.type)) throw new TypeError("fetch failed");
      if (body.type === "legalCheck") return answer(world.legal);
      if (body.type === "maxBuilderFee") return answer(world.fee);
      if (body.type === "extraAgents") return answer(world.agents);
      if (body.type === "clearinghouseState") return answer({ marginSummary: { accountValue: "valueRaw" in world && world.valueRaw !== undefined ? world.valueRaw : world.value, totalNtlPos: "0.0" }, withdrawable: world.value, assetPositions: [] });
      if (body.type === "spotClearinghouseState") return answer(world.spotRaw !== undefined ? world.spotRaw : { balances: world.spot });
      return answer(null);
    }
    const a = body.action;
    const signed = await recoverTypedDataAddress({ ...userTypedData(a.type, a), signature: `0x${BigInt(body.signature.r).toString(16).padStart(64, "0")}${BigInt(body.signature.s).toString(16).padStart(64, "0")}${body.signature.v.toString(16)}` });
    world.exchange.push({ action: a, signer: signed });
    if (a.type === "approveBuilderFee") world.fee = percentToTenthsBps(a.maxFeeRate);
    if (a.type === "approveAgent") {
      const [name, until] = a.agentName.split(" valid_until ");
      world.agents = [...world.agents.filter((x) => x.name !== name), { name, address: a.agentAddress.toLowerCase(), validUntil: Number(until) }];
    }
    return answer({ status: "ok", response: { type: "default" } });
  };
  world.hl = hlClient({ network: "testnet", fetchImpl: world.fetchImpl });
  return world;
}

const newHome = ({ policy = true } = {}) => {
  process.env.SATO_AGENT_HOME = join(mkdtempSync(join(tmpdir(), "sato-agent-checklist-")), "agent");
  initWallet();
  if (policy) {
    setPolicy({ chains: "base", perTx: "10", perDay: "20" });
    setPolicy(ALL);
  }
};

async function enableAll(world) {
  let approve = null;
  for (let i = 0; i < 6; i++) {
    try {
      return await perpsEnable({ network: "testnet", hl: world.hl, keyDays: "30", approve });
    } catch (e) {
      if (!(e instanceof NeedsApproval)) throw e;
      approve = e.approval.code;
    }
  }
  throw new Error("enable did not finish");
}

const stateOf = (s) => s.checklist.steps.map((x) => x.state);
const text = (s) => perpsStatusLines(s).join("\n");

// ---------- the pure checklist: each step ready / not ready / unknown ----------
const base = () => ({
  perps: "on",
  pending: [],
  set_up: true,
  account: "0x1111111111111111111111111111111111111111",
  limits: { perp_markets: ["BTC"] },
  legal_check: { status: "allowed" },
  max_builder_fee: { tenths_bps: HL_BUILDER_TENTHS_BPS, rate: "0.05%" },
  trading_key: { address: "0x2222222222222222222222222222222222222222", expired: false, approved: true },
  perps_file: null,
  funding: { status: "funded", account_value: 25 },
});

test("step 1: ready only when perps are on and a market is picked; otherwise the policy set line, with placeholders", () => {
  const ready = perpsChecklist(base()).steps[0];
  assert.equal(ready.state, "ready");
  assert.equal(ready.next, null);
  for (const [name, patch, want] of [
    ["off", { perps: "off" }, /perps are off/],
    ["on, no market picked", { limits: { perp_markets: [] } }, /no market is picked/],
    ["limits unreadable", { limits: null }, /no market is picked/],
  ]) {
    const s = perpsChecklist({ ...base(), ...patch }).steps[0];
    assert.equal(s.state, "not_ready", name);
    assert.match(s.detail, want, name);
    assert.equal(s.next, PERPS_SET_COMMAND, name);
  }
  const waiting = perpsChecklist({ ...base(), perps: "waiting", pending: [{ part: "perps", effective_at: "2026-12-21T10:00:00.000Z" }] }).steps[0];
  assert.equal(waiting.state, "not_ready");
  assert.match(waiting.detail, /waits 24 hours \(perps from 2026-12-21/);
  assert.equal(waiting.next, null, "nothing to run while the 24 hours pass");
});

test("step 2: the builder fee is ready at Sato Hub's rate, not ready at 0% or below it, unknown when Hyperliquid cannot be read or was never asked", () => {
  const two = (patch) => perpsChecklist({ ...base(), ...patch }).steps[1];
  assert.equal(two({}).state, "ready");
  assert.equal(two({ max_builder_fee: { tenths_bps: HL_BUILDER_TENTHS_BPS + 20, rate: "0.07%" } }).state, "ready", "a higher approval still covers Sato Hub's rate");
  const zero = two({ max_builder_fee: { tenths_bps: 0, rate: "0%" } });
  assert.equal(zero.state, "not_ready");
  assert.match(zero.detail, /not approved \(0%\)/);
  assert.match(zero.next, /^sato-agent perps enable --key-days <1-180>$/);
  const below = two({ max_builder_fee: { tenths_bps: HL_BUILDER_TENTHS_BPS - 1, rate: "0.04%" } });
  assert.equal(below.state, "not_ready");
  assert.match(below.detail, /approved only up to 0\.04%/);
  const unread = two({ max_builder_fee: null });
  assert.equal(unread.state, "unknown");
  assert.match(unread.detail, /could not be read just now/);
  const never = two({ set_up: false, max_builder_fee: null });
  assert.equal(never.state, "unknown");
  assert.match(never.detail, /Hyperliquid was not asked/);
});

test("step 3: funded is ready, an empty account says whom to fund, an unreadable one is unknown, and Hyperliquid's no is never worked around", () => {
  const three = (patch) => perpsChecklist({ ...base(), ...patch }).steps[2];
  assert.equal(three({}).state, "ready");
  assert.match(three({}).detail, /perps account value \$25/);
  const empty = three({ funding: { status: "empty", account_value: 0 } });
  assert.equal(empty.state, "not_ready");
  assert.match(empty.next, /^fund 0x1111111111111111111111111111111111111111 on Hyperliquid \(this wallet's own address, never the trading key's\)$/);
  const unread = three({ funding: { status: "unknown", reason: "perps_unreadable" } });
  assert.equal(unread.state, "unknown");
  assert.match(unread.detail, /clearinghouseState\) could not be read just now/);
  assert.equal(unread.next, null, "an unreadable account is never told to deposit");
  const spotHeld = three({ funding: { status: "unknown", reason: "spot_holds", account_value: 0, spot: [{ coin: "USDC", total: 12.5 }] } });
  assert.equal(spotHeld.state, "unknown");
  assert.match(spotHeld.detail, /perps account value \$0, but Hyperliquid spot holds USDC 12\.5/);
  assert.match(spotHeld.detail, /unified or portfolio-margin account that spot balance is the collateral/);
  assert.equal(spotHeld.next, null, "funds on Hyperliquid are never told to fund again");
  const spotUnread = three({ funding: { status: "unknown", reason: "spot_unreadable", account_value: 0 } });
  assert.equal(spotUnread.state, "unknown");
  assert.match(spotUnread.detail, /spotClearinghouseState\) could not be read just now/);
  assert.equal(spotUnread.next, null);
  assert.match(empty.detail, /perps account value \$0 and no spot balance/);
  // Hyperliquid restricts the wallet: Hyperliquid decides, and NO step offers a command that would go on. Perps off, fee not
  // approved and nothing funded: the worst case for a command leaking out.
  for (const patch of [{ perps: "off", limits: null }, { perps: "on", limits: { perp_markets: [] } }]) {
    const restricted = perpsChecklist({ ...base(), ...patch, legal_check: { status: "restricted", userAllowed: true, restrictions: "a" }, max_builder_fee: { tenths_bps: 0, rate: "0%" }, funding: { status: "not read" } });
    assert.deepEqual(restricted.steps.map((x) => x.next), [null, null, null, null], JSON.stringify(patch));
    assert.equal(restricted.steps[0].state, "not_ready");
    assert.match(restricted.steps[0].detail, /Hyperliquid decides/);
    assert.equal(restricted.steps[2].state, "not_ready");
    assert.match(restricted.steps[2].detail, /Hyperliquid decides/);
    assert.equal(restricted.ready, false);
  }
  // No sealed wallet: Hyperliquid was not asked, and the reason says so (not "could not be read").
  const noWallet = perpsChecklist({ ...base(), account: null, max_builder_fee: null, legal_check: { status: "not read (no sealed wallet)" }, funding: { status: "not read" } });
  for (const i of [1, 2]) {
    assert.equal(noWallet.steps[i].state, "unknown");
    assert.match(noWallet.steps[i].detail, /no sealed wallet on this computer, so Hyperliquid was not asked/);
    assert.doesNotMatch(noWallet.steps[i].detail, /could not be read/);
  }
  // legalCheck could not be asked: unknown, with the reason.
  const down = three({ legal_check: { status: "unavailable" }, funding: { status: "not read" } });
  assert.equal(down.state, "unknown");
  assert.match(down.detail, /legalCheck is unavailable/);
  // The same gate as the fund-this-address line: no usable key, or a perps.json that does not match its seal.
  assert.match(three({ trading_key: null, funding: { status: "not read" } }).detail, /no trading key yet/);
  assert.match(three({ trading_key: { approved: true, expired: true }, funding: { status: "not read" } }).detail, /expired/);
  assert.match(three({ trading_key: { approved: false, expired: false }, funding: { status: "not read" } }).detail, /not approved yet/);
  assert.match(three({ perps_file: { problem: "perps_tampered", detail: "x" }, funding: { status: "not read" } }).detail, /does not match its seal/);
  assert.equal(three({ set_up: false, funding: { status: "not read" } }).state, "unknown");
});

test("step 4: ready only when steps 1 to 3 are; the market is the owner's first pick, side, size and leverage stay placeholders", () => {
  const ok = perpsChecklist({ ...base(), limits: { perp_markets: ["ETH", "BTC"] } });
  assert.equal(ok.ready, true);
  assert.equal(ok.steps[3].state, "ready");
  assert.equal(ok.steps[3].next, "sato-agent perps open --market ETH --side <buy|sell> --size <coin units> --leverage <n>");
  assert.deepEqual(perpsChecklistLines(ok), [`ready to trade: ${ok.steps[3].next}`]);
  const blocked = perpsChecklist({ ...base(), funding: { status: "empty", account_value: 0 } }).steps[3];
  assert.equal(blocked.state, "not_ready");
  assert.match(blocked.detail, /after step 3/);
  const unknown = perpsChecklist({ ...base(), funding: { status: "unknown" } }).steps[3];
  assert.equal(unknown.state, "unknown");
  assert.match(unknown.detail, /after step 3 \(its state is unknown\)/);
  const none = perpsChecklist({ ...base(), perps: "off", limits: { perp_markets: [] } }).steps[3];
  assert.match(none.next, /--market <a picked market> /, "no market picked: a placeholder, never one the kit chose");
});

test("the kit never fills in a market or a limit: with nothing picked the checklist holds placeholders only", async () => {
  newHome({ policy: false });
  const s = await perpsStatus({ network: "testnet", hl: fakeHl().hl });
  assert.equal(s.perps, "off");
  const all = JSON.stringify(s.checklist) + text(s);
  assert.ok(all.includes(PERPS_SET_COMMAND));
  assert.match(PERPS_SET_COMMAND, /--perp-markets <BTC,ETH,\.\.\.> --perp-max-order <usd\|none> --perp-max-day <usd\|none> --perp-max-leverage <n> --perp-max-orders-per-day <n\|none>$/);
  assert.match(s.checklist.steps[3].next, /--market <a picked market> --side <buy\|sell> --size <coin units> --leverage <n>$/);
  assert.equal(s.limits, null, "no limits were written by looking at status");
  // With markets picked, only the owner's pick appears (never BTC for an owner who picked SOL).
  newHome({ policy: false });
  setPolicy({ chains: "base", perTx: "10", perDay: "20" });
  setPolicy({ ...ALL, perpMarkets: "SOL" });
  const w = fakeHl({ fee: HL_BUILDER_TENTHS_BPS, value: "10.0" });
  await enableAll(w);
  const picked = await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() });
  assert.deepEqual(picked.limits.perp_markets, ["SOL"]);
  assert.match(picked.checklist.steps[3].next, /--market SOL /);
  assert.doesNotMatch(JSON.stringify(picked.checklist), /\bBTC\b|\bETH\b/);
});

// ---------- through `perps status` against a mocked Hyperliquid ----------
test("never set up: step 1 not ready with the set line, steps 2 and 3 unknown with the reason, and Hyperliquid is asked nothing", async () => {
  newHome({ policy: false });
  const w = fakeHl();
  const s = await perpsStatus({ network: "testnet", hl: w.hl });
  assert.deepEqual(w.info, []);
  assert.deepEqual(stateOf(s), ["not_ready", "unknown", "unknown", "not_ready"]);
  assert.equal(s.checklist.ready, false);
  assert.match(text(s), /perps are not ready to trade yet:/);
  assert.match(text(s), /1\. perps on and markets picked: not ready, perps are off\n {5}next: sato-agent policy set --perps on/);
  assert.match(text(s), /2\. Sato Hub's builder fee approved on Hyperliquid: unknown, not read: perps are not set up on this computer/);
});

test("set up, perps on, fee approved, account empty: only funding is left; then funded, ready, and the open command appears", async () => {
  newHome();
  const w = fakeHl();
  const enabled = await enableAll(w);
  // Still inside the 24-hour wait: step 1 not ready, steps 2 and 3 read live.
  const waiting = await perpsStatus({ network: "testnet", hl: w.hl });
  assert.equal(waiting.perps, "waiting");
  assert.deepEqual(stateOf(waiting), ["not_ready", "ready", "not_ready", "not_ready"]);
  // Perps on, account empty.
  const empty = await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() });
  assert.deepEqual(stateOf(empty), ["ready", "ready", "not_ready", "not_ready"]);
  assert.equal(empty.funding.status, "empty");
  assert.match(text(empty), new RegExp(`3\\. the Hyperliquid account funded: not ready, perps account value \\$0 and no spot balance on Hyperliquid\\n {5}next: fund ${enabled.account} on Hyperliquid`));
  assert.match(text(empty), /4\. ready to open: not ready, after step 3\n {5}next: sato-agent perps open --market BTC --side/); // the policy keeps markets sorted: the first one is BTC
  // Funded: every step ready.
  w.value = "125.5";
  const funded = await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() });
  assert.deepEqual(stateOf(funded), ["ready", "ready", "ready", "ready"]);
  assert.equal(funded.checklist.ready, true);
  assert.ok(text(funded).includes("ready to trade: sato-agent perps open --market BTC --side <buy|sell> --size <coin units> --leverage <n>"));
  assert.doesNotMatch(text(funded), /not ready to trade yet/);
  // The account state cannot be read: unknown with the reason, never a guess.
  w.down.add("clearinghouseState");
  const unread = await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() });
  assert.deepEqual(stateOf(unread), ["ready", "ready", "unknown", "unknown"]);
  assert.match(unread.checklist.steps[2].detail, /clearinghouseState\) could not be read just now/);
  assert.equal(unread.checklist.steps[2].next, null);
});

test("step 3 reads spot too: spot funds with perps 0 are unknown (never \"fund this\"); both 0 is empty; a spot read that fails or is unreadable is unknown", async () => {
  newHome();
  const w = fakeHl({ fee: HL_BUILDER_TENTHS_BPS });
  await enableAll(w);
  const read = async () => {
    const s = await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() });
    return { s, three: s.checklist.steps[2] };
  };
  // Spot USDC funded, perps 0 (a unified or portfolio-margin account reports everything in spot).
  w.spot = [{ coin: "USDC", token: 0, total: "250.0", hold: "0.0" }, { coin: "HYPE", token: 150, total: "0.0", hold: "0.0" }];
  let { s, three } = await read();
  assert.ok(w.info.includes("spotClearinghouseState"), "spot is read through the same client");
  assert.equal(s.funding.status, "unknown");
  assert.equal(three.state, "unknown");
  assert.match(three.detail, /perps account value \$0, but Hyperliquid spot holds USDC 250/);
  assert.doesNotMatch(three.detail, /HYPE/, "a zero balance is not listed");
  assert.equal(three.next, null);
  assert.doesNotMatch(JSON.stringify(s.checklist), /"next":"fund /, "no deposit command while funds sit in spot");
  assert.deepEqual(stateOf(s), ["ready", "ready", "unknown", "unknown"]);
  // Both 0 (and no balances at all): empty, with the fund command.
  w.spot = [{ coin: "USDC", token: 0, total: "0.0", hold: "0.0" }];
  ({ s, three } = await read());
  assert.equal(s.funding.status, "empty");
  assert.equal(three.state, "not_ready");
  assert.match(three.next, /^fund 0x/);
  w.spot = [];
  ({ s, three } = await read());
  assert.equal(s.funding.status, "empty");
  // The spot read fails: unknown, with the reason, and no fund command.
  w.down.add("spotClearinghouseState");
  ({ s, three } = await read());
  assert.equal(three.state, "unknown");
  assert.match(three.detail, /spotClearinghouseState\) could not be read just now/);
  assert.equal(three.next, null);
  w.down.delete("spotClearinghouseState");
  // A spot answer in a shape the kit cannot read, or a balance it cannot parse, is unknown, never "no funds".
  for (const raw of [null, {}, { balances: "x" }, { balances: [{ coin: "USDC", total: null }] }, { balances: [{ coin: "USDC", total: "" }] }, { balances: [{ total: "5" }] }]) {
    w.spotRaw = raw;
    ({ s, three } = await read());
    assert.equal(three.state, "unknown", JSON.stringify(raw));
    assert.equal(three.next, null, JSON.stringify(raw));
  }
  w.spotRaw = undefined;
  // Perps funded: funded whatever spot holds, and spot is not even asked.
  w.value = "40.25";
  w.info.length = 0;
  ({ s, three } = await read());
  assert.equal(three.state, "ready");
  assert.ok(!w.info.includes("spotClearinghouseState"));
});

test("an amount that is null, empty, an array, text or negative is unknown, never $0", async () => {
  newHome();
  const w = fakeHl({ fee: HL_BUILDER_TENTHS_BPS });
  await enableAll(w);
  for (const raw of [null, "", [], {}, "abc", "-5", "1e3", Number.NaN, true]) {
    w.valueRaw = raw;
    const s = await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() });
    assert.equal(s.funding.status, "unknown", JSON.stringify(raw));
    assert.equal(s.funding.reason, "perps_unreadable", JSON.stringify(raw));
    assert.equal(s.checklist.steps[2].state, "unknown", JSON.stringify(raw));
    assert.equal(s.checklist.steps[2].next, null);
  }
  w.valueRaw = undefined;
  w.value = "12";
  assert.equal((await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() })).funding.status, "funded");
});

test("the builder fee read live: revoked (0%) is not ready, unreadable is unknown", async () => {
  newHome();
  const w = fakeHl({ value: "50.0" });
  await enableAll(w);
  w.fee = 0;
  const revoked = await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() });
  assert.deepEqual(stateOf(revoked), ["ready", "not_ready", "ready", "not_ready"]);
  assert.match(revoked.checklist.steps[1].detail, /not approved \(0%\)/);
  assert.equal(revoked.checklist.steps[1].next, "sato-agent perps enable --key-days <1-180>");
  w.down.add("maxBuilderFee");
  const unread = await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() });
  assert.deepEqual(stateOf(unread), ["ready", "unknown", "ready", "unknown"]);
  assert.equal(unread.max_builder_fee, null);
});

test("Hyperliquid restricts the wallet: Hyperliquid decides, the account is not read further, and no step offers a command to go on", async () => {
  newHome();
  const w = fakeHl({ value: "50.0" });
  await enableAll(w);
  w.legal = { acceptedTerms: false, userAllowed: true, restrictions: "a" };
  w.info.length = 0;
  const s = await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() });
  assert.ok(!w.info.includes("clearinghouseState") && !w.info.includes("spotClearinghouseState"), "no balance read for a restricted wallet");
  assert.equal(s.funding.status, "not read");
  assert.equal(s.checklist.steps[2].state, "not_ready");
  assert.match(text(s), /does not allow this wallet \(Hyperliquid decides\)/);
  assert.deepEqual(s.checklist.steps.map((x) => x.next), [null, null, null, null]);
  assert.doesNotMatch(text(s), /fund this address on Hyperliquid/);
  // legalCheck cannot be asked: unknown, balance not read either.
  w.legal = { ipAllowed: true, acceptedTerms: true, userAllowed: true };
  w.down.add("legalCheck");
  w.info.length = 0;
  const down = await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() });
  assert.ok(!w.info.includes("clearinghouseState") && !w.info.includes("spotClearinghouseState"));
  assert.equal(down.checklist.steps[2].state, "unknown");
  assert.match(down.checklist.steps[2].detail, /legalCheck is unavailable/);
});

test("status stays read-only and the JSON only grows: every earlier field is still there, plus checklist and funding", async () => {
  newHome();
  const w = fakeHl({ value: "10.0" });
  await enableAll(w);
  const writes = w.exchange.length;
  const s = await perpsStatus({ network: "testnet", hl: w.hl, now: LATER() });
  assert.equal(w.exchange.length, writes, "nothing was signed or sent");
  for (const k of ["network", "mainnet_writes", "set_up", "account", "perps", "limits", "pending", "jurisdiction", "legal_check", "max_builder_fee", "builder", "trading_key", "retired_keys", "perps_file"]) assert.ok(k in s, k);
  assert.equal(s.checklist.steps.length, 4);
  assert.deepEqual(s.checklist.steps.map((x) => x.n), [1, 2, 3, 4]);
  for (const x of s.checklist.steps) assert.deepEqual(Object.keys(x), ["n", "id", "title", "state", "detail", "next"]);
  const BANNED = /\breturns?\b|P&L|\bPnL\b|win rate|strateg|\bsignals?\b|\bsafe(ly|ty)?\b|\bsecur(e|ed|ity|ely)\b|guarantee|risk-free/i;
  for (const st of [s, await perpsStatus({ network: "testnet", hl: fakeHl().hl })]) assert.doesNotMatch(perpsChecklistLines(st.checklist).join("\n"), BANNED);
});
