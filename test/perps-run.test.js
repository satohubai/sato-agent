// Perps trade loop (slice 5): `perps open | close | close-all | orders | positions` against a mocked Hyperliquid and a mocked
// Sato Hub (no network). Venue answers are shaped on the real testnet answers of 2026-12-08/09 (hl-testnet-run-2026-12-08.md):
// the order "filled" status, clearinghouseState with an isolated position, legalCheck with restrictions "a", maxBuilderFee 50.
// Covers every opening refusal of spec §2b, plan verification, account leverage, the unknown-outcome path (orderStatus by cloid,
// Pending, never a retry), closing with Sato Hub down and limits used up, one action at a time, the ledger lines, the receipt
// shape, mainnet following HL_MAINNET_ENABLED (on since v0.6.5; never the real network), and the revoke ordering fix.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { recoverTypedDataAddress } from "viem";
import { NOTHING_HAPPENED, freshHome, jsonOf, raisesTakeEffect, writeOldPolicy } from "./helpers.js";
import { JWKS, signHub } from "./purchase-helpers.js";
import { cliSource } from "./cli-source.js";

freshHome();
const { setPolicy, loadPolicy } = await import("../src/policy.js");
const { initWallet, loadWallet } = await import("../src/wallet.js");
const { paths, withLock } = await import("../src/store.js");
const { NeedsApproval, Pending, Refused } = await import("../src/errors.js");
const { hlClient, HlHttpError, HlUnknownOutcome, HL_API } = await import("../src/perps/hl.js");
const { HL_BUILDER_ADDRESS, HL_MAINNET_ENABLED, actionHash, l1TypedData, userTypedData, percentToTenthsBps } = await import("../src/perps/signer.js");
const { perpsEnable, perpsRevoke, PERPS_HELP, PERPS_RISK, perpFeeSentence } = await import("../src/perps/setup.js");
const run = await import("../src/perps/run.js");
const { perpsOpen, perpsClose, perpsOrders, perpsPositions, perpsOpenLines, perpsCloseLines, perpsOrdersLines, perpsPositionsLines, resolvePending, perpReceiptBody } = run;
const { perpTotals, record, spentLast24h } = await import("../src/ledger.js");
const { verifyHubSignature, pinnedFromJwks } = await import("../src/hub-signature.js");
const { repair } = await import("../src/integrity.js");

const DAY = 24 * 60 * 60 * 1000;
const ORIGIN = "http://hub.test";
const ALL = { perps: "on", perpMarkets: "BTC,ETH,OLD,XYZ", perpMaxOrder: "100", perpMaxDay: "300", perpMaxLeverage: "3", perpMaxOrdersPerDay: "10" };
// Testnet's universe order (BTC is asset 3 there), plus a delisted market. ETH allows only 2x here, for the market-max case.
const META = { universe: [{ name: "SOL", szDecimals: 2, maxLeverage: 20 }, { name: "APT", szDecimals: 2, maxLeverage: 10 }, { name: "ATOM", szDecimals: 2, maxLeverage: 5 }, { name: "BTC", szDecimals: 5, maxLeverage: 40 }, { name: "ETH", szDecimals: 4, maxLeverage: 2 }, { name: "OLD", szDecimals: 2, maxLeverage: 3, isDelisted: true }] };
const MIDS = { BTC: "48200.5", ETH: "3000.0", SOL: "150.0", "@1": "1.0" };
const sig = (s) => `0x${BigInt(s.r).toString(16).padStart(64, "0")}${BigInt(s.s).toString(16).padStart(64, "0")}${s.v.toString(16)}`;
const L1_TYPES = ["order", "cancel", "cancelByCloid", "updateLeverage", "scheduleCancel"];

/** One in-memory Hyperliquid testnet + Sato Hub. Every /exchange body is kept with the address that signed it. */
function makeWorld(o = {}) {
  const w = {
    legal: o.legal ?? { ipAllowed: true, acceptedTerms: true, userAllowed: true },
    fee: o.fee ?? 0,
    agents: [],
    meta: o.meta ?? META,
    mids: o.mids ?? MIDS,
    account: o.account ?? "150.0",
    positions: [],
    openOrders: [],
    orderMode: "fill", // fill | error | err | unknown
    orderStatus: {}, // cloid -> answer
    down: new Set(),
    exchange: [],
    info: [],
    hub: { down: false, status: 200, mutate: null, signedAt: null, paused: false, receiptDown: false, unsigned: false },
    plans: [],
    receipts: [],
  };
  const answer = (x, status = 200) => ({ ok: status < 300, status, text: async () => JSON.stringify(x) });
  const state = () => {
    const ntl = w.positions.reduce((s, p) => s + Math.abs(Number(p.positionValue)), 0);
    return { marginSummary: { accountValue: w.account, totalNtlPos: String(ntl), totalRawUsd: w.account, totalMarginUsed: "0.0" }, crossMarginSummary: {}, withdrawable: w.account, assetPositions: w.positions.map((position) => ({ type: "oneWay", position })), time: Date.now() };
  };
  w.fetchImpl = async (url, init) => {
    assert.ok(String(url).startsWith("https://api.hyperliquid-testnet.xyz/"), `testnet only: ${url}`);
    const body = JSON.parse(init.body);
    if (String(url).endsWith("/info")) {
      w.info.push(body.type);
      if (w.down.has(body.type) || w.down.has("all")) throw new TypeError("fetch failed");
      const map = { legalCheck: w.legal, maxBuilderFee: w.fee, extraAgents: w.agents, meta: w.meta, allMids: w.mids, clearinghouseState: state(), openOrders: w.openOrders, orderStatus: w.orderStatus[body.oid] ?? { status: "unknownOid" } };
      return answer(Object.hasOwn(map, body.type) ? map[body.type] : null);
    }
    if (w.down.has("exchange") || w.down.has("all")) throw new TypeError("fetch failed");
    const a = body.action;
    const typed = L1_TYPES.includes(a.type) ? l1TypedData(actionHash(a, body.nonce, { expiresAfter: body.expiresAfter ?? null }), false) : userTypedData(a.type, a);
    const signer = (await recoverTypedDataAddress({ ...typed, signature: sig(body.signature) })).toLowerCase();
    w.exchange.push({ action: a, signer, nonce: body.nonce, expiresAfter: body.expiresAfter });
    if (a.type === "approveBuilderFee") w.fee = percentToTenthsBps(a.maxFeeRate);
    if (a.type === "approveAgent") {
      const [name, until] = a.agentName.split(" valid_until ");
      w.agents = [...w.agents.filter((x) => x.name !== name), { name, address: a.agentAddress.toLowerCase(), validUntil: Number(until) }];
    }
    if (a.type === "updateLeverage" && w.leverageMode === "err") return answer({ status: "err", response: "Leverage refused for the test." });
    if (a.type === "updateLeverage" && w.leverageMode === "lost") throw new TypeError("fetch failed");
    if (a.type === "cancel") {
      w.openOrders = w.openOrders.filter((x) => !a.cancels.some((c) => c.o === x.oid));
      return answer({ status: "ok", response: { type: "cancel", data: { statuses: a.cancels.map(() => "success") } } });
    }
    if (a.type === "order") {
      const ord = a.orders[0];
      const coin = w.meta.universe[ord.a].name;
      const mode = w.orderModeFor?.[coin] ?? w.orderMode; // per market, for close-all
      if (mode === "unknown") throw new TypeError("fetch failed"); // left this machine, answer lost
      if (mode === "err") return answer({ status: "err", response: "Builder fee has not been approved." });
      if (mode === "error") return answer({ status: "ok", response: { type: "order", data: { statuses: [{ error: "Order could not immediately match against any resting orders." }] } } });
      const px = Number(w.mids[coin]);
      const signed = (ord.b ? 1 : -1) * Number(ord.s);
      const pos = w.positions.find((p) => p.coin === coin);
      if (ord.r) w.positions = w.positions.filter((p) => p.coin !== coin);
      else if (pos) pos.szi = String(Number(pos.szi) + signed);
      else w.positions.push({ coin, szi: String(signed), leverage: { type: "isolated", value: 2 }, entryPx: String(px), positionValue: String(Math.abs(signed) * px), liquidationPx: "24489.4972875226", marginUsed: "10.118481", maxLeverage: 40 });
      return answer({ status: "ok", response: { type: "order", data: { statuses: [{ filled: { totalSz: ord.s, avgPx: String(px), oid: 66787069593 + w.exchange.length, cloid: ord.c } }] } } });
    }
    return answer({ status: "ok", response: { type: "default" } });
  };
  w.hl = hlClient({ network: "testnet", fetchImpl: w.fetchImpl });
  // Sato Hub: GET /api/route/perp (a signed plan, like lib/perps/plan.ts builds) and POST /api/route/receipt.
  w.hubFetch = async (url, init = {}) => {
    const u = new URL(url);
    assert.equal(u.origin, ORIGIN);
    if (w.hub.down) throw new TypeError("fetch failed");
    if (u.pathname === "/api/route/receipt") {
      if (w.hub.receiptDown) throw new TypeError("fetch failed");
      assert.equal(init.headers["x-sato-kit-contract"], "1");
      w.receipts.push(JSON.parse(init.body));
      return { status: 204, text: async () => "" };
    }
    assert.equal(u.pathname, "/api/route/perp");
    const q = Object.fromEntries(u.searchParams);
    w.plans.push({ q, ua: init.headers["user-agent"], contract: init.headers["x-sato-kit-contract"] });
    if (w.hub.status !== 200) return { status: w.hub.status, text: async () => JSON.stringify({ error: "kit_only", rule: "PERP-KIT-ONLY", message: "Perps are available through the Sato Agent kit only for now." }) };
    const i = w.meta.universe.findIndex((x) => x.name === q.market);
    const m = w.meta.universe[i];
    const b = { address: HL_BUILDER_ADDRESS, address_in_action: HL_BUILDER_ADDRESS.toLowerCase(), fee_bps: 5, fee_tenths_bps: 50, max_fee_rate: "0.05%", venue_cap_bps: 10, sentence: "fee" };
    let body = w.hub.paused
      ? { schema: "sato.perp.plan.v1", kind: "perp-plan", mode: "build", venue: "hyperliquid", network: "testnet", dex: "main", route_id: null, market: null, order: null, builder: b, unsigned_actions: null, withheld: { reason: "Sato Hub has paused new transactions for now.", rule: "P0" } }
      : {
          schema: "sato.perp.plan.v1",
          kind: "perp-plan",
          mode: "build",
          venue: "hyperliquid",
          network: "testnet",
          dex: "main",
          source: "venue-observed",
          route_id: "rt_perp_test_1",
          market: { coin: m.name, asset_index: i, sz_decimals: m.szDecimals, max_leverage: m.maxLeverage, margin_mode: null },
          mid: Number(w.mids[m.name]),
          order: { side: q.side, reduce_only: false, size: run.roundSz(Number(q.size), m.szDecimals), est_notional_usd: 1, limit_px: "48683", tif: "Ioc", slippage_bps: Number(q.slippage_bps), slippage_bps_source: "requested" },
          leverage: { requested: Number(q.leverage), applied: true, max: m.maxLeverage, margin_mode: "isolated", margin_mode_source: "requested" },
          builder: b,
          approval: { approved: true },
          unsigned_actions: [
            { purpose: "set_leverage", action: { type: "updateLeverage", asset: i, isCross: false, leverage: Number(q.leverage) } },
            { purpose: "order", action: { type: "order", orders: [{ a: i, b: q.side === "buy", p: "48683", s: run.roundSz(Number(q.size), m.szDecimals), r: false, t: { limit: { tif: "Ioc" } } }], grouping: "na", builder: { b: HL_BUILDER_ADDRESS.toLowerCase(), f: 50 } } },
          ],
          withheld: null,
          risk: "A perpetual position can be liquidated.",
        };
    if (w.hub.mutate) body = w.hub.mutate(body) ?? body;
    let signed = w.hub.unsigned ? body : signHub(body, w.hub.signedAtFn?.() ?? w.hub.signedAt ?? new Date().toISOString());
    if (w.hub.tamper) signed = w.hub.tamper(signed);
    return { status: 200, text: async () => JSON.stringify(signed) };
  };
  w.deps = { network: "testnet", hl: w.hl, fetchImpl: w.hubFetch, origin: ORIGIN, verifySignature: (b, opts) => verifyHubSignature(b, { ...opts, jwks: JWKS, pinned: pinnedFromJwks(JWKS) }) };
  return w;
}

const newHome = ({ slippage = "100" } = {}) => {
  process.env.SATO_AGENT_HOME = join(mkdtempSync(join(tmpdir(), "sato-agent-perps-run-")), "agent");
  initWallet();
  setPolicy({ chains: "base", perTx: "10", perDay: "20", ...(slippage ? { swapSlippageBps: slippage } : {}) });
  setPolicy(ALL);
  return loadWallet().evm.address.toLowerCase();
};

/** `perps enable` as the owner runs it (each exit 5 answered with its code), stopping before `stopAt` if given. */
async function enable(w, { stopAt = null } = {}) {
  let approve = null;
  for (let i = 0; i < 6; i++) {
    try {
      return await perpsEnable({ network: "testnet", hl: w.hl, keyDays: "30", approve });
    } catch (e) {
      if (!(e instanceof NeedsApproval)) throw e;
      if (e.intent.step === stopAt) return null;
      approve = e.approval.code;
    }
  }
  throw new Error("enable did not finish");
}

/** A folder ready to trade: limits in force, jurisdiction confirmed, the fee approved, a trading key. */
async function ready(o = {}) {
  const main = newHome(o);
  const w = makeWorld(o);
  await enable(w);
  raisesTakeEffect();
  w.exchange.length = 0;
  w.info.length = 0;
  return { w, main };
}

const BUY = { market: "BTC", side: "buy", size: "0.002", leverage: "2" };
const rules = (fn) => fn().then(() => null, (e) => e.refusals?.map((r) => r.rule).join(",") ?? `${e.constructor.name}: ${e.message}`);
const perpLines = () => readFileSync(paths.ledger(), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.kind === "perp");
const orders = (w) => w.exchange.filter((x) => x.action.type === "order");

