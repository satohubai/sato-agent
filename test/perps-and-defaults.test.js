// What the owner gets without choosing: perps are one switch with no limits behind it, purchases and the MCP server's action tools are
// on and ask, and `trade_warnings` says whether a flagged trade waits for the owner. Hyperliquid and Sato Hub are stand-ins in this
// process: no network, no real wallet.

import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256 } from "viem";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { codeAsked, freshHome, writeOldPolicy } from "./helpers.js";
import { JWKS, signHub } from "./purchase-helpers.js";

freshHome();
process.env.SATO_AGENT_MCP_URL = "http://127.0.0.1:9/api/mcp";
const { loadPolicy, mcpActionsOn, perpsOn, perpsRefusals, policyShapeProblems, purchasesAsk, setPolicy, tradeWarningsAsk } = await import("../src/policy.js");
const { repair } = await import("../src/integrity.js");
const { initWallet } = await import("../src/wallet.js");
const { paths } = await import("../src/store.js");
const { NeedsApproval, Refused } = await import("../src/errors.js");
const { entries } = await import("../src/ledger.js");
const { purchaseGate } = await import("../src/purchase.js");
const { hlClient } = await import("../src/perps/hl.js");
const { HL_BUILDER_ADDRESS, percentToTenthsBps } = await import("../src/perps/signer.js");
const { perpsEnable, perpsEnableLines } = await import("../src/perps/setup.js");
const { perpsOpen, perpsOpenLines, openRisk, roundSz } = await import("../src/perps/run.js");
const { verifyHubSignature, pinnedFromJwks } = await import("../src/hub-signature.js");
const { doctorReport, doctorLines } = await import("../src/doctor.js");
const { buildServer } = await import("../src/mcp/server.js");
const { ACTION_TOOLS } = await import("../src/mcp/actions.js");
const { policyText } = await import("../src/cli/policy-text.js");

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const cli = (...args) => spawnSync(process.execPath, [BIN, ...args], { env: process.env, encoding: "utf8" });
/** The CLI while a stand-in in this process answers it. */
const cliWith = (env, ...args) =>
  new Promise((resolve) => execFile(process.execPath, [BIN, ...args], { env: { ...process.env, ...env }, encoding: "utf8" }, (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr, all: stdout + stderr })));
/** An HTTP server that answers a JSON body, closed with the test. */
async function standIn(t, answer) {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer(raw ? JSON.parse(raw) : null, req)));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  return `http://127.0.0.1:${server.address().port}`;
}
const newHome = (policy = null) => {
  process.env.SATO_AGENT_HOME = join(mkdtempSync(join(tmpdir(), "sato-agent-defaults-")), "agent");
  initWallet();
  if (policy) setPolicy(policy);
};
const policyRows = () => entries().filter((e) => e.kind === "policy");
const perpRows = () => entries().filter((e) => e.kind === "perp");

// ---------------------------------------------------------------- a small Hyperliquid testnet and Sato Hub

const ORIGIN = "http://hub.test";
const MARKETS = [{ name: "SOL", szDecimals: 2, maxLeverage: 20 }, { name: "BTC", szDecimals: 5, maxLeverage: 40 }];
const MIDS = { SOL: "150.0", BTC: "48200.5" };

