// What a bridge or a send with something to flag does under each setting of `trade_warnings`, offline: "ask" stops for the owner's yes,
// "auto" goes ahead with the same warnings shown and recorded, and nothing the kit let through quietly before starts asking. What must
// stay a refusal is tested at the end. The order check (src/bridge/dln.js), Sato Hub, the chain and the simulation are stand-ins.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getAddress } from "viem";
import { codeAsked, freshHome } from "./helpers.js";
import { fakeChain, sealAs, transferLog, withSigner } from "./swap-evm-helpers.js";

freshHome();
const { setPolicy, loadPolicy } = await import("../src/policy.js");
const { NeedsApproval, Refused } = await import("../src/errors.js");
const { PriceUnavailable } = await import("../src/price.js");
const { NATIVE_PLACEHOLDER, evmChain } = await import("../src/chains.js");
const { actions, entries, record, spentLast24h } = await import("../src/ledger.js");
const { ledgerSpend, sendFields, sendLines, sendWarnings } = await import("../src/send/common.js");
const { stoppingFindings } = await import("../src/swap/warnings.js");
const B = await import("../src/bridge/run.js");

const CLI = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const ME = getAddress("0x121cdcc80987a28ed4a8f8b1e1b733936d9113eb");
await sealAs(ME);
const FIX_FEE = 10n ** 15n;
const KNOWN_TAKER = "0x555ce236c0220695b68341bc48c68d52210cc35b";
const STRANGER = "0x000000000000000000000000000000000000dead";
const ORDER_ID = `0x${"be".repeat(32)}`;
const usdc = (n) => BigInt(Math.round(n * 1e6));
const down = async () => {
  throw new PriceUnavailable("stale");
};

/** The owner's choices: `limit` in dollars or "none", and what they want done about a flagged trade. */
const choose = (warnings, limit = "none", more = {}) =>
  setPolicy({ chains: "arbitrum,base", approval: "auto", bridges: "on", perTx: limit, perDay: limit, tradeWarnings: warnings, ...more });

/** One bridge of `give` USDC from Base to Arbitrum; `take` arrives, plus a fixed fee of 0.001 ETH at $2,500. */
function world({ give = 1000, take = 997.5, taker = KNOWN_TAKER, oraclePrice, verifyThrows, simFails, chainId } = {}) {
  const [src, dst] = [evmChain("base"), evmChain("arbitrum")];
  const token = src.stables.USDC.address;
  const { c, state } = fakeChain({ address: ME, allowance: 0n, receipts: ["success", { status: "success", logs: [], spends: usdc(give) }], balance: 10n ** 21n });
  const response = {
    mode: "build-tx",
    chain: src.hubName,
    chain_out: dst.hubName,
    venue: "debridge",
    token_in: token,
    token_out: dst.stables.USDC.address,
    amount_in: usdc(give).toString(),
    amount_out: usdc(take).toString(),
    sato_fee_bps: 25,
    sato_fee_tier: "cross_chain",
    sato_fee_recipient: "0xcEE53Eb001d4d1743EF9df333Dcf45bC38622bE9",
    simulation: { ok: true },
    bridge: { protocol: "debridge-dln", order_id: ORDER_ID, fix_fee_wei: FIX_FEE.toString(), take_amount: usdc(take).toString(), allowed_taker_dst: taker },
    tx: { to: B.DLN_SOURCE, data: `0xb9303701${"00".repeat(64)}`, value: FIX_FEE.toString(), chain_id: chainId ?? src.chainId, approval_target: B.DLN_SOURCE },
    meta: { signature: { alg: "EdDSA", kid: "test", sig: "x", signed_at: new Date().toISOString() } },
  };
  const deps = {
    c,
    callTool: async () => ({ structured: response, isError: false }),
    verifySignature: async () => ({ ok: true }),
    verifyDlnTx: async () => {
      if (verifyThrows) throw verifyThrows;
      return { order: {}, orderIdHint: ORDER_ID, giveAmount: usdc(give), takeAmount: usdc(take), fixFeeWei: FIX_FEE, value: FIX_FEE, feeBps: 25, feeAmount: (usdc(give) * 25n) / 10_000n, approvalSpender: B.DLN_SOURCE, allowedTakerDst: taker };
    },
    readFixFee: async () => FIX_FEE,
    oraclePrice: oraclePrice ?? (async (asset) => ({ asset, usd: 2500, updated_at: "2026-10-16T00:00:00Z", age_s: 20, source: "chainlink:test" })),
    simulate: async ({ calls }) => [
      {
        calls: calls.map((call) => {
          if (call.data.startsWith("0x095ea7b3")) return { status: "0x1", gasUsed: "0x10000", logs: [] };
          if (simFails) return { status: "0x0", returnData: "0x", gasUsed: "0x30000", error: { message: "reverted" }, logs: [] };
          return { status: "0x1", gasUsed: "0x30000", logs: [transferLog(NATIVE_PLACEHOLDER, ME, B.DLN_SOURCE, FIX_FEE), transferLog(token, ME, B.DLN_SOURCE, usdc(give))] };
        }),
      },
    ],
  };
  const run = (opts = {}) => B.runBridge({ chain: "base", toChain: "arbitrum", asset: "USDC", amount: String(give) }, opts, withSigner(deps));
  return { run, state };
}
const caught = (p) => p.then(() => assert.fail("expected an error"), (e) => e);
const lastBridge = () => actions().filter((a) => a.kind === "bridge").at(-1);