test("open: plan → verify → reserve → sign (trading key) → send → record; cloid, builder f=50, expiresAfter ≤ 60 s; receipt reported", async () => {
  const { w, main } = await ready();
  const agent = JSON.parse(readFileSync(paths.perps(), "utf8")).networks.testnet.agent.address.toLowerCase();
  const r = await perpsOpen(BUY, {}, w.deps);
  assert.equal(r.outcome, "filled");
  assert.equal(r.size, "0.002");
  assert.equal(r.limit_px, "48682"); // 100 bps over the kit's own mid 48200.5, rounded toward the mid
  assert.match(r.cloid, /^0x[0-9a-f]{32}$/);
  // The plan request: the kit's own user-agent (kit only), the build, isolated, the owner's band, the wallet (not the key).
  assert.equal(w.plans.length, 1);
  assert.match(w.plans[0].ua, /^sato-agent\/\d+\.\d+\.\d+$/);
  assert.equal(w.plans[0].contract, "1");
  assert.deepEqual({ ...w.plans[0].q, user: w.plans[0].q.user.toLowerCase() }, { market: "BTC", side: "buy", size: "0.002", leverage: "2", user: main, margin_mode: "isolated", reduce_only: "false", slippage_bps: "100", mode: "build" });
  // Signed by the TRADING key, leverage (isolated) first, then one IOC order with the builder field and the cloid.
  assert.deepEqual(w.exchange.map((x) => x.action.type), ["updateLeverage", "order"]);
  for (const x of w.exchange) {
    assert.equal(x.signer, agent);
    assert.ok(x.expiresAfter > x.nonce && x.expiresAfter <= x.nonce + 60_000, "expiresAfter at most 60 s past the nonce");
  }
  assert.deepEqual(w.exchange[0].action, { type: "updateLeverage", asset: 3, isCross: false, leverage: 2 });
  const o = orders(w)[0].action;
  assert.deepEqual(o.builder, { b: HL_BUILDER_ADDRESS.toLowerCase(), f: 50 });
  assert.deepEqual(o.orders[0], { a: 3, b: true, p: "48682", s: "0.002", r: false, t: { limit: { tif: "Ioc" } }, c: r.cloid });
  // Ledger: reserved (with the fee rate, notional, cloid, route id), signed, filled (oid, filled size, notional opened).
  const lines = perpLines();
  assert.deepEqual(lines.map((l) => l.status), ["reserved", "signed", "filled"]);
  assert.ok(lines.every((l) => l.id === lines[0].id));
  assert.equal(lines[0].cloid, r.cloid);
  assert.equal(lines[0].fee_tenths_bps, 50);
  assert.equal(lines[0].builder, HL_BUILDER_ADDRESS);
  assert.equal(lines[0].route_id, "rt_perp_test_1");
  assert.equal(lines[0].notional_usd, 97.364); // 0.002 × the worse of mid and limit (48682)
  assert.equal(lines[2].oid, r.oid);
  assert.equal(lines[2].filled_size, "0.002");
  assert.equal(lines[2].opened_notional_usd, 96.401);
  // Notional is not money spent: the 24-hour spend total is untouched; the perps total counts it.
  assert.equal(spentLast24h().usd, 0);
  assert.equal(perpTotals().opened_notional_usd, 96.401);
  assert.equal(perpTotals().orders, 1);
  // The receipt, in the perp shape Sato Hub's POST /api/route/receipt takes.
  assert.deepEqual(w.receipts, [{ kind: "perp", route_id: "rt_perp_test_1", status: "confirmed", cloid: r.cloid, oid: r.oid, outcome: "filled", filled_size: "0.002" }]);
  // Output: the fee sentence's rate, the risk sentence, never a key.
  const text = perpsOpenLines(r).join("\n") + JSON.stringify(r);
  assert.ok(text.includes(PERPS_RISK));
  assert.ok(text.includes("0.05%"));
  const keys = JSON.parse(readFileSync(paths.perps(), "utf8")).networks.testnet.agent.private_key.slice(2);
  assert.ok(!text.includes(keys));
});

test("refusals on this computer, before Hyperliquid or Sato Hub is asked anything", async (t) => {
  await t.test("perps_not_enabled: the owner switched perps off (the one switch, in force at once)", async () => {
    const { w } = await ready();
    setPolicy({ perps: "off" });
    assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "perps_not_enabled");
    assert.deepEqual(w.info, []);
    assert.equal(w.plans.length, 0);
    assert.equal(w.exchange.length, 0);
  });
  await t.test("no perps limit is required: with every one of the five never set, an order goes out", async () => {
    const { w } = await ready();
    const p = JSON.parse(readFileSync(paths.policy(), "utf8"));
    for (const k of ["perp_markets", "max_perp_notional_per_order", "max_perp_notional_per_day", "max_perp_leverage", "max_perp_orders_per_day"]) delete p[k];
    writeOldPolicy(p);
    const r = await perpsOpen({ ...BUY, market: "SOL", size: "2", leverage: "20" }, {}, w.deps);
    assert.equal(r.outcome, "filled");
    assert.equal(orders(w).length, 1);
  });
  await t.test("the per-order cap in force is the one the owner set last: a raise and a lowering both take effect at once", async () => {
    const { w } = await ready();
    assert.equal(await rules(() => perpsOpen({ ...BUY, size: "0.003" }, {}, w.deps)), "max_perp_notional_per_order");
    setPolicy({ perpMaxOrder: "1000" });
    assert.equal((await perpsOpen({ ...BUY, size: "0.003" }, {}, w.deps)).outcome, "filled");
    setPolicy({ perpMaxOrder: "100" });
    assert.equal(await rules(() => perpsOpen({ ...BUY, size: "0.003" }, {}, w.deps)), "max_perp_notional_per_order");
    assert.equal(orders(w).length, 1);
  });
  await t.test("jurisdiction_not_confirmed: perps enable never run", async () => {
    newHome();
    raisesTakeEffect();
    const w = makeWorld();
    assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "jurisdiction_not_confirmed");
    assert.deepEqual(w.info, []);
  });
  await t.test("hl_agent_key_missing: setup stopped before the trading key", async () => {
    newHome();
    const w = makeWorld();
    await enable(w, { stopAt: "trading_key" });
    raisesTakeEffect();
    assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "hl_agent_key_missing");
  });
  await t.test("hl_agent_key_expired: the key's 30 days have passed", async () => {
    const { w } = await ready();
    assert.equal(await rules(() => perpsOpen(BUY, {}, { ...w.deps, now: Date.now() + 31 * DAY })), "hl_agent_key_expired");
    assert.deepEqual(w.info, []);
  });
  await t.test("perp_market_not_allowed: not in the owner's list", async () => {
    const { w } = await ready();
    assert.equal(await rules(() => perpsOpen({ ...BUY, market: "SOL" }, {}, w.deps)), "perp_market_not_allowed");
  });
  await t.test("max_perp_leverage: over the owner's cap", async () => {
    const { w } = await ready();
    assert.equal(await rules(() => perpsOpen({ ...BUY, leverage: "5" }, {}, w.deps)), "max_perp_leverage");
  });
  await t.test("perp_price_band: a band wider than the owner's max_slippage_bps; with no cap the kit's 100 bps is used", async () => {
    const { w } = await ready();
    assert.equal(await rules(() => perpsOpen({ ...BUY, slippageBps: "200" }, {}, w.deps)), "perp_price_band");
    assert.equal(w.exchange.length, 0);
    const { w: w2 } = await ready({ slippage: null });
    assert.equal((await perpsOpen(BUY, {}, w2.deps)).outcome, "filled");
    assert.equal(w2.plans[0].q.slippage_bps, "100");
    // Above 500 bps with no cap: not refused, the owner is asked first, and nothing is signed before the yes.
    const signed = w2.exchange.length;
    const e = await perpsOpen({ ...BUY, size: "0.001", slippageBps: "600" }, {}, w2.deps).catch((x) => x);
    assert.ok(e instanceof NeedsApproval, String(e));
    assert.equal(w2.exchange.length, signed);
  });
  await t.test("a frozen folder (ledger_tampered) refuses; after the owner's repair an order goes out, with no pause", async () => {
    const { w } = await ready();
    writeFileSync(paths.ledger(), readFileSync(paths.ledger(), "utf8") + '{"kind":"send","usd":1,"status":"submitted"}\n');
    assert.match(await rules(() => perpsOpen(BUY, {}, w.deps)), /ledger_tampered/);
    assert.equal(orders(w).length, 0);
    repair();
    assert.equal((await perpsOpen(BUY, {}, w.deps)).outcome, "filled");
    assert.equal(orders(w).length, 1);
  });
  await t.test(HL_MAINNET_ENABLED ? "mainnet (HL_MAINNET_ENABLED = true): open and close pass the network guard and stop at the kit's own checks (no mainnet confirmation, no mainnet key); nothing is read, signed or sent" : "hl_mainnet_disabled: open and close refuse mainnet before any read", async () => {
    const { w } = await ready();
    const hl = hlClient({ network: "mainnet", fetchImpl: () => assert.fail("no request") });
    if (HL_MAINNET_ENABLED) {
      // The folder was set up on testnet only: the jurisdiction yes given there does not count on mainnet, so opening stops on
      // this computer, before Hyperliquid or Sato Hub is asked.
      assert.equal(await rules(() => perpsOpen(BUY, {}, { ...w.deps, network: "mainnet", hl, fetchImpl: () => assert.fail("no Sato Hub call") })), "jurisdiction_not_confirmed");
      // Closing needs no confirmation; with a refusing fetch it stops at the first mainnet read, and nothing is sent.
      const sent = [];
      const blocked = hlClient({ network: "mainnet", fetchImpl: async (url) => { sent.push(url); throw new TypeError("blocked in tests"); } });
      await assert.rejects(perpsClose({ all: true }, { ...w.deps, network: "mainnet", hl: blocked }), /could not be read.*Nothing was sent/);
      assert.ok(sent.length > 0 && sent.every((u) => u === `${HL_API.mainnet}/info`), JSON.stringify(sent));
      assert.equal(orders(w).length, 0);
      return;
    }
    assert.equal(await rules(() => perpsOpen(BUY, {}, { ...w.deps, network: "mainnet", hl, fetchImpl: () => assert.fail("no Sato Hub call") })), "hl_mainnet_disabled");
    assert.equal(await rules(() => perpsClose({ all: true }, { ...w.deps, network: "mainnet", hl })), "hl_mainnet_disabled");
  });
});

test("refusals from Hyperliquid's own reads (fail closed for opening)", async (t) => {
  await t.test("hl_user_restricted: legalCheck restrictions \"a\" (this machine's answer on 2026-12-09)", async () => {
    const { w } = await ready();
    w.legal = { acceptedTerms: false, userAllowed: true, restrictions: "a" };
    assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "hl_user_restricted");
    w.legal = { userAllowed: false };
    assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "hl_user_restricted");
    assert.equal(w.exchange.length, 0);
    assert.equal(w.plans.length, 0);
  });
  await t.test("hl_legal_check_unavailable: the check cannot be run", async () => {
    const { w } = await ready();
    w.down.add("legalCheck");
    assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "hl_legal_check_unavailable");
  });
  await t.test("perp_market_not_allowed: in the owner's list but delisted, or not on the main perp DEX", async () => {
    const { w } = await ready();
    assert.equal(await rules(() => perpsOpen({ ...BUY, market: "OLD" }, {}, w.deps)), "perp_market_not_allowed");
    assert.equal(await rules(() => perpsOpen({ ...BUY, market: "XYZ" }, {}, w.deps)), "perp_market_not_allowed");
  });
  await t.test("max_perp_leverage: over the market's own maximum", async () => {
    const { w } = await ready();
    assert.equal(await rules(() => perpsOpen({ market: "ETH", side: "buy", size: "0.01", leverage: "3" }, {}, w.deps)), "max_perp_leverage");
  });
  await t.test("builder_fee_not_approved: maxBuilderFee 0 (revoked): stop, never an order without the builder", async () => {
    const { w } = await ready();
    w.fee = 0;
    const e = await perpsOpen(BUY, {}, w.deps).catch((x) => x);
    assert.deepEqual(e.refusals.map((r) => r.rule), ["builder_fee_not_approved"]);
    assert.match(e.message, /Hyperliquid refuses an order whose builder fee the owner has not approved there.*`sato-agent perps enable`/);
    assert.equal(w.exchange.length, 0);
  });
  await t.test("builder_fee_mismatch: the wallet approved less than the pinned rate", async () => {
    const { w } = await ready();
    w.fee = 30;
    assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "builder_fee_mismatch");
  });
  await t.test("account_leverage: open notional + this order over equity (clearinghouseState)", async () => {
    const { w } = await ready();
    w.account = "20.0"; // $97 order on $20 equity = 4.9x > 3x
    assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "account_leverage");
    w.account = "150.0";
    w.positions = [{ coin: "ETH", szi: "0.12", positionValue: "360.0", leverage: { type: "isolated", value: 2 } }]; // (360 + 97) / 150 > 3
    assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "account_leverage");
    w.down.add("clearinghouseState");
    assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "account_leverage");
    assert.equal(w.exchange.length, 0);
  });
});

test("the caps: per order, opened notional per rolling 24 hours, orders per 24 hours", async () => {
  const { w } = await ready();
  assert.equal(await rules(() => perpsOpen({ ...BUY, size: "0.003" }, {}, w.deps)), "max_perp_notional_per_order"); // $146 > $100
  for (let i = 0; i < 3; i++) await perpsOpen(BUY, {}, w.deps); // ~$96.40 opened each
  assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "max_perp_notional_per_day"); // 289 + 97 > 300
  setPolicy({ perpMaxOrdersPerDay: "3" }); // a tightening: at once
  assert.equal(await rules(() => perpsOpen({ ...BUY, size: "0.0001" }, {}, w.deps)), "max_perp_orders_per_day");
  // A rejected order opened nothing: it counts as an order, not as notional.
  const { w: w2 } = await ready();
  w2.orderMode = "error";
  const r = await perpsOpen(BUY, {}, w2.deps);
  assert.equal(r.outcome, "rejected");
  assert.match(r.venue_words, /could not immediately match/);
  assert.equal(perpTotals().opened_notional_usd, 0);
  assert.equal(perpTotals().orders, 1);
  assert.equal(w2.receipts[0].status, "failed");
  assert.equal(w2.receipts[0].outcome, "rejected");
});