function world() {
  const w = { fee: 0, agents: [], sent: [], plans: [] };
  const answer = (x) => ({ ok: true, status: 200, text: async () => JSON.stringify(x) });
  const info = () => ({
    legalCheck: { ipAllowed: true, acceptedTerms: true, userAllowed: true },
    maxBuilderFee: w.fee,
    extraAgents: w.agents,
    meta: { universe: MARKETS },
    allMids: MIDS,
    clearinghouseState: { marginSummary: { accountValue: "150.0", totalNtlPos: "0" }, withdrawable: "150.0", assetPositions: [], time: Date.now() },
    openOrders: [],
  });
  const hl = hlClient({
    network: "testnet",
    fetchImpl: async (url, init) => {
      assert.ok(String(url).startsWith("https://api.hyperliquid-testnet.xyz/"), "testnet only");
      const body = JSON.parse(init.body);
      if (String(url).endsWith("/info")) return answer(info()[body.type] ?? null);
      const a = body.action;
      w.sent.push(a);
      if (a.type === "approveBuilderFee") w.fee = percentToTenthsBps(a.maxFeeRate);
      if (a.type === "approveAgent") {
        const [name, until] = a.agentName.split(" valid_until ");
        w.agents = [{ name, address: a.agentAddress.toLowerCase(), validUntil: Number(until) }];
      }
      if (a.type !== "order") return answer({ status: "ok", response: { type: "default" } });
      const o = a.orders[0];
      return answer({ status: "ok", response: { type: "order", data: { statuses: [{ filled: { totalSz: o.s, avgPx: MIDS[MARKETS[o.a].name], oid: 7, cloid: o.c } }] } } });
    },
  });
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/api/route/receipt") return { status: 204, text: async () => "" };
    const q = Object.fromEntries(u.searchParams);
    w.plans.push(q);
    const i = MARKETS.findIndex((m) => m.name === q.market);
    const m = MARKETS[i];
    const size = roundSz(Number(q.size), m.szDecimals);
    const builder = { address: HL_BUILDER_ADDRESS, address_in_action: HL_BUILDER_ADDRESS.toLowerCase(), fee_tenths_bps: 50 };
    const order = { a: i, b: q.side === "buy", p: MIDS[m.name], s: size, r: false, t: { limit: { tif: "Ioc" } } };
    const plan = {
      schema: "sato.perp.plan.v1", kind: "perp-plan", mode: "build", venue: "hyperliquid", network: "testnet", dex: "main", route_id: null,
      market: { coin: m.name, asset_index: i, sz_decimals: m.szDecimals, max_leverage: m.maxLeverage },
      order: { side: q.side, reduce_only: false, size },
      leverage: { requested: Number(q.leverage), margin_mode: "isolated" },
      builder,
      unsigned_actions: [
        { purpose: "set_leverage", action: { type: "updateLeverage", asset: i, isCross: false, leverage: Number(q.leverage) } },
        { purpose: "order", action: { type: "order", orders: [order], grouping: "na", builder: { b: HL_BUILDER_ADDRESS.toLowerCase(), f: 50 } } },
      ],
      withheld: null,
    };
    return { status: 200, text: async () => JSON.stringify(signHub(plan, new Date().toISOString())) };
  };
  w.orders = () => w.sent.filter((a) => a.type === "order");
  w.enable = { network: "testnet", hl };
  w.deps = { ...w.enable, fetchImpl, origin: ORIGIN, verifySignature: (b, o) => verifyHubSignature(b, { ...o, jwks: JWKS, pinned: pinnedFromJwks(JWKS) }) };
  return w;
}

/** `perps enable`, each request answered with its code. Returns the result and the steps the owner was asked for. */
async function enable(w, opts = {}) {
  const steps = [];
  let approve = null;
  for (let i = 0; i < 5; i++) {
    try {
      return { steps, result: await perpsEnable({ ...w.enable, ...opts, approve }) };
    } catch (e) {
      if (!(e instanceof NeedsApproval)) throw e;
      steps.push(e.intent.step);
      approve = e.approval.code;
    }
  }
  throw new Error("enable did not finish");
}
async function ready(policy = null) {
  newHome(policy);
  const w = world();
  const { steps, result } = await enable(w);
  w.sent.length = 0;
  return { w, steps, result };
}
const BUY = { market: "BTC", side: "buy", size: "0.002", leverage: "2" }; // about $96
const open = (w, more = {}, opts = {}) => perpsOpen({ ...BUY, ...more }, opts, w.deps);
const refusedBy = (p) => p.then(() => null, (e) => (e instanceof Refused ? e.refusals.map((r) => r.rule).join(",") : `${e.constructor.name}: ${e.message}`));

const FIVE = { perps: "on", perpMarkets: "BTC", perpMaxOrder: "100", perpMaxDay: "300", perpMaxLeverage: "3", perpMaxOrdersPerDay: "10" };

// ---------------------------------------------------------------- perps

test("perps: one switch, two signatures on Hyperliquid, no limits; the message says so and shows how to add them", async () => {
  const { w, steps, result } = await ready();
  assert.deepEqual(steps, ["builder_fee", "trading_key"]);
  const p = loadPolicy();
  assert.equal(perpsOn(p), true);
  for (const k of ["perp_markets", "max_perp_notional_per_order", "max_perp_notional_per_day", "max_perp_leverage", "max_perp_orders_per_day"]) assert.equal(p?.[k] ?? null, null, k);
  const text = perpsEnableLines(result).join("\n");
  assert.match(text, /Perps are on\. Limits are optional, and no perps limits are set/);
  assert.match(text, /policy set --perp-/);

  // No limits: opened, at the market's own maximum leverage, in a market nobody listed.
  assert.equal((await open(w)).outcome, "filled");
  assert.equal((await open(w, { market: "SOL", size: "10", leverage: "20" })).outcome, "filled");
  assert.equal(w.orders().length, 2);
  // Hyperliquid's own maximum stays a refusal, and so do the kit's order types.
  assert.match(await refusedBy(open(w, { leverage: "41" })), /leverage/);
  assert.ok(w.sent.filter((a) => a.type === "updateLeverage").every((a) => a.isCross === false), "isolated margin");
  assert.equal(w.orders().length, 2);
});