const FLAGGED = [
  ["under half arrives", { give: 1, take: 0.8 }, "bridge_cost_too_high", "high", /less than half/],
  ["costs over 3%", { take: 960 }, "bridge_cost_over_3_pct", "caution", /costs 4\.24% of what it moves/],
  ["costs over 10%", { take: 850 }, "bridge_cost_over_3_pct", "high", /costs 15\.21% of what it moves/],
  ["a fee with no price", { oraclePrice: down }, "bridge_unpriced_native", "caution", /no independent price for ETH on Base/],
  ["pays out more than it takes", { take: 1100 }, "bridge_take_above_market", "caution", /pays out more than it sends/],
  ["a solver not seen before", { taker: STRANGER }, "bridge_unknown_taker", "caution", /only solver allowed to fill it/],
];

// Every bridge here lands in one ledger, so the limit that is set leaves room for all of them.
for (const limit of ["none", "90000"]) {
  for (const [name, world_, code, severity, says] of FLAGGED) {
    test(`a flagged bridge (${name}), limit ${limit}: "ask" stops with nothing signed, the yes sends it once, "auto" sends it once unasked`, async () => {
      choose("ask", limit);
      const dry = await world(world_).run({ dryRun: true });
      assert.deepEqual(dry.prepared.display.warnings.map((w) => [w.code, w.severity]), [[code, severity]]);
      assert.match(B.bridgeLines(dry.prepared.display).join("\n"), new RegExp(`Warning \\(${severity}\\): `));

      const first = world(world_);
      const err = await caught(first.run());
      assert.ok(err instanceof NeedsApproval, String(err));
      assert.equal(first.state.sent.length, 0, "nothing was signed");
      assert.deepEqual(err.intent.confirm_reasons, [code]);
      assert.deepEqual(err.warnings.map((w) => [w.code, w.severity]), [[code, severity]]);
      assert.match(err.reasons[0], says);
      assert.match(err.message, new RegExp(`Warning \\(${severity}\\)`));
      assert.match(err.message, /policy set --trade-warnings auto/);
      const yes = world(world_);
      const approved = await yes.run({ approve: err.approval.code });
      await approved.prepared.execute();
      assert.equal(yes.state.sent.length, 2, "one approval and one order");
      assert.deepEqual(lastBridge().warnings.map((w) => w.code).filter((c) => c !== "receipt_note"), [code]);
      // The code is spent: the same yes does not send it a second time.
      const again = world(world_);
      await caught(again.run({ approve: err.approval.code }));
      assert.equal(again.state.sent.length, 0);

      choose("auto", limit);
      const w = world(world_);
      const { prepared } = await w.run();
      assert.deepEqual(prepared.confirm, []);
      assert.deepEqual(prepared.display.warnings.map((x) => x.code), [code]);
      const done = await prepared.execute();
      assert.equal(w.state.sent.length, 2, "one approval and one order");
      assert.ok(done.warnings.every((x) => typeof x === "string"), "what a sent bridge returns is still plain notes");
      const reserved = entries().filter((e) => e.kind === "bridge" && e.status === "submitted").at(-1);
      assert.deepEqual(reserved.warnings.map((x) => [x.code, x.severity]), [[code, severity]], "in the row before anything is signed");
      assert.equal(lastBridge().warnings[0].code, code, "and still there after the order's own notes");
    });
  }
}