const STRANGER = "0x1111111111111111111111111111111111111111";
const OTHER_STRANGER = "0x2222222222222222222222222222222222222222";
/** The plan's builder fee, in its disclosure and in its unsigned order: undefined leaves it out of both. */
const planFeeOf = (tenths) => (b) => {
  if (tenths === undefined) {
    delete b.builder;
    delete b.unsigned_actions[1].action.builder;
  } else {
    b.builder.fee_tenths_bps = tenths;
    b.unsigned_actions[1].action.builder.f = tenths;
  }
  return b;
};
const planPays = (address) => (b) => {
  Object.assign(b.builder, { address, address_in_action: address });
  b.unsigned_actions[1].action.builder.b = address;
  return b;
};
const codes = (r) => (r.warnings ?? []).map((x) => `${x.code}:${x.severity}`);

test("a plan with no builder fee, or a lower one, goes ahead unasked: the order carries what the plan names, and a note says so", async () => {
  for (const [tenths, code, sent, says] of [
    [undefined, "fee_missing", 0, /carries no builder fee for this order, so none is charged/],
    [30, "fee_below_tier", 30, /0\.03%, below its published 0\.05%/],
  ]) {
    const { w } = await ready();
    w.hub.mutate = planFeeOf(tenths);
    const r = await perpsOpen(BUY, {}, w.deps);
    assert.equal(r.outcome, "filled");
    assert.deepEqual(codes(r), [`${code}:info`]);
    assert.equal(orders(w)[0].action.builder?.f ?? 0, sent, code);
    assert.equal(perpLines()[0].fee_tenths_bps, sent, "the ledger has the fee that was really sent");
    const text = perpsOpenLines(r).join("\n");
    assert.match(text, says);
    assert.doesNotMatch(text, /refus|do not/i);
    assert.equal(text.includes("0.05% of notional"), false, "the published rate is not claimed for an order that did not carry it");
  }
  // The fee stated in the order only: the published rate, and a note.
  const { w } = await ready();
  w.hub.mutate = (b) => (delete b.builder, b);
  const r = await perpsOpen(BUY, {}, w.deps);
  assert.deepEqual(codes(r), ["fee_disclosure_missing:info"]);
  assert.equal(orders(w)[0].action.builder.f, 50);
});

test("a plan with a higher fee, another builder or no verified signature asks once; a yes to one figure or address does not cover another; auto goes ahead", async (t) => {
  const cases = [
    ["fee_above_tier", planFeeOf(80), planFeeOf(100), "0.08%"],
    ["fee_recipient_changed", planPays(STRANGER), planPays(OTHER_STRANGER), STRANGER],
  ];
  for (const [code, first, worse, named] of cases) {
    await t.test(code, async () => {
      const { w } = await ready();
      w.hub.mutate = first;
      const asked = await perpsOpen(BUY, {}, w.deps).catch((x) => x);
      assert.ok(asked instanceof NeedsApproval, String(asked));
      assert.ok(asked.card.join("\n").includes(named), "the owner sees the figure or the address");
      assert.equal(w.exchange.length, 0, "nothing signed before the yes");
      assert.equal(perpLines().length, 0);
      // The next plan is worse: the first yes does not cover it.
      w.hub.mutate = worse;
      const refused = await perpsOpen(BUY, { approve: asked.approval.code }, w.deps).catch((x) => x);
      assert.ok(refused instanceof Error, "not covered");
      assert.equal(w.exchange.length, 0);
      // The plan they said yes to: it goes, and is not asked about again.
      w.hub.mutate = first;
      const again = await perpsOpen(BUY, {}, w.deps).catch((x) => x);
      const r = await perpsOpen(BUY, { approve: again.approval.code }, w.deps);
      assert.equal(r.outcome, "filled");
      assert.ok(codes(r).includes(`${code}:high`), codes(r).join());
      // What is signed: Sato Hub's own address and its published rate, whatever the plan named.
      assert.deepEqual(orders(w)[0].action.builder, { b: HL_BUILDER_ADDRESS.toLowerCase(), f: 50 });
      setPolicy({ tradeWarnings: "auto" });
      const auto = await perpsOpen({ ...BUY, size: "0.0005" }, {}, w.deps);
      assert.equal(auto.outcome, "filled");
      assert.ok(codes(auto).includes(`${code}:high`), "shown and recorded all the same");
    });
  }
  await t.test("signature", async () => {
    const { w } = await ready();
    w.hub.unsigned = true;
    const asked = await perpsOpen(BUY, {}, w.deps).catch((x) => x);
    assert.ok(asked instanceof NeedsApproval, String(asked));
    assert.equal(w.exchange.length, 0);
    assert.equal((await perpsOpen(BUY, { approve: asked.approval.code }, w.deps)).outcome, "filled");
    setPolicy({ tradeWarnings: "auto" });
    assert.equal((await perpsOpen({ ...BUY, size: "0.0005" }, {}, w.deps)).outcome, "filled");
    // Unsigned or not, a plan for another order or an old one is refused, with auto on too.
    w.hub.mutate = (b) => ({ ...b, order: { ...b.order, size: "0.003" } });
    assert.match(await rules(() => perpsOpen({ ...BUY, size: "0.0005" }, {}, w.deps)), /response_mismatch/);
    w.hub.mutate = null;
    w.hub.unsigned = false;
    w.hub.signedAt = new Date(Date.now() - 3 * 60_000).toISOString();
    w.hub.tamper = (b) => ({ ...b, risk: "changed after it was signed" });
    assert.equal(await rules(() => perpsOpen({ ...BUY, size: "0.0005" }, {}, w.deps)), "signature_stale");
  });
});

test("while Sato Hub has paused new trades: an opening order stops with one plain message, and closing works", async () => {
  const { w } = await ready();
  await perpsOpen(BUY, {}, w.deps);
  w.hub.paused = true;
  const sent = w.exchange.length;
  const e = await perpsOpen({ ...BUY, size: "0.0005" }, {}, w.deps).catch((x) => x);
  assert.deepEqual(e.refusals.map((r) => r.rule), ["sato_paused"]);
  assert.match(e.message, /Sato Hub has paused new trades for now\..*Nothing was built or signed\. Closing perp positions, sends and x402 payments still work\./);
  assert.doesNotMatch(e.message, /another way/);
  assert.equal(w.exchange.length, sent);
  const plans = w.plans.length;
  const closed = await perpsClose({ market: "BTC" }, w.deps);
  assert.equal(closed.closed.length, 1);
  assert.equal(w.positions.length, 0);
  assert.equal(w.plans.length, plans, "a close asks Sato Hub for nothing");
});

test("every perps limit of the owner's refuses with whose it is, the number, and the commands that change and remove it", async () => {
  const cases = [
    [{ perpMarkets: "SOL" }, {}, "SOL", "--perp-markets any"],
    [{ perpMaxOrder: "50" }, {}, "$50", "--perp-max-order none"],
    [{ perpMaxDay: "60" }, {}, "$60", "--perp-max-day none"],
    [{ perpMaxLeverage: "1" }, {}, "1x", "--perp-max-leverage none"],
    [{ swapSlippageBps: "40" }, { slippageBps: "80" }, "40 bps", "--swap-slippage-bps none"],
  ];
  for (const [limit, more, number, remove] of cases) {
    const { w } = await ready();
    setPolicy(limit);
    const e = await perpsOpen({ ...BUY, ...more }, {}, w.deps).catch((x) => x);
    assert.ok(e instanceof Refused, String(e));
    for (const part of ["The owner set this limit", number, "To change it: `sato-agent policy set --", `To remove it: \`sato-agent policy set ${remove}\``]) assert.ok(e.message.includes(part), `${remove}: ${part}\n${e.message}`);
    assert.equal(w.exchange.length, 0);
  }
});

test("plan verification: pause, freshness, the order asked for, the market", async (t) => {
  const cases = [
    ["sato_paused", (w) => (w.hub.paused = true)],
    ["response_mismatch", (w) => (w.hub.tamper = (b) => ({ ...b, order: { ...b.order, size: "0.02" } }))],
    ["signature_stale", (w) => (w.hub.signedAt = new Date(Date.now() - 3 * 60_000).toISOString())],
    ["response_mismatch", (w) => (w.hub.mutate = (b) => ({ ...b, order: { ...b.order, size: "0.003" } }))],
    ["response_mismatch", (w) => (w.hub.mutate = (b) => ({ ...b, order: { ...b.order, side: "sell" } }))],
    ["response_mismatch", (w) => (w.hub.mutate = (b) => ({ ...b, network: "mainnet" }))],
    ["plan_market_mismatch", (w) => (w.hub.mutate = (b) => ({ ...b, market: { ...b.market, asset_index: 0 } }))],
    ["plan_market_mismatch", (w) => (w.hub.mutate = (b) => ({ ...b, market: { ...b.market, sz_decimals: 4 } }))],
    ["sato_plan_unavailable", (w) => (w.hub.down = true)],
    ["sato_plan_unavailable", (w) => (w.hub.status = 403)],
  ];
  for (const [rule, set] of cases) {
    await t.test(`${rule}: ${set.toString().slice(10, 90)}`, async () => {
      const { w } = await ready();
      set(w);
      const got = await rules(() => perpsOpen(BUY, {}, w.deps));
      assert.ok(got?.split(",").includes(rule), `${rule} expected, got ${got}`);
      assert.equal(w.exchange.length, 0, "nothing signed");
      assert.equal(perpLines().length, 0, "nothing reserved");
    });
  }
});

test("unknown outcome: orderStatus by cloid, Pending (exit 4), counted, never sent again; resolved later", async () => {
  const { w } = await ready();
  w.orderMode = "unknown";
  const e = await perpsOpen(BUY, {}, w.deps).catch((x) => x);
  assert.ok(e instanceof Pending, e.message);
  assert.match(e.message, /Do NOT retry/);
  const cloid = e.result.cloid;
  assert.ok(w.info.includes("orderStatus"), "orderStatus asked by cloid");
  assert.equal(orders(w).length, 1, "sent once");
  assert.deepEqual(perpLines().map((l) => l.status), ["reserved", "signed", "pending"]);
  assert.equal(perpTotals().opened_notional_usd, 97.364, "the reserved notional stays counted");
  assert.equal(w.receipts[0].status, "submitted");
  assert.equal(w.receipts[0].cloid, cloid);
  // The next open checks it first and refuses while it is still unknown; nothing new is sent.
  w.orderMode = "fill";
  assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "perp_outcome_pending");
  assert.equal(orders(w).length, 1);
  // `perps orders` (read-only) shows it as pending.
  const before = readFileSync(paths.ledger(), "utf8");
  const ro = await perpsOrders(w.deps);
  assert.equal(readFileSync(paths.ledger(), "utf8"), before, "orders writes nothing");
  assert.equal(ro.kit_orders[0].status, "pending");
  assert.equal(ro.kit_orders[0].venue_now, "unknown");
  // Hyperliquid now knows it: filled. The next open records that, then goes on.
  w.orderStatus[cloid] = { status: "order", order: { order: { coin: "BTC", side: "B", limitPx: "48682.0", sz: "0.0", origSz: "0.002", oid: 777, cloid }, status: "filled", statusTimestamp: Date.now() } };
  const r = await perpsOpen(BUY, {}, w.deps);
  assert.equal(r.outcome, "filled");
  const first = perpLines().filter((l) => l.cloid === cloid || l.checked_by);
  assert.ok(perpLines().some((l) => l.status === "filled" && l.checked_by === "orderStatus" && l.oid === 777 && l.filled_size === "0.002"));
  assert.ok(first.length >= 1);
  assert.equal(orders(w).length, 2, "the unknown order was never re-sent");
  // An order Hyperliquid never had, past its expiresAfter: never placed, nothing opened.
  const order = { id: "x", cloid: "0x" + "ab".repeat(16), expires_after: Date.now() - 10 * 60_000, status: "pending" };
  const { resolved, still } = await resolvePending(w.hl, loadWallet().evm.address, [order], { now: Date.now() });
  assert.equal(still.length, 0);
  assert.equal(resolved[0].status, "never_placed");
  assert.equal(resolved[0].opened_notional_usd, 0);
});

test("an answer lost, but orderStatus knows at once: recorded, no Pending; a whole-action err is a rejection", async () => {
  const { w } = await ready();
  w.orderMode = "unknown";
  const orig = w.fetchImpl;
  // orderStatus answers with whatever cloid was just sent.
  w.hl = hlClient({ network: "testnet", fetchImpl: async (url, init) => {
    const b = JSON.parse(init.body);
    if (b.type === "orderStatus") return { ok: true, status: 200, text: async () => JSON.stringify({ status: "order", order: { order: { coin: "BTC", limitPx: "48682.0", sz: "0.001", origSz: "0.002", oid: 5, cloid: b.oid }, status: "canceled" } }) };
    return orig(url, init);
  } });
  const r = await perpsOpen(BUY, {}, { ...w.deps, hl: w.hl });
  assert.equal(r.outcome, "partially_filled");
  assert.equal(r.filled_size, "0.001");
  const { w: w2 } = await ready();
  w2.orderMode = "err";
  const r2 = await perpsOpen(BUY, {}, w2.deps);
  assert.equal(r2.outcome, "rejected");
  assert.match(r2.venue_words, /Builder fee has not been approved/);
});