test("perps: `policy set --perps on` alone is accepted, and off refuses", () => {
  newHome({ perps: "on" });
  assert.equal(perpsOn(loadPolicy()), true);
  assert.deepEqual(perpsRefusals(loadPolicy()), []);
  assert.equal(setPolicy({ perps: "off" }).raised, false);
  assert.deepEqual(perpsRefusals(loadPolicy()).map((r) => r.rule), ["perps_not_enabled"]);
});

test("perps: each limit binds on its own, and none takes it away again", async () => {
  const cases = [
    [{ perpMarkets: "SOL" }, {}, /perp_market_not_allowed/, { perpMarkets: "any" }],
    [{ perpMaxOrder: "50" }, {}, /max_perp_notional_per_order/, { perpMaxOrder: "none" }],
    [{ perpMaxDay: "50" }, {}, /max_perp_notional_per_day/, { perpMaxDay: "none" }],
    [{ perpMaxLeverage: "1" }, {}, /max_perp_leverage/, { perpMaxLeverage: "none" }],
    [{ swapSlippageBps: "100" }, { slippageBps: "200" }, /perp_price_band/, { swapSlippageBps: "none" }],
  ];
  for (const [limit, more, rule, none] of cases) {
    const { w } = await ready();
    setPolicy(limit);
    assert.match(String(await refusedBy(open(w, more))), rule, JSON.stringify(limit));
    assert.equal(w.orders().length, 0);
    assert.equal(setPolicy(none).raised, true, "taking a limit away is recorded as a raise");
    assert.equal((await open(w, more)).outcome, "filled", JSON.stringify(none));
  }
  const { w } = await ready();
  setPolicy({ perpMaxOrdersPerDay: "1" });
  assert.equal((await open(w)).outcome, "filled");
  assert.match(String(await refusedBy(open(w))), /max_perp_orders_per_day/);
  assert.equal(w.orders().length, 1);
});

test("perps: a folder with all five limits from before works as it did, and is asked nothing new", async () => {
  const { w } = await ready({ chains: "base", swapSlippageBps: "500", approval: "auto", ...FIVE });
  const before = loadPolicy();
  assert.deepEqual([before.perp_markets, before.max_perp_notional_per_order, before.max_perp_notional_per_day, before.max_perp_leverage, before.max_perp_orders_per_day], [["BTC"], 100, 300, 3, 10]);
  // 500 bps was the widest cap 0.7.4 took: it is shown, never asked.
  const r = await open(w, { slippageBps: "500", size: "0.0015" });
  assert.equal(r.outcome, "filled");
  assert.match(perpsOpenLines(r).join("\n"), /5%/);
  assert.match(String(await refusedBy(open(w, { market: "SOL", size: "0.1" }))), /perp_market_not_allowed/);
  assert.match(String(await refusedBy(open(w, { leverage: "4" }))), /max_perp_leverage/);
  assert.match(String(await refusedBy(open(w, { size: "0.004" }))), /max_perp_notional_per_order/);
});

test("perps: a wider band asks with its figures, and goes ahead with `trade_warnings: auto`, kept in the ledger", async () => {
  const { w } = await ready();
  const e = await open(w, { slippageBps: "1200" }).catch((x) => x);
  assert.ok(e instanceof NeedsApproval, String(e));
  assert.equal(w.orders().length, 0);
  assert.equal(e.warnings[0].code, "perp_slippage");
  assert.equal(e.warnings[0].severity, "high");
  assert.match(e.warnings[0].message, /12%/);
  assert.equal((await open(w, { slippageBps: "1200" }, { approve: e.approval.code })).outcome, "filled");
  // The dry run shows the same and asks nothing.
  const dry = await open(w, { slippageBps: "1200" }, { dryRun: true });
  assert.equal(dry.warnings[0].code, "perp_slippage");

  setPolicy({ tradeWarnings: "auto" });
  const r = await open(w, { slippageBps: "1200" });
  assert.equal(r.outcome, "filled");
  assert.equal(r.warnings[0].code, "perp_slippage");
  assert.ok(perpRows().filter((x) => x.cloid === r.cloid).some((x) => x.warnings?.some((y) => y.code === "perp_slippage")), "the warning is in the ledger");
});