test("a normal bridge asks nothing and flags nothing, under either setting, with a limit or without", async () => {
  for (const setting of ["ask", "auto"]) {
    for (const limit of ["none", "90000"]) {
      choose(setting, limit);
      const w = world();
      const { prepared } = await w.run();
      assert.deepEqual([prepared.confirm, prepared.display.warnings], [[], []], `${setting} ${limit}`);
      await prepared.execute();
      assert.equal(w.state.sent.length, 2);
    }
  }
});

test("an owner who approves every spend is asked for a flagged bridge whatever trade_warnings says, and is not told to change it", async () => {
  choose("auto", "none", { approval: "ask" });
  const first = await caught(world({ take: 960 }).run());
  assert.ok(first instanceof NeedsApproval);
  const second = await caught(world({ take: 960 }).run({ approve: first.approval.code }));
  assert.ok(second instanceof NeedsApproval);
  assert.deepEqual(second.warnings.map((w) => w.code), ["bridge_cost_over_3_pct"]);
  assert.doesNotMatch(second.message, /--trade-warnings auto/);
});

test("a yes for a bridge that loses over half holds up to the cost it was given for, and no further", async () => {
  choose("ask");
  const err = await caught(world({ give: 1, take: 0.8 }).run());
  assert.ok(err.cost_ceiling_pct > 77 && err.cost_ceiling_pct < 82, String(err.cost_ceiling_pct));
  const worse = world({ give: 1, take: 0.3 });
  assert.ok((await caught(worse.run({ approve: err.approval.code }))) instanceof NeedsApproval);
  assert.equal(worse.state.sent.length, 0);
});

test("still refused on \"auto\", nothing signed: the owner's limit, an order that fails its check, another chain's transaction, a failing simulation", async () => {
  const refused = async (o) => {
    const w = world(o);
    const err = await caught(w.run());
    assert.ok(err instanceof Refused, String(err));
    assert.equal(w.state.sent.length, 0);
    return err.refusals[0].rule;
  };
  choose("auto", "500", { perDay: "none" });
  assert.equal(await refused({}), "max_usd_per_tx");
  choose("auto");
  assert.equal(await refused({ verifyThrows: new Refused([{ rule: "bridge_receiver_mismatch", limit: null, observed: null, message: "pays someone else" }]) }), "bridge_receiver_mismatch");
  await refused({ chainId: 1 });
  await refused({ simFails: true });
});

// ---------------------------------------------------------------- sends

const plan = (o = {}) => {
  const p = { chain: "base", to: STRANGER, asset: { label: "PEPE 0x6982…1933", address: "0x6982508145454Ce325dDbE47a25d4ec3d2311933", decimals: 18 }, units: 5n, amountText: "5", usd: null, unpriced: true, valuation: { basis: "none" }, notes: [], ...o };
  return { ...p, warnings: sendWarnings(p, loadPolicy()) };
};

