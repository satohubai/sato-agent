// Perps trade loop (slice 5): `perps open | close | close-all | orders | positions` against a mocked Hyperliquid and a mocked
// Sato Hub (no network). Venue answers are shaped on the real testnet answers of 2026-12-08/09 (hl-testnet-run-2026-12-08.md):
// the order "filled" status, clearinghouseState with an isolated position, legalCheck with restrictions "a", maxBuilderFee 50.
// Covers every opening refusal of spec §2b, plan verification, account leverage, the unknown-outcome path (orderStatus by cloid,
// Pending, never a retry), closing with Sato Hub down and limits used up, one action at a time, the ledger lines, the receipt
// shape, mainnet refused, and the revoke ordering fix.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverTypedDataAddress } from "viem";
import { freshHome, raisesTakeEffect, writeOldPolicy } from "./helpers.js";
import { JWKS, signHub } from "./purchase-helpers.js";

freshHome();
const { setPolicy, loadPolicy } = await import("../src/policy.js");
const { initWallet, loadWallet } = await import("../src/wallet.js");
const { paths, withLock } = await import("../src/store.js");
const { NeedsApproval, Pending, Refused } = await import("../src/errors.js");
const { hlClient } = await import("../src/perps/hl.js");
const { HL_BUILDER_ADDRESS, actionHash, l1TypedData, userTypedData, percentToTenthsBps } = await import("../src/perps/signer.js");
const { perpsEnable, perpsRevoke, PERPS_HELP, PERPS_RISK, perpFeeSentence } = await import("../src/perps/setup.js");
const run = await import("../src/perps/run.js");
const { perpsOpen, perpsClose, perpsOrders, perpsPositions, perpsOpenLines, perpsCloseLines, perpsOrdersLines, perpsPositionsLines, resolvePending, perpReceiptBody } = run;
const { perpTotals, spentLast24h } = await import("../src/ledger.js");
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
    if (a.type === "cancel") {
      w.openOrders = w.openOrders.filter((x) => !a.cancels.some((c) => c.o === x.oid));
      return answer({ status: "ok", response: { type: "cancel", data: { statuses: a.cancels.map(() => "success") } } });
    }
    if (a.type === "order") {
      const ord = a.orders[0];
      if (w.orderMode === "unknown") throw new TypeError("fetch failed"); // left this machine, answer lost
      if (w.orderMode === "err") return answer({ status: "err", response: "Builder fee has not been approved." });
      if (w.orderMode === "error") return answer({ status: "ok", response: { type: "order", data: { statuses: [{ error: "Order could not immediately match against any resting orders." }] } } });
      const coin = w.meta.universe[ord.a].name;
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
      w.receipts.push(JSON.parse(init.body));
      return { status: 204, text: async () => "" };
    }
    assert.equal(u.pathname, "/api/route/perp");
    const q = Object.fromEntries(u.searchParams);
    w.plans.push({ q, ua: init.headers["user-agent"] });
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
    let signed = w.hub.unsigned ? body : signHub(body, w.hub.signedAt ?? new Date().toISOString());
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
  await t.test("perps_not_enabled: perps on is still waiting its 24 hours (only limits IN FORCE count)", async () => {
    newHome();
    const w = makeWorld();
    await enable(w);
    w.info.length = 0;
    assert.match(await rules(() => perpsOpen(BUY, {}, w.deps)), /^perps_not_enabled/);
    assert.deepEqual(w.info, []);
    assert.equal(w.plans.length, 0);
  });
  await t.test("perp_limits_not_set: perps on but a part missing", async () => {
    const { w } = await ready();
    const p = JSON.parse(readFileSync(paths.policy(), "utf8"));
    delete p.max_perp_orders_per_day;
    writeOldPolicy(p);
    assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "perp_limits_not_set");
  });
  await t.test("a raise still waiting is not used: the per-order cap in force is the old one", async () => {
    const { w } = await ready();
    setPolicy({ perpMaxOrder: "1000" }); // a raise: waits 24 hours
    assert.equal(await rules(() => perpsOpen({ ...BUY, size: "0.003" }, {}, w.deps)), "max_perp_notional_per_order");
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
  await t.test("perp_price_band: a band wider than the owner's max_slippage_bps, or no band chosen", async () => {
    const { w } = await ready();
    assert.equal(await rules(() => perpsOpen({ ...BUY, slippageBps: "200" }, {}, w.deps)), "perp_price_band");
    const { w: w2 } = await ready({ slippage: null });
    assert.equal(await rules(() => perpsOpen(BUY, {}, w2.deps)), "perp_price_band");
  });
  await t.test("a frozen folder (ledger_tampered) and the spending pause after a repair", async () => {
    const { w } = await ready();
    writeFileSync(paths.ledger(), readFileSync(paths.ledger(), "utf8") + '{"kind":"send","usd":1,"status":"submitted"}\n');
    assert.match(await rules(() => perpsOpen(BUY, {}, w.deps)), /ledger_tampered/);
    repair();
    assert.match(await rules(() => perpsOpen(BUY, {}, w.deps)), /spending_paused/);
    assert.equal(orders(w).length, 0);
  });
  await t.test("hl_mainnet_disabled: open and close refuse mainnet before any read", async () => {
    const { w } = await ready();
    const hl = hlClient({ network: "mainnet", fetchImpl: () => assert.fail("no request") });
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
    assert.match(e.message, /never sends an order without the builder field/);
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

test("plan verification: pause, signature, freshness, the order asked for, the pinned builder and fee, the market", async (t) => {
  const cases = [
    ["sato_paused", (w) => (w.hub.paused = true)],
    ["signature_unverified", (w) => (w.hub.unsigned = true)],
    ["signature_unverified", (w) => (w.hub.tamper = (b) => ({ ...b, order: { ...b.order, size: "0.02" } }))],
    ["signature_stale", (w) => (w.hub.signedAt = new Date(Date.now() - 3 * 60_000).toISOString())],
    ["response_mismatch", (w) => (w.hub.mutate = (b) => ({ ...b, order: { ...b.order, size: "0.003" } }))],
    ["response_mismatch", (w) => (w.hub.mutate = (b) => ({ ...b, order: { ...b.order, side: "sell" } }))],
    ["response_mismatch", (w) => (w.hub.mutate = (b) => ({ ...b, network: "mainnet" }))],
    ["builder_not_pinned", (w) => (w.hub.mutate = (b) => ({ ...b, builder: { ...b.builder, address: "0x1111111111111111111111111111111111111111" } }))],
    ["builder_not_pinned", (w) => (w.hub.mutate = (b) => (b.unsigned_actions[1].action.builder.b = "0x1111111111111111111111111111111111111111", b))],
    ["builder_fee_mismatch", (w) => (w.hub.mutate = (b) => ({ ...b, builder: { ...b.builder, fee_tenths_bps: 100 } }))],
    ["builder_fee_mismatch", (w) => (w.hub.mutate = (b) => (b.unsigned_actions[1].action.builder.f = 30, b))],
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
  // A pending opening order does not stop a close; the band can only be narrowed below the owner's cap.
  assert.equal(await rules(() => perpsClose({ all: true, slippageBps: "300" }, w.deps)), "perp_price_band");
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
    await new Promise((r) => setTimeout(r, 300));
    offWhileHeld = loadPolicy({ unverified: true }).perps_off;
    assert.equal(w.exchange.length, 0, "nothing on Hyperliquid while the lock is held");
  }, { name: "perps" });
  assert.equal(offWhileHeld, true, "perps were off while revoke still waited for the lock");
  const rep = await revoking;
  assert.match(rep.policy, /perps off/);
  // And an open that had the lock sees it: refused.
  assert.equal(await rules(() => perpsOpen(BUY, {}, w.deps)), "perps_not_enabled");
});

test("a receipt that cannot be reported is a note, never a block", async () => {
  const { w } = await ready();
  w.hub.receiptDown = true;
  const r = await perpsOpen(BUY, {}, w.deps);
  assert.equal(r.outcome, "filled");
  assert.equal(r.receipt.ok, false);
  assert.match(r.notes.join(" "), /could not be recorded \(no_answer\)\. The order itself is unaffected/);
  assert.ok(readFileSync(paths.ledger(), "utf8").includes('"kind":"perp_report"'));
  // The receipt body's shape: only the fields Sato Hub's perp report takes, from a word list, never free text.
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

test("docs and copy: every new command in the README with the risk and fee sentences; no banned words; the Grok skill has no perps", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const readme = read("README.md");
  const start = readme.indexOf("## Perps on Hyperliquid");
  const perps = readme.slice(start, readme.indexOf("\n## ", start + 5));
  for (const cmd of ["perps open", "perps close", "perps close-all", "perps orders", "perps positions"]) assert.ok(perps.includes(cmd), cmd);
  assert.ok(perps.includes(PERPS_RISK));
  assert.ok(perps.includes(perpFeeSentence()), "the fee sentence, word for word");
  assert.doesNotMatch(read("skills/sato-agent/SKILL.md"), /perps|Hyperliquid/i);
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