test("perps: where the owner is asked, the request shows the worst case and the liquidation figure", async () => {
  const { w } = await ready();
  setPolicy({ approval: "ask" });
  const e = await open(w).catch((x) => x);
  assert.ok(e instanceof NeedsApproval, String(e));
  assert.match(JSON.stringify([e.message, e.card ?? []]), /Worst case.*Estimated liquidation price/);
  assert.equal(w.orders().length, 0);
  const risk = openRisk({ side: "buy", leverage: 2, notional: 100, limitPx: 100, maxLeverage: 40 });
  assert.equal(risk.max_loss_usd, 50);
  assert.ok(risk.liquidation_px_estimate > 50 && risk.liquidation_px_estimate < 52);
});

test("perps: the owner's stop and a changed file still block", async () => {
  const { w } = await ready();
  assert.equal(cli("stop").status, 0);
  assert.match(String(await refusedBy(open(w))), /stop/);
  const fresh = await ready();
  setPolicy({ perpMaxLeverage: "5" }); // the setup itself writes no policy file
  renameSync(paths.policy(), `${paths.policy()}.gone`);
  assert.match(String(await refusedBy(open(fresh.w))), /policy_tampered/);
  assert.equal(w.orders().length + fresh.w.orders().length, 0);
});

// ---------------------------------------------------------------- purchases

test("purchases: ask unless both choices are auto, and the request says how to automate them", async () => {
  const intent = { cmd: "giftcard", chain: "base", product: "a card", value: "25", price_usdc: "25" };
  for (const approval of [null, "ask", "auto"]) {
    for (const purchases of [null, "ask", "auto"]) {
      newHome({ chains: "base", ...(approval ? { approval } : {}), ...(purchases ? { purchases } : {}) });
      const goes = purchases === "auto" && approval !== "ask";
      const name = `approval ${approval}, purchases ${purchases}`;
      assert.equal(purchasesAsk(loadPolicy()), !goes, name);
      const r = await purchaseGate(intent, { card: ["A card: $25"] }).catch((e) => e);
      if (goes) {
        assert.deepEqual(r, { asked: false }, name);
        continue;
      }
      assert.ok(r instanceof NeedsApproval, name);
      const said = JSON.stringify([r.message, r.card]);
      assert.match(said, approval === "ask" ? /policy set --approval auto/ : /policy set --purchases auto/, name);
      assert.deepEqual(await purchaseGate(intent, { dryRun: true }), { asked: false });
    }
  }
  // In force at once, with no code, and recorded.
  newHome({ approval: "auto" });
  assert.equal(setPolicy({ purchases: "auto" }).raised, true);
  assert.deepEqual(await purchaseGate(intent), { asked: false });
});

// ---------------------------------------------------------------- trade_warnings

test("trade_warnings: ask unless set to auto; auto is a raise in force at once and in the ledger; ask is no raise", () => {
  newHome({ chains: "base" });
  assert.equal(tradeWarningsAsk(null), true);
  assert.equal(tradeWarningsAsk(loadPolicy()), true, "never set asks");
  const up = setPolicy({ tradeWarnings: "auto" });
  assert.deepEqual(up.raises, ["trade warnings: ask -> auto"]);
  assert.equal(tradeWarningsAsk(loadPolicy()), false);
  assert.deepEqual([policyRows().at(-1).status, policyRows().at(-1).to.trade_warnings], ["raised", "auto"]);
  assert.match(policyText(loadPolicy()), /trade warnings:\s+a flagged trade goes ahead/);
  // approval: ask asks about every trade, flagged or not.
  setPolicy({ approval: "ask" });
  assert.equal(tradeWarningsAsk(loadPolicy()), true);
  setPolicy({ approval: "auto" });
  assert.equal(tradeWarningsAsk(loadPolicy()), false);

  const down = setPolicy({ tradeWarnings: "ask" });
  assert.equal(down.raised, false);
  assert.equal(tradeWarningsAsk(loadPolicy()), true);
  assert.match(policyText(loadPolicy()), /trade warnings:\s+ask the owner/);
  assert.throws(() => setPolicy({ tradeWarnings: "sometimes" }), /ask, auto/);
});