test("an unpriced send is flagged only when a limit in dollars is set, and asks only on \"ask\"; a priced one never is", () => {
  const asks = (p) => stoppingFindings(loadPolicy(), p.warnings).length > 0;
  for (const [setting, limit, flagged, asked] of [["ask", "50", true, true], ["auto", "50", true, false], ["ask", "none", false, false], ["auto", "none", false, false]]) {
    choose(setting, limit);
    const p = plan();
    assert.deepEqual([p.warnings.length > 0, asks(p)], [flagged, asked], `${setting} ${limit}`);
    const priced = plan({ usd: 5, unpriced: false, valuation: { basis: "stable" } });
    assert.deepEqual([priced.warnings, asks(priced)], [[], false], `${setting} ${limit}`);
  }
});

test("a send carries its warning in the row, the JSON and the lines; one with none leaves the row as it was", () => {
  choose("ask", "50");
  const p = plan({ valuation: { basis: "none", why: "there is no independent ETH price right now (stale)" } });
  assert.deepEqual(ledgerSpend(p).warnings, p.warnings);
  assert.deepEqual([ledgerSpend(p).usd, ledgerSpend(p).unpriced], [null, true]);
  assert.deepEqual(sendFields(p).warnings, p.warnings);
  assert.match(sendLines(p).join("\n"), /Warning \(caution\): This send cannot be counted against your limits in dollars: there is no independent ETH price right now \(stale\)\./);
  choose("ask");
  assert.ok(!("warnings" in ledgerSpend(plan())));
});

// ---------------------------------------------------------------- the 24-hour total

test("the 24-hour total says how many counted spends have no price; the sum does not move, and a failed or an old one is left out", () => {
  const before = spentLast24h();
  const row = (id, o = {}) => record({ id, kind: "send", status: "submitted", chain: "base", asset: "X", amount: "1", usd: null, unpriced: true, to: STRANGER, ...o });
  row("u1");
  record({ id: "u1", status: "confirmed" });
  row("u2"); // unfinished
  row("u3");
  record({ id: "u3", status: "failed" });
  row("p1", { usd: 7, unpriced: undefined });
  const now = spentLast24h();
  assert.equal(now.unpriced_spends - before.unpriced_spends, 2);
  assert.equal(Math.round((now.usd - before.usd) * 1e6), 7e6);
  // A day later the finished one has left the window; the unfinished one counts until its outcome is known.
  const later = spentLast24h(Date.now() + 25 * 3600 * 1000);
  assert.equal(later.unpriced_spends, 1);
});