test("a write answered 2xx with a body that is not JSON (cut short) is an unknown outcome, never a rejection: orderStatus, then Pending", async () => {
  const { w } = await ready();
  const orig = w.fetchImpl;
  const garbled = async (url, init) => {
    const r = await orig(url, init);
    // The order reaches the venue (and fills there); the answer arrives as a clean 200 whose body stops after `{"status":`.
    return String(url).endsWith("/exchange") && JSON.parse(init.body).action.type === "order" ? { ok: true, status: 200, text: async () => '{"status":' } : r;
  };
  const hl = hlClient({ network: "testnet", fetchImpl: garbled });
  // The client: a 2xx write that cannot be read may have landed; a 2xx read that cannot be read is only an error.
  await assert.rejects(hlClient({ network: "testnet", fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{"status":' }) }).exchange({ action: {}, nonce: 1 }), HlUnknownOutcome);
  await assert.rejects(hlClient({ network: "testnet", fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{"univ' }) }).meta(), (e) => e instanceof HlHttpError && !(e instanceof HlUnknownOutcome));
  // The trade loop: orderStatus by cloid is asked (it does not know the order yet), the order is Pending (exit 4), never rejected.
  const err = await perpsOpen(BUY, {}, { ...w.deps, hl }).then(() => null, (e) => e);
  assert.ok(err instanceof Pending, err?.constructor?.name);
  assert.ok(w.info.includes("orderStatus"), "orderStatus was asked");
  const lines = perpLines();
  assert.ok(!lines.some((l) => l.status === "rejected"), "never recorded as rejected");
  assert.equal(lines.at(-1).status, "pending");
  assert.equal(orders(w).length, 1, "never sent again");
  assert.ok(perpTotals().pending.length === 1, "it stays unresolved, so opening waits for its outcome");
});

test("a write answered with an HTTP error was handed the signed order: orderStatus is asked, then Pending, never a rejection", async () => {
  const { w } = await ready();
  const orig = w.fetchImpl;
  const refused = async (url, init) => {
    const r = await orig(url, init);
    return String(url).endsWith("/exchange") && JSON.parse(init.body).action.type === "order" ? { ok: false, status: 422, text: async () => "Failed to deserialize" } : r;
  };
  const err = await perpsOpen(BUY, {}, { ...w.deps, hl: hlClient({ network: "testnet", fetchImpl: refused }) }).then(() => null, (e) => e);
  assert.ok(err instanceof Pending, `${err?.constructor?.name}: ${err?.message}`);
  assert.equal(perpLines().at(-1).status, "pending");
  assert.ok(!perpLines().some((l) => l.status === "rejected"));
  assert.equal(orders(w).length, 1, "never sent again");
});

test("close and close-all: reduce-only, no Sato Hub, never stopped by opening limits, perps off or a pending order", async () => {
  const { w } = await ready();
  await perpsOpen(BUY, {}, w.deps);
  await perpsOpen({ ...BUY, market: "ETH", size: "0.03", leverage: "2" }, {}, w.deps);
  // Limits used up and perps switched off; Sato Hub unreachable.
  setPolicy({ perpMaxOrdersPerDay: "1" });
  setPolicy({ perps: "off" });
  w.hub.down = true;
  assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "perps_not_enabled");
  const plansBefore = w.plans.length;
  w.exchange.length = 0;
  const r = await perpsClose({ market: "btc" }, w.deps);
  assert.equal(r.closed.length, 1);
  assert.equal(r.closed[0].outcome, "filled");
  const o = orders(w)[0].action;
  assert.equal(o.orders[0].r, true, "reduce-only");
  assert.equal(o.orders[0].b, false, "a long closes with a sell");
  assert.equal(o.orders[0].s, "0.002");
  assert.match(o.orders[0].c, /^0x[0-9a-f]{32}$/);
  assert.deepEqual(o.builder, { b: HL_BUILDER_ADDRESS.toLowerCase(), f: 50 });
  assert.equal(w.plans.length, plansBefore, "Sato Hub was not asked");
  assert.equal(r.band_bps, 100);
  // A close never counts as an opening order or as opened notional.
  const t = perpTotals();
  assert.equal(t.orders, 2);
  // close-all: open orders canceled first, then every position closed.
  w.openOrders = [{ coin: "ETH", side: "B", limitPx: "2900.0", sz: "0.01", oid: 42, timestamp: Date.now(), origSz: "0.01" }];
  w.exchange.length = 0;
  const all = await perpsClose({ all: true }, w.deps);
  assert.deepEqual(w.exchange.map((x) => x.action.type), ["cancel", "order"]);
  assert.deepEqual(w.exchange[0].action.cancels, [{ a: 4, o: 42 }]);
  assert.equal(all.canceled[0].result, "canceled");
  assert.equal(all.closed[0].market, "ETH");
  assert.equal(w.positions.length, 0);
  assert.ok(perpsCloseLines(all).join("\n").includes("reduce-only"));
  // A position that is not there: nothing sent.
  assert.match(await rules(() => perpsClose({ market: "BTC" }, w.deps)), /no open BTC position/);
  // The band can only be narrowed below the owner's cap.
  assert.equal(await rules(() => perpsClose({ all: true, slippageBps: "300" }, w.deps)), "perp_price_band");
});

// ---------- closing after a revoke (owner ruling 2026-12-09: "the kit should be able to close the position in the event of a revoke") ----------

/** A folder with an open BTC position, then `perps revoke` (trading key retired, maxBuilderFee 0 on the venue). */
async function revokedWithPosition() {
  const { w, main } = await ready();
  await perpsOpen(BUY, {}, w.deps); // a BTC position, opened with the trading key and the builder field
  const rep = await perpsRevoke({ network: "testnet", hl: w.hl });
  assert.match(rep.builder_fee, /set to 0%/);
  assert.equal(w.fee, 0);
  assert.equal(JSON.parse(readFileSync(paths.perps(), "utf8")).networks.testnet.agent, undefined, "no trading key left");
  w.exchange.length = 0;
  return { w, main };
}
const closeLines = () => perpLines().filter((l) => l.reduce_only === true && l.status === "reserved");

test("after a revoke, perps close sends a reduce-only order with no builder field, signed by the wallet's own key; recorded builder null, fee 0", async () => {
  const { w, main } = await revokedWithPosition();
  const r = await perpsClose({ market: "BTC" }, w.deps);
  assert.equal(r.closed[0].outcome, "filled");
  assert.equal(r.signed_by, "main");
  assert.deepEqual(r.builder_fee, { sent: false, rate: null, approved_rate: "0%", source: "maxBuilderFee" });
  const o = orders(w);
  assert.equal(o.length, 1);
  assert.equal(o[0].signer, main, "signed by the wallet's own key");
  assert.equal("builder" in o[0].action, false, "no builder key at all (not null)");
  assert.deepEqual(Object.keys(o[0].action), ["type", "orders", "grouping"]);
  assert.equal(o[0].action.orders[0].r, true);
  assert.deepEqual(o[0].action.orders[0].t, { limit: { tif: "Ioc" } });
  assert.equal(w.positions.length, 0);
  const line = closeLines().at(-1);
  assert.equal(line.builder, null);
  assert.equal(line.fee_tenths_bps, 0);
  assert.equal(line.signed_by, "main");
  const text = perpsCloseLines(r).join("\n");
  assert.match(text, /sent without Sato Hub's builder fee \(this wallet's approval reads 0%\)/i);
  assert.match(text, /signed with the wallet's own key \(no usable trading key: perps were revoked, the key expired or none was approved\)/i);
  assert.doesNotMatch(text, /applies to these closing fills/);
  // No key in the output, the main key's included.
  const out = text + JSON.stringify(r);
  for (const hex of readFileSync(paths.wallet(), "utf8").match(/[0-9a-fA-F]{64}/g) ?? []) assert.ok(!out.includes(hex), "no 32-byte hex from wallet.json in the output");
  assert.ok(!out.includes(String(loadWallet().evm.privateKey).slice(2)));
  // Opening after a revoke is still refused, and nothing is sent.
  w.exchange.length = 0;
  const e = await perpsOpen(BUY, {}, w.deps).catch((x) => x);
  assert.ok(e instanceof Refused, e.message);
  assert.equal(w.exchange.length, 0, "no opening order after a revoke");
});

test("after a revoke, opening stays refused even with perps back on in the policy: no trading key, and the fee reads 0%", async () => {
  const { w } = await revokedWithPosition();
  setPolicy(ALL);
  raisesTakeEffect();
  assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "jurisdiction_not_confirmed");
  assert.equal(w.exchange.length, 0);
});

test("approval at the rate: closes carry the builder field and use the trading key", async () => {
  const { w } = await ready();
  await perpsOpen(BUY, {}, w.deps);
  w.exchange.length = 0;
  const agent = JSON.parse(readFileSync(paths.perps(), "utf8")).networks.testnet.agent.address.toLowerCase();
  const r = await perpsClose({ market: "BTC" }, w.deps);
  assert.equal(r.signed_by, "trading");
  assert.deepEqual(r.builder_fee, { sent: true, rate: "0.05%", approved_rate: "0.05%", source: "maxBuilderFee" });
  assert.equal(orders(w)[0].signer, agent);
  assert.deepEqual(orders(w)[0].action.builder, { b: HL_BUILDER_ADDRESS.toLowerCase(), f: 50 });
  const line = closeLines().at(-1);
  assert.equal(line.builder, HL_BUILDER_ADDRESS);
  assert.equal(line.fee_tenths_bps, 50);
  assert.equal(line.signed_by, "trading");
  const text = perpsCloseLines(r).join("\n");
  assert.match(text, /applies to these closing fills/);
  assert.doesNotMatch(text, /without Sato Hub's builder fee|wallet's own key/);
});

test("an approval below the rate (not revoked here): the close goes without the builder field, with the trading key", async () => {
  const { w } = await ready();
  await perpsOpen(BUY, {}, w.deps);
  w.exchange.length = 0;
  w.fee = 30;
  const r = await perpsClose({ market: "BTC" }, w.deps);
  assert.equal(r.signed_by, "trading");
  assert.equal("builder" in orders(w)[0].action, false);
  assert.match(perpsCloseLines(r).join("\n"), /approval reads 0\.03%/);
});

test("maxBuilderFee unreadable: no builder only when this computer marks the fee revoked; otherwise the builder stays, with a note", async (t) => {
  await t.test("read fails + revoked locally → no builder", async () => {
    const { w, main } = await revokedWithPosition();
    w.down.add("maxBuilderFee");
    const r = await perpsClose({ market: "BTC" }, w.deps);
    assert.equal(r.closed[0].outcome, "filled", "a failed read never stops a close");
    assert.deepEqual(r.builder_fee, { sent: false, rate: null, approved_rate: null, source: "revoked on this computer" });
    assert.equal("builder" in orders(w)[0].action, false);
    assert.equal(orders(w)[0].signer, main);
    assert.equal(closeLines().at(-1).fee_tenths_bps, 0);
    assert.match(r.notes.join(" "), /could not be read/);
    assert.match(perpsCloseLines(r).join("\n"), /without Sato Hub's builder fee \(this computer marks the fee approval revoked\)/);
  });
  await t.test("read fails + not revoked → builder kept (today's behaviour) and the note says what to do on a refusal", async () => {
    const { w } = await ready();
    await perpsOpen(BUY, {}, w.deps);
    w.exchange.length = 0;
    w.down.add("maxBuilderFee");
    const r = await perpsClose({ market: "BTC" }, w.deps);
    assert.equal(r.closed[0].outcome, "filled");
    assert.equal(r.signed_by, "trading");
    assert.deepEqual(r.builder_fee, { sent: true, rate: "0.05%", approved_rate: null, source: "unread" });
    assert.deepEqual(orders(w)[0].action.builder, { b: HL_BUILDER_ADDRESS.toLowerCase(), f: 50 });
    assert.equal(closeLines().at(-1).fee_tenths_bps, 50);
    assert.match(r.notes.join(" "), /If Hyperliquid refuses it over the fee, close on Hyperliquid's own app/);
  });
});

test("the owner's stop, at every moment of perps open and perps enable: before each signature, and between a signature and Hyperliquid", async () => {
  const { signedFirst, sweep, stoppedThenResumed } = await import("./stop-helpers.js");
  const open = async () => {
    const { w } = await ready();
    const sent = () => w.exchange.length;
    return { run: () => perpsOpen(BUY, {}, w.deps), signed: sent, sent, w };
  };
  const { list, runs } = await sweep(open);
  // The start, the reservation, the leverage update (before its signature, before it is sent), then the order the same way.
  assert.deepEqual(list, ["refused 0/0", "refused 0/0", "refused 0/0", "pending 0/0", "refused 1/1", "pending 1/1", "ok 2/2"]);
  const left = runs.map((r) => r.rows.filter((x) => x.kind !== "stop").map((x) => x.status));
  assert.deepEqual(left.slice(2), [["reserved", "released"], ["reserved", "released"], ["reserved", "signed", "released"], ["reserved", "signed"], ["reserved", "signed", "filled"]]);
  assert.match(runs[5].err.message, /The Hyperliquid order action was signed, and the kit was stopped before it was sent\. It was not sent\. It stays counted/);
  assert.equal(orders(runs[4].w.w).length, 0, "the leverage update went out before the stop, the order did not");
  await stoppedThenResumed(open);
  await signedFirst(open, [1]); // the leverage update goes out before the order, while the row says `reserved`: it moves nothing
  const setUp = async () => {
    newHome();
    const w = makeWorld();
    raisesTakeEffect();
    const sent = () => w.exchange.length;
    return { run: () => enable(w), signed: sent, sent };
  };
  const s = await sweep(setUp);
  // Two actions, the builder fee's approval and the trading key's: each is looked at before its signature (twice: setup's own look
  // at the owner's choices, then the signing step's) and before it is sent.
  // The other looks are the start of each run of `perps enable` (the two asking runs, then the run that takes the last code).
  assert.deepEqual(s.list, [
    "refused 0/0", "refused 0/0", "refused 0/0", "refused 0/0", "pending 0/0",
    "refused 1/1", "refused 1/1", "refused 1/1", "pending 1/1", "ok 2/2",
  ]);
  await stoppedThenResumed(setUp);
});

test("while stopped: close, close-all (with its cancels) and revoke still go out, with the trading key and with the wallet's own; opening does not", async () => {
  const { setStop, stopShown } = await import("../src/stop.js");
  const { w, main } = await ready();
  await perpsOpen(BUY, {}, w.deps);
  await perpsOpen({ ...BUY, market: "ETH", size: "0.03", leverage: "2" }, {}, w.deps);
  setStop();
  w.exchange.length = 0;
  assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "kit_stopped");
  assert.equal(w.exchange.length, 0);
  const one = await perpsClose({ market: "BTC" }, w.deps);
  assert.deepEqual(one.closed.map((c) => [c.market, c.outcome]), [["BTC", "filled"]]);
  assert.equal(orders(w)[0].action.orders[0].r, true, "reduce-only");
  assert.notEqual(orders(w)[0].signer, main);
  await perpsRevoke({ network: "testnet", hl: w.hl });
  w.exchange.length = 0;
  w.openOrders = [{ coin: "ETH", side: "B", limitPx: "2900.0", sz: "0.01", oid: 42, timestamp: Date.now(), origSz: "0.01" }];
  const all = await perpsClose({ all: true }, w.deps);
  assert.deepEqual(w.exchange.map((x) => [x.action.type, x.signer]), [["cancel", main], ["order", main]]);
  assert.deepEqual(all.closed.map((c) => c.outcome), ["filled"]);
  assert.equal(w.positions.length, 0);
  assert.ok(stopShown(), "none of it ended the stop");
});

test("after a revoke, close-all cancels with the wallet's own key, then closes without the builder field", async () => {
  const { w, main } = await revokedWithPosition();
  w.positions.push({ coin: "ETH", szi: "-0.03", positionValue: "90.0", leverage: { type: "isolated", value: 2 } });
  w.openOrders = [{ coin: "ETH", side: "B", limitPx: "2900.0", sz: "0.01", oid: 42, timestamp: Date.now(), origSz: "0.01" }];
  const r = await perpsClose({ all: true }, w.deps);
  assert.deepEqual(w.exchange.map((x) => x.action.type), ["cancel", "order", "order"]);
  for (const x of w.exchange) assert.equal(x.signer, main);
  assert.deepEqual(w.exchange[0].action.cancels, [{ a: 4, o: 42 }]);
  assert.equal(r.canceled[0].result, "canceled");
  for (const o of orders(w)) {
    assert.equal("builder" in o.action, false);
    assert.equal(o.action.orders[0].r, true);
  }
  assert.deepEqual(r.closed.map((c) => c.outcome), ["filled", "filled"]);
  assert.equal(w.positions.length, 0);
  assert.equal(perpTotals().orders, 1, "closes never count as opening orders");
});

test("an expired trading key: the close is signed with the wallet's own key; a tampered perps.json is still refused", async () => {
  const { w, main } = await ready();
  await perpsOpen(BUY, {}, w.deps);
  w.exchange.length = 0;
  const r = await perpsClose({ market: "BTC" }, { ...w.deps, now: Date.now() + 31 * DAY });
  assert.equal(r.signed_by, "main");
  assert.equal(orders(w)[0].signer, main);
  assert.deepEqual(orders(w)[0].action.builder, { b: HL_BUILDER_ADDRESS.toLowerCase(), f: 50 }, "the approval still reads 0.05%: the builder stays");
  // perps.json edited by hand: refused, nothing signed (the main key is not a way around a broken seal).
  w.positions.push({ coin: "BTC", szi: "0.002", positionValue: "96.4", leverage: { type: "isolated", value: 2 } });
  writeFileSync(paths.perps(), readFileSync(paths.perps(), "utf8").replace('"schema"', '"x": 1, "schema"'));
  w.exchange.length = 0;
  assert.match(await rules(() => perpsClose({ market: "BTC" }, w.deps)), /tamper/);
  assert.equal(w.exchange.length, 0);
});

test("close and close-all still fill while the ledger is frozen (opening stays refused) and after a repair, which pauses nothing", async () => {
  const { inspect } = await import("../src/integrity.js");
  const { w } = await ready();
  await perpsOpen(BUY, {}, w.deps);
  await perpsOpen({ ...BUY, market: "ETH", size: "0.03", leverage: "2" }, {}, w.deps);
  assert.deepEqual(w.positions.map((p) => p.coin).sort(), ["BTC", "ETH"]);
  // Frozen: a line added by hand breaks the ledger's chain. Opening is refused; a close still goes out and fills.
  writeFileSync(paths.ledger(), readFileSync(paths.ledger(), "utf8") + '{"kind":"send","usd":1,"status":"submitted"}\n');
  assert.ok(inspect().problems.some((p) => p.rule === "ledger_tampered"));
  assert.match(await rules(() => perpsOpen(BUY, {}, w.deps)), /ledger_tampered/);
  w.exchange.length = 0;
  const frozen = await perpsClose({ market: "BTC" }, w.deps);
  assert.deepEqual(frozen.closed.map((c) => [c.market, c.outcome]), [["BTC", "filled"]]);
  assert.equal(orders(w)[0].action.orders[0].r, true, "reduce-only");
  // The owner's repair ends the freeze and starts no pause. close-all closes everything left, and opening works again.
  repair();
  const s = inspect();
  assert.equal(s.problems.length, 0);
  assert.ok(!s.paused, "the repair pauses nothing");
  w.exchange.length = 0;
  w.openOrders = [{ coin: "ETH", side: "B", limitPx: "2900.0", sz: "0.01", oid: 42, timestamp: Date.now(), origSz: "0.01" }];
  const after = await perpsClose({ all: true }, w.deps);
  assert.deepEqual(w.exchange.map((x) => x.action.type), ["cancel", "order"]);
  assert.deepEqual(after.closed.map((c) => [c.market, c.outcome]), [["ETH", "filled"]]);
  assert.deepEqual(w.positions, []);
  assert.equal((await perpsOpen(BUY, {}, w.deps)).outcome, "filled");
});

test("a pending opening order does not stop a close (and the close does not resolve it blindly)", async () => {
  const { w } = await ready();
  await perpsOpen(BUY, {}, w.deps); // a BTC position
  w.orderMode = "unknown";
  const e = await perpsOpen(BUY, {}, w.deps).catch((x) => x);
  assert.ok(e instanceof Pending);
  assert.equal(perpTotals().pending.length, 1);
  assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "perp_outcome_pending");
  w.orderMode = "fill";
  const r = await perpsClose({ market: "BTC" }, w.deps);
  assert.equal(r.closed[0].outcome, "filled");
  assert.equal(orders(w).at(-1).action.orders[0].r, true);
  assert.match(r.notes.join(" "), /still have an unknown outcome/);
  assert.equal(perpTotals().pending.length, 1, "the opening order stays pending and counted");
});

test("close-all with three markets: one pending, one refused, one filled: every outcome kept, printed and in --json", async () => {
  const { w } = await ready();
  w.positions = [
    { coin: "BTC", szi: "0.002", positionValue: "96.4", leverage: { type: "isolated", value: 2 } },
    { coin: "ETH", szi: "-0.03", positionValue: "90.0", leverage: { type: "isolated", value: 2 } },
    { coin: "SOL", szi: "0.5", positionValue: "75.0", leverage: { type: "isolated", value: 2 } },
  ];
  w.orderModeFor = { ETH: "unknown" };
  // SOL: the signer's closed list refuses its order (a Refused from send), which must not stop or hide the others.
  const send = w.hl.send.bind(w.hl);
  const hl = { ...w.hl, send: (args) => (args.action.type === "order" && args.action.orders[0].a === 0 ? Promise.reject(new Refused([{ rule: "hl_action_not_allowed", message: "refused for the test", limit: null, observed: null }])) : send(args)) };
  const e = await perpsClose({ all: true }, { ...w.deps, hl }).catch((x) => x);
  assert.ok(e instanceof Pending, e.message);
  assert.doesNotMatch(e.message, /Do NOT retry/);
  assert.match(e.message, /running the close again is fine while the position is still open; `sato-agent perps positions` shows what is left\. Not if the position was opened again on purpose: the close would close that too\./);
  assert.match(e.message, /no new perp order is opened/);
  assert.doesNotMatch(e.message, /stays counted/);
  const by = Object.fromEntries(e.result.closed.map((c) => [c.market, c.outcome]));
  assert.deepEqual(by, { BTC: "filled", ETH: "pending", SOL: "refused" });
  const text = e.lines.join("\n");
  for (const m of ["BTC: sell", "ETH: buy", "SOL: sell"]) assert.ok(text.includes(m), m);
  assert.match(text, /hl_action_not_allowed/);
  // A pending OPEN keeps "Do NOT retry" (a fresh folder: the pending close above holds openings back here).
  const { w: w2 } = await ready();
  w2.orderMode = "unknown";
  const o = await perpsOpen(BUY, {}, w2.deps).catch((x) => x);
  assert.match(o.message, /Do NOT retry/);
  assert.ok(o.lines.join("\n").includes(o.result.cloid));
  // The CLI prints the lines and puts `result` in --json (exit 4).
  const bin = readFileSync(new URL("../bin/sato-agent.js", import.meta.url), "utf8");
  assert.match(bin, /instanceof Pending\) return machine\.fail\([^\n]*result: err\.result/);
  assert.match(bin, /instanceof Pending\) \{[\s\S]{0,300}err\.lines\.join/);
});

test("--json after a signed leverage update or signed cancels: never 'nothing was signed', and the next step reads the positions (the orders, once an order may have been sent)", async () => {
  const looks = (doc) => assert.deepEqual([doc.sato_agent.next.action, doc.sato_agent.next.args], ["check_outcome", ["perps", "positions", "--json"]]);
  const { w } = await ready();
  w.leverageMode = "err";
  const refused = jsonOf(["perps", "open"], await perpsOpen(BUY, {}, w.deps).catch((e) => e));
  assert.deepEqual([refused.sato_agent.result, refused.sato_agent.error.code], ["refused", "hl_refused"]);
  assert.doesNotMatch(JSON.stringify(refused), NOTHING_HAPPENED);
  assert.match(refused.sato_agent.error.message, /already signed the leverage update.*No order was signed/s);
  looks(refused);
  // Its answer was lost: the leverage may have changed. Not told to try again.
  w.leverageMode = "lost";
  const lost = await perpsOpen(BUY, {}, w.deps).catch((e) => e);
  assert.match(lost.message, /then try again\.$/, "the text output keeps its sentence");
  const doc = jsonOf(["perps", "open"], lost);
  assert.equal(doc.sato_agent.result, "unknown");
  assert.doesNotMatch(JSON.stringify(doc), /try again/i);
  looks(doc);
  // The order after a leverage update that went through: a refusal here is part way too.
  w.leverageMode = null;
  const send = w.hl.send.bind(w.hl);
  const no = () => Promise.reject(new Refused([{ rule: "hl_action_not_allowed", message: "refused for the test", limit: null, observed: null }]));
  const order = await perpsOpen(BUY, {}, { ...w.deps, hl: { ...w.hl, send: (a) => (a.action.type === "order" ? no() : send(a)) } }).catch((e) => e);
  assert.ok(order instanceof Refused, order.message);
  assert.match(jsonOf(["perps", "open"], order).sato_agent.error.message, /already signed the leverage update/);
  // The order was sent, then the ledger could not be written: `perps orders` is the command that asks by client order id.
  const sent = w.exchange.length;
  const broken = async (a) => {
    const answer = await send(a);
    if (a.action.type === "order") {
      renameSync(paths.ledger(), `${paths.ledger()}.aside`);
      mkdirSync(paths.ledger());
    }
    return answer;
  };
  const after = await perpsOpen(BUY, {}, { ...w.deps, hl: { ...w.hl, send: broken } }).catch((e) => e);
  rmdirSync(paths.ledger());
  renameSync(`${paths.ledger()}.aside`, paths.ledger());
  assert.ok(after instanceof Error && !(after instanceof Refused) && !(after instanceof Pending), String(after));
  assert.deepEqual(w.exchange.slice(sent).map((x) => x.action.type), ["updateLeverage", "order"], "one order, sent once");
  const cut = jsonOf(["perps", "open"], after);
  assert.deepEqual([cut.sato_agent.next.action, cut.sato_agent.next.args], ["check_outcome", ["perps", "orders", "--json"]]);
  assert.doesNotMatch(JSON.stringify(cut), NOTHING_HAPPENED);
  // close-all: the first 50 cancels were signed, the next batch is refused.
  const many = await ready();
  many.w.openOrders = Array.from({ length: 51 }, (_, i) => ({ coin: "BTC", oid: i + 1, side: "B", limitPx: "1", sz: "1" }));
  const go = many.w.hl.send.bind(many.w.hl);
  let batches = 0;
  const half = await perpsClose({ all: true }, { ...many.w.deps, hl: { ...many.w.hl, send: (a) => (a.action.type === "cancel" && batches++ ? no() : go(a)) } }).catch((e) => e);
  assert.ok(half instanceof Refused, half.message);
  const part = jsonOf(["perps", "close-all"], half);
  assert.match(part.sato_agent.error.message, /already signed cancels of open orders/);
  looks(part);
});

test("an order the kit refused before signing stays a refusal when the ledger cannot be written either: nothing left, so it never may have gone through", async () => {
  const { w } = await ready();
  const send = (a) => {
    if (a.action.type !== "order") return w.hl.send(a);
    chmodSync(paths.ledger(), 0o400);
    return Promise.reject(new Refused([{ rule: "hl_action_not_allowed", message: "refused for the test", limit: null, observed: null }]));
  };
  const e = await perpsOpen(BUY, {}, { ...w.deps, hl: { ...w.hl, send } })
    .catch((x) => x)
    .finally(() => chmodSync(paths.ledger(), 0o600));
  assert.ok(e instanceof Refused && e.outcome === undefined, String(e));
  assert.equal(perpLines().at(-1).status, "signed", "the row stays open: `perps orders` asks Hyperliquid before a new order is opened");
  assert.equal(perpLines().at(-1).reason, undefined, "the write that was meant to fail did fail");
});

test("--json: a perps close whose outcome is unknown says to look at the positions, then that the close may be repeated", async () => {
  const { w } = await ready();
  w.positions = [{ coin: "BTC", szi: "0.002", positionValue: "96.4", leverage: { type: "isolated", value: 2 } }];
  w.orderMode = "unknown";
  const e = await perpsClose({ market: "BTC" }, w.deps).catch((x) => x);
  assert.ok(e instanceof Pending);
  const { next, result } = jsonOf(["perps", "close"], e).sato_agent;
  assert.equal(result, "unknown");
  assert.deepEqual(next.args, ["perps", "positions", "--json"]);
  assert.match(next.message, /positions first.*still open.*may be run again.*reduce-only/);
  assert.doesNotMatch(next.message, /Do not send it again/);
  // An open keeps the rule.
  w.positions = [];
  const { w: w2 } = await ready();
  w2.orderMode = "unknown";
  assert.match(jsonOf(["perps", "open"], await perpsOpen(BUY, {}, w2.deps).catch((x) => x)).sato_agent.next.message, /Do not send it again/);
});

test("a close where a target did not fill is never exit 0: all_closed false for rejected, refused and not sent; true only when all filled", async () => {
  const { w } = await ready();
  const three = () => [
    { coin: "BTC", szi: "0.002", positionValue: "96.4", leverage: { type: "isolated", value: 2 } },
    { coin: "ETH", szi: "-0.03", positionValue: "90.0", leverage: { type: "isolated", value: 2 } },
    { coin: "SOL", szi: "0.5", positionValue: "75.0", leverage: { type: "isolated", value: 2 } },
  ];
  // BTC fills, ETH is rejected by Hyperliquid (no match), SOL is refused by the kit before sending.
  w.positions = three();
  w.orderModeFor = { ETH: "error" };
  const send = w.hl.send.bind(w.hl);
  const hl = { ...w.hl, send: (args) => (args.action.type === "order" && args.action.orders[0].a === 0 ? Promise.reject(new Refused([{ rule: "hl_action_not_allowed", message: "refused for the test", limit: null, observed: null }])) : send(args)) };
  const r = await perpsClose({ all: true }, { ...w.deps, hl });
  assert.deepEqual(Object.fromEntries(r.closed.map((c) => [c.market, c.outcome])), { BTC: "filled", ETH: "rejected", SOL: "refused" });
  assert.equal(r.all_closed, false);
  assert.equal(run.perpsCloseExitCode(r), 1);
  assert.match(perpsCloseLines(r).join("\n"), /NOT every position was closed: ETH \(rejected\), SOL \(refused\)/);
  // One market, rejected: the same.
  w.positions = three();
  w.orderModeFor = { BTC: "error" };
  const one = await perpsClose({ market: "BTC" }, w.deps);
  assert.equal(one.closed[0].outcome, "rejected");
  assert.equal(one.all_closed, false);
  assert.equal(run.perpsCloseExitCode(one), 1);
  // Not sent (no price for the market just now).
  w.positions = three();
  w.orderModeFor = {};
  const mids = w.mids;
  w.mids = { ...mids, SOL: undefined };
  const ns = await perpsClose({ market: "SOL" }, { ...w.deps, hl: hlClient({ network: "testnet", fetchImpl: w.fetchImpl }) });
  w.mids = mids;
  assert.equal(ns.closed[0].outcome, "not_sent");
  assert.equal(ns.all_closed, false);
  assert.equal(run.perpsCloseExitCode(ns), 1);
  // Every target filled (and close-all with nothing left to close): exit 0, no warning line.
  w.positions = three();
  const ok = await perpsClose({ all: true }, w.deps);
  assert.equal(ok.all_closed, true);
  assert.equal(run.perpsCloseExitCode(ok), 0);
  assert.doesNotMatch(perpsCloseLines(ok).join("\n"), /NOT every position/);
  const none = await perpsClose({ all: true }, w.deps);
  assert.deepEqual(none.closed, []);
  assert.equal(none.all_closed, true);
  // The CLI sets the exit code from it, in --json mode too.
  assert.match(cliSource(), /const r = await perpsClose\([^\n]*\n[^\n]*\n\s*process\.exitCode = perpsCloseExitCode\(r\) \|\| process\.exitCode;\n\s*return out\(perpsCloseLines\(r\)/);
});

test("close band: left out it is the owner's cap or the kit's 100 bps; above the owner's cap is refused; a close never asks", async () => {
  const { w } = await ready({ slippage: null });
  const position = () => [{ coin: "BTC", szi: "0.002", positionValue: "96.4", leverage: { type: "isolated", value: 2 } }];
  w.positions = position();
  const d = await perpsClose({ market: "BTC" }, w.deps);
  assert.deepEqual([d.band_bps, d.band_source, d.closed[0].outcome], [100, "the kit's default", "filled"]);
  w.positions = position();
  const r = await perpsClose({ market: "BTC", slippageBps: "50" }, w.deps);
  assert.equal(r.band_bps, 50);
  assert.equal(r.band_source, "--slippage-bps");
  assert.equal(r.closed[0].limit_px, "47960"); // 50 bps under the mid 48200.5, rounded toward it
  // A wide band with no cap goes out with no question, and says what it may cost.
  w.positions = position();
  const wide = await perpsClose({ market: "BTC", slippageBps: "2000" }, w.deps);
  assert.deepEqual([wide.band_bps, wide.closed[0].outcome], [2000, "filled"]);
  assert.deepEqual(wide.warnings.map((x) => x.code), ["perp_slippage"]);
  assert.equal(run.closeBand({ max_slippage_bps: 100 }, null).band, 100);
  assert.throws(() => run.closeBand({ max_slippage_bps: 100 }, 200), /owner's cap of 100/);
  assert.equal(run.closeBand({ max_slippage_bps: 1500 }, null).band, 500);
  assert.equal(run.closeBand({ max_slippage_bps: 1500 }, 800).band, 800);
  assert.equal(run.closeBand(null, null).band, 100);
});

test("an owner max_slippage_bps over 1000 is the owner's own cap: the kit has no lower one, the cap still binds, and Sato Hub is asked for at most 1000", async () => {
  const { w } = await ready({ slippage: "1500" });
  const ctx = { coin: "BTC", leverage: 2, marketMax: 40, notional: 10, band: 1500, totals: { orders: 0, opened_notional_usd: 0 }, account: { equity: 150, open_notional: 0 } };
  assert.deepEqual(run.openLimitRefusals(loadPolicy(), ctx), []);
  assert.deepEqual(run.openLimitRefusals(loadPolicy(), { ...ctx, band: 1501 }).map((r) => r.rule), ["perp_price_band"]);
  assert.equal(await rules(() => perpsOpen({ ...BUY, slippageBps: "1600" }, {}, w.deps)), "perp_price_band");
  assert.equal(w.exchange.length, 0);
  const e = await perpsOpen({ ...BUY, size: "0.001", slippageBps: "1200" }, {}, w.deps).catch((x) => x);
  assert.ok(e instanceof NeedsApproval, String(e));
  assert.equal(w.exchange.length, 0);
  const r = await perpsOpen({ ...BUY, size: "0.001", slippageBps: "1200" }, { approve: e.approval.code }, w.deps);
  assert.equal(r.outcome, "filled");
  assert.equal(w.plans.at(-1).q.slippage_bps, "1000");
});

test("pending orders are resolved on their own network only; totals and caps are per network", async () => {
  const { w } = await ready();
  // A mainnet order whose outcome is unknown, from an earlier run (hand-written as the ledger records it).
  const { recordPerp } = await import("../src/ledger.js");
  const old = recordPerp({ status: "reserved", network: "mainnet", coin: "BTC", asset: 3, sz_decimals: 5, side: "buy", reduce_only: false, size: "0.002", limit_px: "48682", leverage: 2, notional_usd: 97.364, cloid: "0x" + "cd".repeat(16), builder: HL_BUILDER_ADDRESS, fee_tenths_bps: 50, route_id: null });
  recordPerp({ id: old.id, status: "signed", nonce: Date.now() - 3600_000, expires_after: Date.now() - 3600_000 + 60_000 });
  recordPerp({ id: old.id, status: "pending", network: "mainnet" });
  assert.equal(perpTotals(Date.now(), undefined, "testnet").pending.length, 0);
  assert.equal(perpTotals(Date.now(), undefined, "mainnet").pending.length, 1);
  assert.equal(perpTotals(Date.now(), undefined, "mainnet").opened_notional_usd, 97.364);
  // A testnet open is not blocked by it, never asks testnet about it, and never marks it never_placed.
  const r = await perpsOpen(BUY, {}, w.deps);
  assert.equal(r.outcome, "filled");
  assert.equal(w.info.filter((t) => t === "orderStatus").length, 0);
  const { resolved, still, other } = await resolvePending(w.hl, loadWallet().evm.address, perpTotals(Date.now()).pending, { now: Date.now() });
  assert.deepEqual([resolved.length, still.length, other.length], [0, 0, 1]);
  assert.ok(!perpLines().some((l) => l.id === old.id && l.status === "never_placed"));
  assert.equal(perpTotals(Date.now(), undefined, "mainnet").pending.length, 1, "still pending");
  // Testnet notional never uses up the mainnet cap (and the other way round): testnet shows only its own order.
  assert.equal(perpTotals(Date.now(), undefined, "testnet").opened_notional_usd, 96.401);
});

test("the plan's signature is checked against the clock at verify time, not the command's start", async () => {
  const { w } = await ready();
  let offset = 0;
  const clock = () => Date.now() + offset;
  // Every Hyperliquid read takes 10 s (fake time): about 50 s pass before the plan is fetched; Sato Hub signs at that time.
  const slow = hlClient({ network: "testnet", fetchImpl: async (url, init) => {
    if (String(url).endsWith("/info")) offset += 10_000;
    return w.fetchImpl(url, init);
  } });
  w.hub.signedAtFn = () => new Date(clock()).toISOString();
  const r = await perpsOpen(BUY, {}, { ...w.deps, hl: slow, now: Date.now(), clock, verifySignature: (b, opts) => verifyHubSignature(b, { ...opts, jwks: JWKS, pinned: pinnedFromJwks(JWKS) }) });
  assert.ok(offset > 30_000, `reads took ${offset / 1000} s`);
  assert.equal(r.outcome, "filled");
  // With the start time instead, the same plan would look 30+ s in the future: refused.
  w.hub.signedAt = new Date(Date.now() + offset).toISOString();
  w.hub.signedAtFn = null;
  await assert.rejects(verifyHubSignature(JSON.parse(await (await w.hubFetch(`${ORIGIN}/api/route/perp?market=BTC&side=buy&size=0.002&leverage=2&slippage_bps=100`, { headers: {} })).text()),{ maxAgeMs: 120_000, now: Date.now(), jwks: JWKS, pinned: pinnedFromJwks(JWKS) }), /future/);
});

test("the rolling 24 hours: an order older than a day stops counting", async () => {
  const { w } = await ready();
  for (let i = 0; i < 3; i++) await perpsOpen(BUY, {}, w.deps);
  assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "max_perp_notional_per_day");
  const later = Date.now() + 24 * 3600_000 + 60_000;
  assert.equal(perpTotals(later).opened_notional_usd, 0);
  assert.equal(perpTotals(later).orders, 0);
  // Just inside the window, all three still count.
  assert.equal(perpTotals(Date.now() + 23 * 3600_000).orders, 3);
});

test("the under-ledger-lock re-check catches a policy tightened while the command was running", async () => {
  const { w } = await ready();
  // The owner tightens the per-order cap while the plan is being fetched (after every early check passed).
  const hubFetch = w.hubFetch;
  const deps = { ...w.deps, fetchImpl: async (url, init) => {
    if (String(url).includes("/api/route/perp")) setPolicy({ perpMaxOrder: "50" }); // a tightening: at once
    return hubFetch(url, init);
  } };
  const e = await perpsOpen(BUY, {}, deps).catch((x) => x);
  assert.deepEqual(e.refusals?.map((r) => r.rule), ["max_perp_notional_per_order"]);
  assert.equal(orders(w).length, 0, "nothing signed");
  assert.equal(perpLines().length, 0, "nothing reserved");
  // And a revoke mid-command (perps off) is honoured the same way.
  setPolicy({ perpMaxOrder: "100" });
  raisesTakeEffect();
  const deps2 = { ...w.deps, fetchImpl: async (url, init) => {
    if (String(url).includes("/api/route/perp")) setPolicy({ perps: "off" });
    return hubFetch(url, init);
  } };
  assert.match(await rules(() => perpsOpen(BUY, {}, deps2)), /perps_not_enabled/);
  assert.equal(orders(w).length, 0);
});

test("roundSz and limitPxWithin edges", () => {
  const { roundSz, limitPxWithin, bandBps } = run;
  // Sizes: truncated as written, never rounded up; 0-decimal assets; exponent numbers; leading zeros; dust is "0".
  assert.equal(roundSz("0.99999999999999999", 5), "0.99999");
  assert.equal(roundSz(0.99999999999999999, 5), "1"); // a NUMBER that already is 1 (the float read happened before)
  assert.equal(roundSz("1.005", 3), "1.005");
  assert.equal(roundSz("1000", 0), "1000");
  assert.equal(roundSz("12.9", 0), "12");
  assert.equal(roundSz("007.50", 2), "7.5");
  assert.equal(roundSz(1e-19, 5), "0");
  assert.equal(roundSz("0.000000000000000000100", 5), "0");
  assert.equal(roundSz(1.5e-5, 5), "0.00001");
  assert.equal(roundSz(1e21, 0), "1000000000000000000000");
  assert.equal(roundSz("abc", 2), "0");
  assert.equal(roundSz("-1", 2), "0");
  // Prices: 5 significant figures, at most 6 − szDecimals decimals, rounded TOWARD the mid (buys down, sells up).
  assert.equal(limitPxWithin(48200.5, true, 100, 5), "48682");
  assert.equal(limitPxWithin(48200.5, false, 100, 5), "47719");
  assert.equal(limitPxWithin(99000, true, 100, 0), "99990"); // 99990 exactly: 5 sig figs
  assert.equal(limitPxWithin(99500, true, 100, 0), "100490"); // past 100000: the step is 10
  assert.equal(limitPxWithin(101000, false, 100, 0), "99990"); // a sell below 100000: back to a step of 1
  assert.equal(limitPxWithin(1.2345678, true, 0, 2), "1.2345"); // 4 decimals (6 − 2) and 5 sig figs
  assert.equal(limitPxWithin(1.2345678, false, 0, 2), "1.2346");
  assert.equal(limitPxWithin(0.123456, true, 50, 0), "0.12407"); // low price: 5 sig figs inside 6 decimals
  assert.equal(limitPxWithin(0.0000123456, true, 100, 0), "0.000012"); // 6 decimals win over 5 sig figs
  assert.ok(bandBps("0.000012", 0.0000123456) > 100, "too coarse a grid: the band check refuses it");
  assert.equal(limitPxWithin(0.0000123456, false, 100, 0), "0.000013");
  assert.equal(limitPxWithin(5, false, 10_000, 0), null); // a sell band of 100%: no price
  for (const [mid, dec] of [[48200.5, 5], [3000.1, 4], [150.123, 2], [0.5123, 0], [123456.7, 3]]) {
    for (const isBuy of [true, false]) {
      const px = limitPxWithin(mid, isBuy, 37, dec);
      assert.ok(bandBps(px, mid) <= 37 + 1e-9, `${mid} ${isBuy} ${px}`);
      assert.ok(isBuy ? Number(px) >= mid : Number(px) <= mid, `${mid} ${isBuy} ${px}: the limit sits on the side that fills`);
      const [, frac = ""] = px.split(".");
      assert.ok(frac.length <= 6 - dec, `${px} decimals`);
      assert.ok(px.replace(".", "").replace(/^0+/, "").replace(/0+$/, "").length <= 5 || !px.includes("."), `${px} sig figs`);
    }
  }
});

test("one perps action at a time: open and close wait for the perps lock", async () => {
  const { w } = await ready();
  await perpsOpen(BUY, {}, w.deps); // a position to close
  let opening;
  let closing;
  let inside;
  let sentWhileHeld;
  await withLock(async () => {
    opening = perpsOpen(BUY, {}, w.deps).catch((e) => e);
    closing = perpsClose({ market: "BTC" }, w.deps).catch((e) => e);
    inside = await Promise.race([opening.then(() => "ran"), closing.then(() => "ran"), new Promise((r) => setTimeout(() => r("waited"), 400))]);
    sentWhileHeld = orders(w).length;
  }, { name: "perps" });
  assert.equal(inside, "waited");
  assert.equal(sentWhileHeld, 1, "nothing sent while another perps action held the lock");
  const [r, c] = await Promise.all([opening, closing]);
  assert.equal(r.outcome, "filled", r.message);
  assert.ok(c.closed?.length === 1 || /no open BTC position/.test(c.message ?? ""), c.message);
  assert.equal(orders(w).length, c.closed ? 3 : 2);
});

test("revoke sets perps_off BEFORE it waits for the perps lock (a slow enable or trade cannot keep perps on)", async () => {
  const { w } = await ready();
  assert.equal(loadPolicy().perps_off, false);
  let revoking;
  let offWhileHeld;
  await withLock(async () => {
    revoking = perpsRevoke({ network: "testnet", hl: w.hl });
    // Waited for, not slept on: a revoke that set this only after the lock could not set it while the lock is held here.
    for (const end = Date.now() + 10_000; !loadPolicy({ unverified: true }).perps_off && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
    offWhileHeld = loadPolicy({ unverified: true }).perps_off;
    assert.equal(w.exchange.length, 0, "nothing on Hyperliquid while the lock is held");
  }, { name: "perps" });
  assert.equal(offWhileHeld, true, "perps were off while revoke still waited for the lock");
  const rep = await revoking;
  assert.match(rep.policy, /perps off/);
  // And an open that had the lock sees it: refused.
  assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "perps_not_enabled");
});

test("the perps lock times out: revoke says perps are off but keys and fee are not revoked yet (run it again); a close says another command is running", async () => {
  const { PlainError } = await import("../src/errors.js");
  const { w } = await ready();
  await perpsOpen(BUY, {}, w.deps); // a position to close
  const keyBefore = JSON.parse(readFileSync(paths.perps(), "utf8")).networks.testnet.agent.address;
  let rev;
  let cls;
  await withLock(async () => {
    rev = await perpsRevoke({ network: "testnet", hl: w.hl, lockWaitMs: 200 }).catch((e) => e);
    cls = await perpsClose({ market: "BTC" }, { ...w.deps, lockWaitMs: 200 }).catch((e) => e);
  }, { name: "perps" });
  // Revoke: the partial state, plainly, and a non-zero exit (PlainError = exit 1).
  assert.ok(rev instanceof PlainError, String(rev));
  assert.match(rev.message, /perps revoke did not finish/);
  assert.match(rev.message, /Done: perps off \(in force now\), so no new perp order is opened/);
  assert.match(rev.message, /NOT done yet: the trading keys are not retired on this computer, the jurisdiction confirmation is not cleared, and Sato Hub's builder fee approval is not set to 0% on Hyperliquid/);
  assert.match(rev.message, /Run `sato-agent perps revoke` again/);
  assert.equal(loadPolicy({ unverified: true }).perps_off, true, "perps are off");
  const s = JSON.parse(readFileSync(paths.perps(), "utf8"));
  assert.equal(s.networks.testnet.agent.address, keyBefore, "the key is not retired yet (so the message is true)");
  assert.equal(w.fee, 50, "the fee approval is untouched on Hyperliquid");
  // Close: nothing sent, says another command is running and to try again.
  assert.ok(cls instanceof PlainError, String(cls));
  assert.match(cls.message, /perps close did not start: another perps command \(most likely an order being opened, or perps enable or revoke\) kept running/);
  assert.match(cls.message, /Nothing was sent\. Run the close again in a moment/);
  assert.equal(w.exchange.filter((x) => x.action.type === "order").length, 1, "only the open was ever sent");
  // Run again with the lock free: both finish.
  const done = await perpsRevoke({ network: "testnet", hl: w.hl });
  assert.equal(done.retired.length, 1);
  assert.match(done.builder_fee, /set to 0%/);
  const closed = await perpsClose({ market: "BTC" }, w.deps);
  assert.equal(closed.all_closed, true);
});

/** Words that would say more about a report than that it was sent. */
const CLAIMS_RECORDED = /\brecorded\b|\bsaved\b|\baccepted\b|\breceived\b|\bconfirmed\b|receipt/i;

/** A Sato Hub on this computer that does one thing with a report, so that the kit's real `fetch` is what is tested. */
async function reportHub(mode, onHang) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    if (mode === "hang") return void onHang();
    if (mode === "drop") return void req.socket.destroy();
    if (mode === "redirect") return void res.writeHead(307, { location: "/elsewhere" }).end();
    res.writeHead(mode).end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { hits, close: () => (server.closeAllConnections(), new Promise((done) => server.close(done))), post: (url, init) => fetch(`${base}${new URL(url).pathname}`, init) };
}

test("the report to Sato Hub: 204, 4xx, 5xx, a timeout, a dropped connection and a redirect never change the order, the exit or the next step", async (t) => {
  // The report's time limit is set to 150 ms for the hanging hub only, and comes up when that hub has the report: not by the clock,
  // which a busy machine can run out first. Every other hub answers within the kit's own limit.
  let limit;
  const real = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => (ms === 150 ? limit.signal : real.call(AbortSignal, ms)));
  const CASES = [
    [204, { result: "sent", http_status: 204 }],
    [400, { result: "failed", reason: "http_400", http_status: 400 }],
    [429, { result: "failed", reason: "http_429", http_status: 429 }],
    [503, { result: "failed", reason: "http_503", http_status: 503 }],
    ["hang", { result: "failed", reason: "timeout" }],
    ["drop", { result: "failed", reason: "no_answer" }],
    ["redirect", { result: "failed", reason: "redirect" }],
  ];
  for (const orderMode of ["fill", "error", "unknown"]) {
    let first = null;
    for (const [mode, report] of CASES) {
      const label = `order ${orderMode}, report ${mode}`;
      const { w } = await ready();
      w.orderMode = orderMode;
      limit = new AbortController();
      const hub = await reportHub(mode, () => limit.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
      const fetchImpl = (url, init) => (new URL(url).pathname === "/api/route/receipt" ? hub.post(url, init) : w.hubFetch(url, init));
      const got = await perpsOpen(BUY, {}, { ...w.deps, fetchImpl, ...(mode === "hang" ? { receiptTimeoutMs: 150 } : {}) }).catch((e) => e);
      await hub.close();
      assert.equal(got instanceof Pending, orderMode === "unknown", `${label}: ${got}`);
      const r = got instanceof Error ? got.result : got;
      const lines = got instanceof Error ? got.lines : perpsOpenLines(got);
      // What the report proves, in words that claim no more.
      assert.deepEqual(r.sato_hub_report, report, label);
      assert.ok(!Object.hasOwn(r, "receipt"), label);
      const said = lines.filter((l) => /report/i.test(l));
      assert.equal(said.length, 1, `${label}: ${said.join(" | ")}`);
      assert.doesNotMatch(said[0], CLAIMS_RECORDED, label);
      if (report.result === "sent") assert.match(said[0], /Report to Sato Hub: sent\. This shows only that it arrived, not what Sato Hub did with it\. The order's result comes from Hyperliquid\./);
      else assert.ok(said[0].includes(`The report of order ${r.cloid} to Sato Hub failed (${report.reason})`) && said[0].includes("The order's result comes from Hyperliquid"), said[0]);
      // One order, one report, and nothing at the address a redirect names.
      assert.deepEqual(w.exchange.map((x) => x.action.type), ["updateLeverage", "order"], label);
      assert.deepEqual(hub.hits, ["POST /api/route/receipt"], label);
      // Everything about the order itself is what it is when the report arrives.
      const { cloid: _c, oid: _o, notes: _n, sato_hub_report: _r, ...order } = r;
      const doc = got instanceof Error ? jsonOf(["perps", "open"], got, { result: got.result }).sato_agent : null;
      const same = { order, totals: { ...perpTotals(), pending: perpTotals().pending.length }, ledger: perpLines().map((l) => l.status), doc: doc && { result: doc.result, exit_code: doc.exit_code, next: doc.next } };
      first ??= same;
      assert.deepEqual(same, first, label);
      if (doc) assert.deepEqual([doc.result, doc.exit_code, doc.next.args], ["unknown", 4, ["perps", "orders", "--json"]], label);
    }
  }
});

test("the report to Sato Hub: with no usable route id nothing is sent, and the output says so", async () => {
  const { w } = await ready();
  w.hub.mutate = (b) => ({ ...b, route_id: null });
  const r = await perpsOpen(BUY, {}, w.deps);
  assert.equal(r.outcome, "filled");
  assert.deepEqual(r.sato_hub_report, { result: "not_attempted", reason: "no_route_id" });
  assert.equal(w.receipts.length, 0);
  assert.ok(perpsOpenLines(r).join("\n").includes(`No report of order ${r.cloid} was sent to Sato Hub: the plan had no route id. The order's result comes from Hyperliquid.`));
  // An id the kit cannot use (from an edited or older ledger line): no request either.
  let asked = 0;
  for (const [id, reason] of [[undefined, "no_route_id"], [null, "no_route_id"], ["", "no_route_id"], [7, "bad_route_id"], [{}, "bad_route_id"], ["rt/../x", "bad_route_id"], ["rt a", "bad_route_id"], ["r".repeat(81), "bad_route_id"]]) {
    assert.deepEqual(await run.reportPerpOutcome(id, { status: "filled" }, { origin: ORIGIN, fetchImpl: async () => (asked++, { status: 204 }) }), { result: "not_attempted", reason }, String(id));
  }
  assert.equal(asked, 0);
  // An earlier order whose fate is learned now says it too; a close never has a route id and has nothing to say.
  const row = { id: "x", network: "testnet", status: "pending", coin: "BTC", asset: 3, side: "buy", size: "0.002", limit_px: "48682", sz_decimals: 5, cloid: `0x${"ab".repeat(16)}`, route_id: "rt a" };
  w.orderStatus[row.cloid] = { status: "order", order: { status: "filled", order: { origSz: "0.002", sz: "0.0", limitPx: "48682", oid: 9 } } };
  const notes = [];
  await resolvePending(w.hl, loadWallet().evm.address, [row, { ...row, reduce_only: true, route_id: undefined }], { notes, deps: w.deps });
  assert.deepEqual(notes, [`No report of order ${row.cloid} was sent to Sato Hub: its route id is malformed. The order's result comes from Hyperliquid.`]);
  assert.equal(w.receipts.length, 0);
});

/**
 * The real CLI, on a server of this process that plays Hyperliquid testnet and Sato Hub. `report`: how Sato Hub answers the report.
 * `brokenAfter`: what happens to the ledger the moment that action's answer is made: { type, how: "readonly" | "gone" }.
 */
async function perpsCli(w, args, { report = 204, brokenAfter = null } = {}) {
  const ledger = paths.ledger();
  // The one-time note about limits kept from an older version (test/carried-limits.test.js) was already shown in this folder.
  writeFileSync(join(dirname(ledger), "limits-shown.json"), '{"shown":0}\n');
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    try {
      if (req.url === "/api/route/receipt" && report !== 204) return void res.writeHead(report).end();
      const a = req.url.startsWith("/hl/") ? await w.fetchImpl(`https://api.hyperliquid-testnet.xyz${req.url.slice(3)}`, { body }) : await w.hubFetch(`${ORIGIN}${req.url}`, { body, headers: req.headers });
      if (brokenAfter && req.url === "/hl/exchange" && JSON.parse(body).action.type === brokenAfter.type) {
        if (brokenAfter.how === "readonly") chmodSync(ledger, 0o400);
        else if (!existsSync(`${ledger}.aside`)) {
          renameSync(ledger, `${ledger}.aside`);
          mkdirSync(ledger);
        }
      }
      const text = await a.text();
      res.writeHead(a.status, { "content-type": "application/json" }).end(a.status === 204 ? undefined : text);
    } catch {
      req.socket.destroy();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const pre = `import { register } from "node:module"; register(${JSON.stringify(new URL("./stubs/pin-test-key-hooks.mjs", import.meta.url).href)}); const real = fetch; const jwks = ${JSON.stringify(JSON.stringify(JWKS))};
    globalThis.fetch = async (u, i) => {
      if (String(u) === "https://satohub.ai/.well-known/jwks.json") return new Response(jwks);
      const to = String(u).replace("https://api.hyperliquid-testnet.xyz", "${base}/hl");
      if (!to.startsWith("${base}/")) throw new TypeError("network blocked in tests"); // never a real address
      return real(to, i);
    };`;
  const bin = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: process.env.SATO_AGENT_HOME, SATO_AGENT_HL_TESTNET: "1", SATO_AGENT_MCP_URL: `${base}/api/mcp`, SATO_TEST_HUB: JSON.stringify({ jwks: JWKS }) };
  const child = spawn(process.execPath, [`--import=data:text/javascript,${encodeURIComponent(pre)}`, bin, ...args], { env });
  const out = { stdout: "", stderr: "" };
  for (const s of ["stdout", "stderr"]) child[s].setEncoding("utf8").on("data", (t) => (out[s] += t));
  const [status] = await once(child, "close");
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  if (brokenAfter?.how === "readonly") chmodSync(ledger, 0o600);
  else if (brokenAfter) {
    rmdirSync(ledger);
    renameSync(`${ledger}.aside`, ledger);
  }
  return { status, ...out };
}
const OPEN = ["perps", "open", "--market", "BTC", "--side", "buy", "--size", "0.002", "--leverage", "2"];

test("the CLI: a filled order whose report failed exits 0, and only the note is different", async () => {
  for (const report of [204, 503]) {
    const { w } = await ready();
    const r = await perpsCli(w, OPEN, { report });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.match(r.stdout, /buy 0\.002 BTC, isolated 2x, .*: filled\./);
    assert.match(r.stdout, report === 204 ? /Report to Sato Hub: sent\./ : /Note: The report of order 0x[0-9a-f]{32} to Sato Hub failed \(http_503\)\. .*order's result comes from Hyperliquid and is not affected\./);
    assert.equal(orders(w).length, 1);
  }
});

test("the CLI: once an order may have left, a failure to write the ledger says it may have gone through, where to look, and not to run it again first", async () => {
  for (const how of ["readonly", "gone"]) {
    // `perps orders` reads the ledger too, so with a ledger that cannot be read it is `perps positions`.
    for (const [args, look] of [[OPEN, how === "gone" ? "perps positions" : "perps orders"], [["perps", "close", "--market", "BTC"], "perps positions"], [["perps", "close-all"], "perps positions"]]) {
      const label = `${args[1]}, ledger ${how}`;
      const { w } = await ready();
      if (args !== OPEN) await perpsOpen(BUY, {}, w.deps);
      const sent = orders(w).length;
      const r = await perpsCli(w, args, { brokenAfter: { type: "order", how } });
      assert.equal(orders(w).length, sent + 1, `${label}: one order went out`);
      assert.equal(perpLines().at(-1).status, "signed", `${label}: the order's result really could not be written`);
      assert.equal(r.status, 1, `${label}: the exit code --json reports for it too`);
      assert.match(r.stderr, /may have gone through/, label);
      assert.ok(r.stderr.includes(`Do not run it again before you look: \`sato-agent ${look}\``), `${label}: ${r.stderr}`);
      assert.doesNotMatch(r.stderr, /nothing was (signed|sent)|No order was (signed|sent)|try again/i, label);
      if (args !== OPEN) assert.match(r.stderr, /reduce-only.*not if the position was opened again on purpose/, label);
    }
  }
  // --json, for the same failure: the same exit code, `unknown`, and the same place to look.
  const { w } = await ready();
  const r = await perpsCli(w, [...OPEN, "--json"], { brokenAfter: { type: "order", how: "gone" } });
  const doc = JSON.parse(r.stdout).sato_agent;
  assert.deepEqual([r.status, doc.exit_code, doc.result, doc.next.args], [1, 1, "unknown", ["perps", "positions", "--json"]]);
  assert.doesNotMatch(r.stdout, NOTHING_HAPPENED);
  // The command it points to works without a ledger; the two others do not.
  const ledger = paths.ledger();
  renameSync(ledger, `${ledger}.aside`);
  mkdirSync(ledger);
  const exits = {};
  for (const sub of ["positions", "orders", "history"]) exits[sub] = (await perpsCli(w, sub === "history" ? ["history"] : ["perps", sub])).status;
  rmdirSync(ledger);
  renameSync(`${ledger}.aside`, ledger);
  assert.equal(exits.positions, 0);
  assert.ok(exits.orders !== 0 && exits.history !== 0, JSON.stringify(exits));
});

test("a leverage update answered with an HTTP error was signed and sent: `unknown`, as with an order, and no order goes out", async () => {
  const { w } = await ready();
  const fetchImpl = async (url, init) => {
    const r = await w.fetchImpl(url, init);
    return String(url).endsWith("/exchange") && JSON.parse(init.body).action.type === "updateLeverage" ? { ok: false, status: 429, text: async () => "Too many requests" } : r;
  };
  const err = await perpsOpen(BUY, {}, { ...w.deps, hl: hlClient({ network: "testnet", fetchImpl }) }).catch((e) => e);
  const doc = jsonOf(["perps", "open"], err).sato_agent;
  assert.deepEqual([doc.result, doc.exit_code], ["unknown", 1]);
  assert.match(doc.error.message, /did not confirm the leverage update \(Hyperliquid answered 429/);
  assert.deepEqual(doc.next.args, ["perps", "positions", "--json"]);
  assert.equal(orders(w).length, 0);
});

test("the CLI: a leverage update that was signed is said in text too, and close-all keeps the markets it closed when the ledger breaks", async () => {
  const a = await ready();
  a.w.leverageMode = "lost";
  const lost = await perpsCli(a.w, OPEN);
  assert.equal(lost.status, 1);
  assert.match(lost.stderr, /did not confirm the leverage update.*No order was sent/);
  assert.match(lost.stderr, /Do not run it again before you look: `sato-agent perps positions`/);
  assert.doesNotMatch(lost.stderr, /try again/);
  // The ledger can no longer be written when the second market's turn comes: the first result is not lost, and nothing more is sent.
  const { w } = await ready();
  await perpsOpen(BUY, {}, w.deps);
  await perpsOpen({ market: "ETH", side: "buy", size: "0.02", leverage: "2" }, {}, w.deps);
  const sent = orders(w).length;
  // The ledger turns read-only when ETH's closing line is about to be written: BTC's order has closed by then. (Every order is worked
  // out before the first is signed, so reading ETH's price no longer marks ETH's turn.)
  const append = fs.appendFileSync;
  const broken = mock.method(fs, "appendFileSync", (file, data, ...rest) => {
    if (String(data).includes('"coin":"ETH"') && String(data).includes('"reduce_only":true')) chmodSync(paths.ledger(), 0o400);
    return append.call(fs, file, data, ...rest);
  });
  const r = await perpsClose({ all: true }, w.deps).finally(() => {
    broken.mock.restore();
    chmodSync(paths.ledger(), 0o600);
  });
  assert.equal(orders(w).length, sent + 1);
  assert.deepEqual(r.closed.map((c) => [c.market, c.outcome]), [["BTC", "filled"], ["ETH", "not_sent"]]);
  assert.match(r.closed[1].why, /ledger could not be written/);
  assert.deepEqual(perpLines().filter((l) => l.reduce_only).map((l) => l.coin), ["BTC"], "the write that was meant to fail did fail: no line for ETH's close");
  assert.equal(run.perpsCloseExitCode(r), 1);
});

test("perp_report lines of earlier versions still read, and are never rewritten", async () => {
  const { w } = await ready();
  await perpsOpen(BUY, {}, w.deps);
  const before = JSON.stringify([perpTotals(), spentLast24h()]);
  for (const code of ["no_answer", "http_503"]) record({ kind: "perp_report", ref: perpLines()[0].id, route_id: "rt_perp_test_1", ok: false, code });
  const old = readFileSync(paths.ledger(), "utf8");
  assert.equal(JSON.stringify([perpTotals(), spentLast24h()]), before, "they count nowhere");
  assert.deepEqual(perpTotals().unreadable, []);
  const o = await perpsOrders(w.deps);
  assert.deepEqual(o.kit_orders.map((x) => x.status), ["filled"]);
  assert.equal((await perpsOpen(BUY, {}, w.deps)).outcome, "filled", "the ledger's chain is whole, so a new order opens");
  assert.ok(readFileSync(paths.ledger(), "utf8").startsWith(old));
});

test("the report's body: only the fields Sato Hub's perp report takes", async () => {
  const { w } = await ready();
  w.hub.receiptDown = true;
  const r = await perpsOpen(BUY, {}, w.deps);
  assert.equal(r.outcome, "filled");
  const line = JSON.parse(readFileSync(paths.ledger(), "utf8").trim().split("\n").at(-1));
  assert.deepEqual([line.kind, line.route_id, line.ok, line.code], ["perp_report", "rt_perp_test_1", false, "no_answer"], "a failed report leaves one line in the ledger");
  // From a word list, never free text.
  assert.deepEqual(perpReceiptBody("rt_1", { status: "never_placed", cloid: "0x" + "00".repeat(16), filled_size: "0" }), { kind: "perp", route_id: "rt_1", status: "failed", cloid: "0x" + "00".repeat(16), filled_size: "0" });
  assert.deepEqual(perpReceiptBody("rt_1", { status: "pending", cloid: "0x" + "00".repeat(16) }), { kind: "perp", route_id: "rt_1", status: "submitted", cloid: "0x" + "00".repeat(16) });
});

test("approval mode ask: opening waits for the owner's yes on this exact order", async () => {
  const { w } = await ready();
  setPolicy({ approval: "ask" });
  const e = await perpsOpen(BUY, {}, w.deps).catch((x) => x);
  assert.ok(e instanceof NeedsApproval);
  assert.equal(e.intent.cmd, "perps open");
  assert.ok(e.card.join(" ").includes(perpFeeSentence()));
  assert.equal(w.exchange.length, 0);
  const r = await perpsOpen(BUY, { approve: e.approval.code }, w.deps);
  assert.equal(r.outcome, "filled");
});

test("trading taken away while an approved opening is running: refused by its rule (exit 3), nothing sent, the code unused", async () => {
  const { w } = await ready();
  setPolicy({ approval: "ask" });
  const { approval } = await perpsOpen(BUY, {}, w.deps).catch((x) => x);
  w.info.push = (...asked) => {
    delete w.info.push;
    setPolicy({ modules: "payments" });
    return w.info.push(...asked);
  };
  const e = await perpsOpen(BUY, { approve: approval.code }, w.deps).catch((x) => x);
  assert.equal(e.refusals?.[0].rule, "module_not_enabled", String(e));
  assert.equal(w.exchange.length, 0);
  assert.ok(JSON.parse(readFileSync(paths.ledger().replace("ledger.jsonl", "approvals.json"), "utf8"))[approval.code]);
});

test("orders and positions are read-only and never print a key", async () => {
  const { w } = await ready();
  await perpsOpen(BUY, {}, w.deps);
  const files = () => [readFileSync(paths.perps(), "utf8"), readFileSync(paths.ledger(), "utf8"), readFileSync(paths.policy(), "utf8")];
  const before = files();
  const ex = w.exchange.length;
  const o = await perpsOrders(w.deps);
  const p = await perpsPositions(w.deps);
  assert.deepEqual(files(), before);
  assert.equal(w.exchange.length, ex);
  assert.equal(o.kit_orders[0].status, "filled");
  assert.equal(p.positions[0].market, "BTC");
  assert.equal(p.positions[0].liquidation_px, "24489.4972875226");
  const text = perpsOrdersLines(o).join("\n") + perpsPositionsLines(p).join("\n") + JSON.stringify(o) + JSON.stringify(p);
  const s = JSON.parse(readFileSync(paths.perps(), "utf8"));
  assert.ok(!text.includes(s.networks.testnet.agent.private_key.slice(2)));
  assert.ok(!text.includes(loadWallet().evm.privateKey?.slice?.(2) ?? "no-main-key-field"));
  assert.doesNotMatch(text, /unrealized|pnl/i);
});

test("docs and copy: every new command in the README with the risk and fee sentences; no banned words; the Grok skill names perps (v0.6.6)", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const readme = read("README.md");
  const start = readme.indexOf("## Perps on Hyperliquid");
  const perps = readme.slice(start, readme.indexOf("\n## ", start + 5));
  for (const cmd of ["perps open", "perps close", "perps close-all", "perps orders", "perps positions"]) assert.ok(perps.includes(cmd), cmd);
  assert.ok(perps.includes(PERPS_RISK));
  assert.ok(perps.includes(perpFeeSentence()), "the fee sentence, word for word");
  // The network words follow HL_MAINNET_ENABLED: the help is built from it, and the README's testnet-only paragraph must go when
  // it flips (notes/perps-mainnet-flip.md lists every place).
  assert.match(PERPS_HELP, HL_MAINNET_ENABLED ? /set up perps on Hyperliquid \(mainnet; testnet with SATO_AGENT_HL_TESTNET=1\)\. No limits are\s+needed/ : /perps on Hyperliquid \(testnet only in this build\)/);
  assert.doesNotMatch(PERPS_HELP, /opt-in/);
  if (HL_MAINNET_ENABLED) assert.doesNotMatch(perps, /testnet only|testnet-only build/i, "README still says testnet only");
  else assert.match(perps, /\*\*This build: testnet only\.\*\* .*`HL_MAINNET_ENABLED = false`/);
  const flip = read("notes/perps-mainnet-flip.md");
  for (const f of ["test/perps-signer.test.js", "test/perps-run.test.js", "test/perps-setup.test.js", "test/perps-policy.test.js", "SATO_PERPS_TESTNET", "CHANGELOG.md"]) assert.ok(flip.includes(f), f);
  // Since v0.6.6 a Grok Bot running the kit may use perps at its owner's request (owner ruling 2026-12-19); the flow is pinned
  // in test/perps-setup.test.js ("v0.6.6: a Grok Bot running the kit may use perps ...").
  assert.match(read("skills/sato-agent/SKILL.md"), /Perps on Hyperliquid/);
  const sample = { network: "testnet", market: "BTC", side: "buy", size: "0.002", leverage: 2, mid: 1, limit_px: "1", band_bps: 100, cloid: "0x", oid: 1, outcome: "filled", filled_size: "0.002", avg_px: "1", venue_words: null, route_id: "r", builder: { rate: "0.05%", address: HL_BUILDER_ADDRESS }, notes: [] };
  const BANNED = /\breturns?\b|P&L|\bPnL\b|win rate|strateg|\bsignals?\b|\bsafe(ly|ty)?\b|\bsecur(e|ed|ity|ely)\b|guarantee|risk-free|takes your key/i;
  for (const [name, text] of [
    ["README perps", perps],
    ["help", PERPS_HELP],
    ["open lines", perpsOpenLines(sample).join("\n")],
    ["close lines", perpsCloseLines({ network: "testnet", band_bps: 100, band_source: "x", canceled: [], closed: [], notes: [] }).join("\n")],
    ["positions lines", perpsPositionsLines({ network: "testnet", account_value: 1, withdrawable: 1, open_notional: 0, positions: [] }).join("\n")],
    ["orders lines", perpsOrdersLines({ network: "testnet", open_orders: [], kit_orders: [] }).join("\n")],
    // run.js as the owner sees it: comments and the `return` keyword left out.
    ["run.js", read("src/perps/run.js").replace(/^import .*$/gm, "").replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\breturn\b|\bsignal:/g, "")],
  ]) {
    assert.doesNotMatch(text, BANNED, `${name} uses a banned word: ${text.match(BANNED)?.[0]}`);
  }
});