test("trade_warnings: a policy with it and an older one without it both pass the shape check and a repair", () => {
  newHome({ chains: "base", tradeWarnings: "auto" });
  assert.deepEqual(policyShapeProblems(loadPolicy()), []);
  const { trade_warnings: _, ...older } = loadPolicy();
  assert.deepEqual(policyShapeProblems(older), []);
  assert.deepEqual(policyShapeProblems({ ...older, trade_warnings: "never" }), ["trade_warnings"]);
  writeOldPolicy(older);
  assert.equal(tradeWarningsAsk(loadPolicy()), true);
  repair();
  assert.equal(tradeWarningsAsk(loadPolicy()), true);
});

test("the owner's slippage cap is any whole number from 1 to 9,999 bps, or none", () => {
  newHome({ chains: "base" });
  for (const v of ["1", "501", "9999"]) assert.equal(setPolicy({ swapSlippageBps: v }).policy.max_slippage_bps, Number(v));
  assert.equal(setPolicy({ swapSlippageBps: "none" }).policy.max_slippage_bps ?? null, null);
  for (const v of ["0", "10000", "2.5", "wide"]) assert.throws(() => setPolicy({ swapSlippageBps: v }), /9,?999/);
});

// ---------------------------------------------------------------- the MCP server's action tools

async function connect(t, options) {
  const built = buildServer(options);
  const [near, far] = InMemoryTransport.createLinkedPair();
  await built.server.connect(far);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(near);
  t.after(() => client.close());
  return { names: async () => (await client.listTools()).tools.map((x) => x.name), call: (name, args = {}) => client.callTool({ name, arguments: args }) };
}
const SEND = { chain: "base", to: "0x1111111111111111111111111111111111111111", amount: "1", dry_run: false };

test("mcp actions: on where the owner chose nothing, off where they turned them off, now or in an older version", async (t) => {
  process.env.SATO_AGENT_HOME = join(mkdtempSync(join(tmpdir(), "sato-agent-defaults-")), "agent");
  assert.ok((await (await connect(t)).names()).includes("send"), "an empty folder");
  newHome({ chains: "base" });
  assert.equal(mcpActionsOn(loadPolicy()), true);
  assert.ok((await (await connect(t)).names()).includes("send"));
  assert.ok(!(await (await connect(t, { readOnly: true })).names()).includes("send"), "--read-only");

  writeOldPolicy({ ...loadPolicy(), mcp_actions: false });
  const s = await connect(t);
  assert.ok(!(await s.names()).includes("send"));
  const no = await s.call("send", { ...SEND, job_id: "off-1" });
  assert.equal(no.structuredContent.refused[0].rule, "mcp_actions_off");
  assert.equal(no.isError, true);

  // Off with no limits set at all is kept too, and turning them on again takes the owner's approval.
  newHome();
  assert.equal(cli("mcp", "actions", "off").status, 0);
  assert.equal(loadPolicy().mcp_actions, false);
  assert.ok(!(await (await connect(t)).names()).includes("send"));
  const on = cli("mcp", "actions", "on");
  assert.equal(on.status, 5, on.stderr);
  assert.equal(loadPolicy().mcp_actions, false);
  assert.equal(cli("mcp", "actions", "on", "--approve", codeAsked()).status, 0);
  assert.ok((await (await connect(t)).names()).includes("send"));
});

test("mcp actions: with the limits file gone, nothing is offered: the owner may have said off", async (t) => {
  newHome({ chains: "base", mcpActions: "off" });
  renameSync(paths.policy(), `${paths.policy()}.gone`);
  const s = await connect(t);
  assert.ok(!(await s.names()).includes("send"));
  assert.equal((await s.call("send", { ...SEND, job_id: "gone-1" })).structuredContent.refused[0].rule, "mcp_actions_unknown");
});

test("mcp actions: no owner-only command is behind a tool, and no tool takes a code", async (t) => {
  newHome({ chains: "base" });
  const names = await (await connect(t)).names();
  const OWNER = /^(policy|approve|approvals|keys?|key_|export|import|backup|restore|repair|reset|init|modules?|mcp|stop|resume|unstop|authority|perps_enable|perps_setup|perps_revoke|referral|update)/;
  assert.deepEqual(names.filter((n) => OWNER.test(n) && !/_(status|show|list)$/.test(n)), []);
  for (const tool of ACTION_TOOLS) {
    const inputs = Object.keys(tool.inputSchema.properties);
    assert.deepEqual(inputs.filter((k) => /approve|code|policy|key|seed|secret|per_tx|per_day/i.test(k)), [], tool.name); // `limit` is an exchange order's price
  }
  const s = await connect(t);
  const r = await s.call("send", { ...SEND, job_id: "code-1", approve: "deadbeef" });
  assert.equal(r.structuredContent.sato_agent.exit_code, 2, "a code in a call is an unknown input");
});