test("status, overview and report say how many spends the 24-hour total leaves out, in words and in JSON", async () => {
  const { unpricedIn } = await import("../src/ledger.js");
  const { overviewLines } = await import("../src/overview/cli.js");
  const { readOverview } = await import("../src/overview/read.js");
  const { blocks } = await import("../src/report/render.js");
  const n = spentLast24h().unpriced_spends;
  assert.ok(n > 0);
  assert.equal(unpricedIn(entries()), n, "the count without the seal check is the same one");

  const words = `(plus ${n} with no known price, not counted)`;
  const view = await readOverview({ chain: "base" });
  assert.equal(view.spending.unpriced_24h, n);
  assert.ok(overviewLines(view).some((l) => l.startsWith("Limits: ") && l.includes(words)));
  const none = { ...view, spending: { ...view.spending, unpriced_24h: 0 } };
  assert.ok(!overviewLines(none).join("\n").includes("no known price"));

  const report = (spending) => blocks({ open_items: [], wallet: null, balances: null, spending, by_chain_kind: [], actions: [], refusals: { by_rule: [] }, held: [], purchases: [], perps: { orders: [] }, fees: { rows: [], by_chain: [], rows_with_no_fee_recorded: 0 }, notes: [] }).find((b) => b.title === "Limits").lines;
  const s = { limits_set: true, max_usd_per_tx: null, max_usd_per_day: 50, used_24h_usd: 7, remaining_24h_usd: 43, unpriced_24h: n };
  assert.deepEqual(report(s), ["Limits set: yes", "Per transaction: no limit", `Per 24 hours: $50; used $7 ${words}, left $43`]);
  assert.equal(report({ ...s, max_usd_per_day: null, remaining_24h_usd: null, unpriced_24h: 0 })[2], "Per 24 hours: no limit; used $7");
  // Limits that could not be read are unknown, never "no limit".
  assert.equal(report({ ...s, limits_set: null, max_usd_per_day: null, used_24h_usd: null, remaining_24h_usd: null, unpriced_24h: null })[2], "Per 24 hours: unknown; used unknown, left unknown");

  const status = spawnSync(process.execPath, [CLI, "status", "--json"], { encoding: "utf8", env: { ...process.env, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/" } });
  assert.equal(JSON.parse(status.stdout).unpriced_24h, n, status.stderr);
});

// ---------------------------------------------------------------- what a program is told

/** Runs before the CLI: a Base node that holds 1 ETH for anyone, simulates a transfer and has no working price feed. Nothing leaves. */
const NODE = `
  const ANSWERS = {
    eth_chainId: "0x2105", eth_blockNumber: "0x64", eth_getCode: "0x", eth_call: "0x", eth_getBalance: "0xde0b6b3a7640000", eth_gasPrice: "0xf4240", eth_maxPriorityFeePerGas: "0xf4240",
    eth_getBlockByNumber: { number: "0x64", timestamp: "0x6954a000", baseFeePerGas: "0xf4240", gasLimit: "0x1c9c380", hash: "0x" + "1".repeat(64), transactions: [] },
    eth_simulateV1: [{ number: "0x65", calls: [{ status: "0x1", returnData: "0x", gasUsed: "0x5208", logs: [] }] }],
  };
  globalThis.fetch = async (_url, init) => {
    const one = (q) => (q.method in ANSWERS ? { jsonrpc: "2.0", id: q.id, result: ANSWERS[q.method] } : { jsonrpc: "2.0", id: q.id, error: { code: -32601, message: "no " + q.method } });
    const q = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)), { headers: { "content-type": "application/json" } });
  };`;
const cli = (...args) =>
  spawnSync(process.execPath, [`--import=data:text/javascript,${encodeURIComponent(NODE)}`, CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, SATO_AGENT_BASE_RPC: "http://127.0.0.1:9/rpc", SATO_AGENT_MCP_URL: "http://127.0.0.1:9/" },
  });

test("the JSON of a request that waits for the owner carries its warnings, and never the code", async () => {
  freshHome();
  (await import("../src/wallet.js")).initWallet();
  const send =["send", "--chain", "base", "--to", STRANGER, "--asset", "ETH", "--amount", "0.001", "--skip-check"];
  const LIMIT = "50";
  choose("ask", LIMIT);
  const r = cli(...send, "--json");
  assert.equal(r.status, 5, r.stdout + r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.deepEqual([doc.needs_approval.code, doc.needs_approval.code_withheld], [null, true]);
  assert.equal(doc.needs_approval.warnings.length, 1);
  const [w] = doc.needs_approval.warnings;
  assert.equal(w.severity, "caution");
  assert.match(w.message, /cannot be counted against your limits in dollars/);
  assert.deepEqual(doc.needs_approval.reasons, [w.message]);
  assert.ok(!(r.stdout + r.stderr).includes(codeAsked()), "the code is in neither output");
  // With no limit in dollars there is nothing to flag, and with "auto" the flag asks nothing: the same send only shows what it would do.
  for (const [setting, limit, n] of [["ask", "none", 0], ["auto", LIMIT, 1]]) {
    choose(setting, limit);
    const dry = cli(...send, "--dry-run", "--json");
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    const d = JSON.parse(dry.stdout);
    assert.deepEqual([d.would_need_approval ?? false, d.warnings?.length ?? 0], [false, n], `${setting} ${limit}`);
  }
});