/** A Base node that takes a USDC send. `sent` holds what was broadcast. */
async function baseNode(t) {
  const [FEED, TO] = ["0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70", SEND.to];
  const hex = (n) => `0x${BigInt(n).toString(16)}`;
  const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
  const now = () => Math.floor(Date.now() / 1000);
  const bloom = `0x${"0".repeat(512)}`;
  const sent = [];
  const call = (p) => {
    const sel = String(p.data).slice(0, 10);
    if (String(p.to).toLowerCase() === FEED) return sel === "0x313ce567" ? word(8) : `0x${[1, 2500n * 10n ** 8n, 1, now(), 1].map((n) => word(n).slice(2)).join("")}`;
    return sel === "0x313ce567" ? word(6) : sel === "0x70a08231" ? word(10n ** 24n) : word(1);
  };
  const results = {
    eth_chainId: () => hex(8453),
    eth_getCode: () => "0x",
    eth_call: ([p]) => call(p),
    eth_estimateGas: () => "0xc350",
    eth_getBalance: () => hex(10n ** 17n),
    eth_blockNumber: () => hex(100),
    eth_getBlockByNumber: () => ({ number: hex(100), hash: word(1), parentHash: word(0), timestamp: hex(now()), baseFeePerGas: hex(1_000_000), gasLimit: hex(30_000_000), gasUsed: "0x0", miner: TO, nonce: "0x0000000000000000", difficulty: "0x0", extraData: "0x", logsBloom: bloom, mixHash: word(7), sha3Uncles: word(0), stateRoot: word(0), receiptsRoot: word(0), transactionsRoot: word(0), size: "0x1", transactions: [], uncles: [] }),
    eth_maxPriorityFeePerGas: () => "0x1",
    eth_gasPrice: () => hex(1_000_000),
    eth_getTransactionCount: () => "0x0",
    eth_simulateV1: ([p]) => [{ calls: p.blockStateCalls[0].calls.map((c, i) => ({ status: "0x1", returnData: i === 2 ? "0x" : word(i === 4 ? 10n ** 21n : 0), gasUsed: "0x5208", logs: [] })) }],
    eth_sendRawTransaction: ([tx]) => (sent.push(tx), keccak256(tx)),
    eth_getTransactionReceipt: ([h]) => ({ transactionHash: h, status: "0x1", blockNumber: hex(100), blockHash: word(1), transactionIndex: "0x0", from: TO, to: TO, gasUsed: "0xc350", cumulativeGasUsed: "0xc350", effectiveGasPrice: hex(1_000_000), logs: [], logsBloom: bloom, type: "0x2", contractAddress: null }),
  };
  process.env.SATO_AGENT_BASE_RPC = await standIn(t, (j) => {
    const result = results[j.method]?.(j.params);
    return result === undefined ? { jsonrpc: "2.0", id: j.id, error: { code: -32601, message: "method not found" } } : { jsonrpc: "2.0", id: j.id, result };
  });
  t.after(() => delete process.env.SATO_AGENT_BASE_RPC);
  return sent;
}

test("mcp actions: a spend asks the owner until they automate it; the answer is a request, not a failure, and holds no code", async (t) => {
  const sent = await baseNode(t);
  newHome({ chains: "base", perTx: "5", perDay: "20", checkGate: "off" });
  const s = await connect(t);
  assert.equal((await s.call("mcp_status")).structuredContent.limits.approval, "ask", "never chosen asks over MCP");
  const dry = await s.call("send", { ...SEND, dry_run: true });
  assert.equal(dry.structuredContent.sato_agent.ok, true, JSON.stringify(dry.structuredContent));

  const asked = await s.call("send", { ...SEND, job_id: "ask-1" });
  const d = asked.structuredContent;
  assert.deepEqual([d.sato_agent.result, d.sato_agent.exit_code, d.sato_agent.next.by], ["needs_approval", 5, "owner"], JSON.stringify(d));
  assert.notEqual(asked.isError, true, "a request is no failure");
  assert.match(d.needs_approval.owner_command, /^sato-agent send .*--amount/);
  const whole = JSON.stringify(asked);
  assert.ok(!whole.includes(codeAsked()), "the code is in no part of the answer");
  assert.doesNotMatch(whole, /--approve[ =][0-9a-f]{8}/);
  assert.equal(sent.length, 0);
  assert.equal(loadPolicy().approval ?? null, null, "the default is never written down");
  assert.match(JSON.stringify(await s.call("send", { ...SEND, amount: "6", job_id: "over-1" }).then((r) => r.structuredContent.refused)), /max_usd_per_tx/, "over a limit is refused, not asked");
  assert.equal(sent.length, 0);

  // The owner's own run of that command is their yes: on the command line this folder acts within the limits.
  const theirs = await cliWith({}, ...d.needs_approval.owner_command.split(" ").slice(1));
  assert.equal(theirs.status, 0, theirs.all);
  assert.equal(sent.length, 1);

  setPolicy({ approval: "auto" });
  const done = await s.call("send", { ...SEND, job_id: "auto-1" });
  assert.equal(done.structuredContent.sato_agent.ok, true, JSON.stringify(done.structuredContent));
  assert.equal(sent.length, 2);
  setPolicy({ approval: "ask" });
  assert.equal((await s.call("send", { ...SEND, job_id: "ask-2" })).structuredContent.sato_agent.exit_code, 5);
  assert.equal(sent.length, 2);

  // An older folder whose owner turned the action tools on with their approval, and chose no `approval`: as it was.
  newHome({ chains: "base", perTx: "5", perDay: "20", checkGate: "off" });
  writeOldPolicy({ ...loadPolicy(), mcp_actions: true });
  const older = await s.call("send", { ...SEND, job_id: "older-1" });
  assert.equal(older.structuredContent.sato_agent.ok, true, JSON.stringify(older.structuredContent));
  assert.equal(sent.length, 3);
});

test("mcp actions: purchases the owner automated stay automated, and the default never counts on the command line", () => {
  const over = (f) => {
    process.env.SATO_AGENT_MCP = "1";
    try {
      return f();
    } finally {
      delete process.env.SATO_AGENT_MCP;
    }
  };
  newHome({ chains: "base" });
  assert.deepEqual([loadPolicy().approval ?? null, over(loadPolicy).approval], [null, "ask"]);
  assert.equal(over(() => purchasesAsk(loadPolicy())), true);
  setPolicy({ purchases: "auto" });
  assert.equal(over(() => purchasesAsk(loadPolicy())), false);
  assert.equal(over(loadPolicy).approval, "ask", "other spends still ask");
  setPolicy({ approval: "ask" });
  assert.equal(over(() => purchasesAsk(loadPolicy())), true, "the owner's own ask covers purchases");
  setPolicy({ approval: "auto" });
  assert.equal(over(loadPolicy).approval, "auto");
});

// ---------------------------------------------------------------- exchange orders

test("exchange: turned on with one approval and no limits; each limit alone binds, none takes it away with approval", async (t) => {
  const portfolio = "11111111-2222-4333-8444-555555555555";
  const orders = [];
  const product = { product_id: "BTC-USD", price: "100", base_increment: "0.0001", quote_increment: "0.01", price_increment: "0.01", base_min_size: "0.0001", base_max_size: "1000", quote_min_size: "1", quote_max_size: "1000000", product_type: "SPOT", quote_currency_id: "USD", base_currency_id: "BTC", status: "online", is_disabled: false, trading_disabled: false, view_only: false, cancel_only: false, auction_mode: false };
  const url = await standIn(t, (body, req) => {
    const p = new URL(req.url, "http://x").pathname.replace("/api/v3/brokerage", "");
    if (p === "/key_permissions") return { can_view: true, can_trade: true, can_transfer: false, portfolio_uuid: portfolio, portfolio_type: "DEFAULT" };
    if (p.startsWith("/products/")) return { ...product, product_id: p.slice("/products/".length) };
    if (p === "/orders/preview") return { errs: [], commission_total: "0.10", order_total: "10.10", best_bid: "100", best_ask: "100.01" };
    if (p === "/orders") {
      const o = { order_id: `ord-${orders.length + 1}`, ...body, status: "OPEN", filled_size: "0", filled_value: "0", total_fees: "0", average_filled_price: "0", created_time: new Date().toISOString() };
      orders.push(o);
      return { success: true, success_response: { order_id: o.order_id, product_id: o.product_id, side: o.side, client_order_id: o.client_order_id }, order_configuration: o.order_configuration };
    }
    if (p === "/orders/historical/batch") return { orders, has_next: false, cursor: "" };
    return { order: orders.find((o) => p.endsWith(`/${o.order_id}`)) };
  });
  newHome();
  const env = {
    CB_FAKE_URL: url,
    NODE_OPTIONS: ["./approval-preload.js", "./exchange-preload.js"].map((p) => `--import=${new URL(p, import.meta.url).href}`).join(" "),
    SATO_AGENT_CB_KEY_NAME: "organizations/12345678-aaaa-4bbb-8ccc-1234567890ab/apiKeys/87654321-aaaa-4bbb-8ccc-ba0987654321",
    SATO_AGENT_CB_PRIVATE_KEY: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "sec1", format: "pem" }),
    SATO_AGENT_CB_PORTFOLIO: portfolio,
  };
  const ex = (...args) => cliWith(env, "exchange", ...args);
  const order = (job, size = "0.1") => ex("order", "BTC-USD", "buy", "--limit", "100", "--size", size, "--job-id", job);
  const yes = async (...args) => {
    const asked = await ex(...args);
    assert.equal(asked.status, 5, asked.all);
    const done = await ex(...args, "--approve", codeAsked());
    assert.equal(done.status, 0, done.all);
    return [asked.all, done.all];
  };

  const [asked, on] = await yes("enable");
  assert.match(asked, /no limit per order and no limit per 24 hours/);
  assert.match(on, /no limit per order, no limit per 24 hours/);
  assert.match(on, /exchange limits --per-order <usd> --per-day <usd>/);
  const status = JSON.parse((await ex("status", "--json")).stdout);
  assert.deepEqual([status.trading, status.limits.per_order_usd, status.limits.per_day_usd, status.day.remaining_usd], ["ready", null, null, null]);
  const big = await order("free-1", "50");
  assert.equal(big.status, 0, big.all);

  assert.equal((await ex("limits", "--per-order", "20")).status, 0, "a first limit only lowers: at once, no code");
  assert.match((await order("cap-1", "0.5")).stderr, /exchange_per_order/);
  assert.equal((await order("cap-2")).status, 0);
  await yes("limits", "--per-order", "none");
  assert.equal((await ex("limits", "--per-day", "20")).status, 0);
  assert.match((await order("day-1")).stderr, /exchange_per_day/);
  await yes("limits", "--per-day", "none");
  assert.equal((await order("free-2")).status, 0);
  assert.equal((await ex("limits", "--per-order", "0")).status, 2, "0 is not a limit");
  assert.equal(orders.length, 3);
});

test("policy set --trade-warnings on the command line: auto at once with no code, ask at once, anything else refused", () => {
  newHome({ chains: "base" });
  const up = cli("policy", "set", "--trade-warnings", "auto");
  assert.equal(up.status, 0, up.stderr);
  assert.equal(tradeWarningsAsk(loadPolicy()), false);
  assert.equal(JSON.parse(cli("policy", "show", "--json").stdout).trade_warnings ?? JSON.parse(cli("policy", "show", "--json").stdout).policy?.trade_warnings, "auto");
  assert.match(cli("status").stdout, /trade warnings/);
  assert.equal(cli("policy", "set", "--trade-warnings", "ask").status, 0);
  assert.equal(tradeWarningsAsk(loadPolicy()), true);
  assert.notEqual(cli("policy", "set", "--trade-warnings", "never").status, 0);
});

// ---------------------------------------------------------------- doctor

test("doctor: choices that cannot be read are never told as `the owner named none`, and there is no pause", () => {
  newHome();
  assert.equal(doctorReport().choices, "none");
  assert.match(doctorLines(doctorReport()).join("\n"), /chains:\s+every chain/);
  setPolicy({ chains: "base", perps: "on" });
  assert.equal(doctorReport().choices, "set");
  renameSync(paths.policy(), `${paths.policy()}.gone`);
  const r = doctorReport();
  assert.equal(r.choices, "unreadable");
  assert.equal(Object.hasOwn(r, "pause"), false);
  const text = doctorLines(r).join("\n");
  assert.match(text, /chains:\s+not known: the owner's choices could not be read/);
  assert.match(text, /perps:\s+not known/);
  assert.doesNotMatch(text, /named none/);
});

test("`--swap-slippage-bps off` turns swaps off and keeps the cap, which also bounds a perps order; `none` removes it", () => {
  newHome();
  setPolicy({ swapSlippageBps: "80" });
  const off = setPolicy({ swapSlippageBps: "off" });
  assert.deepEqual([off.policy.swaps_off, off.policy.max_slippage_bps, off.raises], [true, 80, []]);
  const none = setPolicy({ swapSlippageBps: "none" });
  assert.equal(none.policy.max_slippage_bps, undefined);
  assert.ok(none.raises.includes("max_slippage_bps"), "said as a raise even while swaps are off");
  setPolicy({ swaps: "on" });
});
