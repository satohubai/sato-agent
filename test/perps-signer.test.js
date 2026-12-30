// Hyperliquid signing: byte-exact against the official Python SDK, and the closed list.
// Vectors: test/fixtures/hl-vectors.json (SDK commit pinned inside; the key is the SDK's own
// documented test key, not a wallet). Nothing here touches the network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { toHex, keccak256, recoverTypedDataAddress } from "viem";
import { packb } from "../src/perps/msgpack.js";
import {
  signAction, actionHash, l1TypedData, userTypedData, splitSignature,
  HL_MAINNET_ENABLED, HL_BUILDER_ADDRESS, HL_BUILDER_TENTHS_BPS, HL_BUILDER_MAX_FEE_RATE, tenthsBpsToPercent, percentToTenthsBps,
  TRADING_ACTIONS, MAIN_ACTIONS, NEVER_SIGNED,
} from "../src/perps/signer.js";
import { hlClient, HL_API, HlUnknownOutcome, nextNonce } from "../src/perps/hl.js";
import { SATO_FEE_RECIPIENT } from "../src/swap/evm.js";
import { Refused } from "../src/errors.js";

const V = JSON.parse(readFileSync(new URL("./fixtures/hl-vectors.json", import.meta.url), "utf8"));
const account = privateKeyToAccount(V.private_key);
const ruleOf = (e) => (e instanceof Refused ? e.refusals[0].rule : `not refused: ${e?.message}`);

test("fixture: pinned SDK commit, the SDK's test key, both networks", () => {
  assert.match(V.sdk_commit, /^[0-9a-f]{40}$/);
  assert.equal(V.source, "hyperliquid-dex/hyperliquid-python-sdk");
  assert.equal(account.address, V.address);
  assert.equal(V.private_key, "0x0123456789012345678901234567890123456789012345678901234567890123"); // the SDK's tests/signing_test.py key
  assert.ok(V.l1.length >= 20 && V.user_signed.length >= 12);
});

test("constants: mainnet on (v0.6.5); builder is the kit's pinned fee recipient; 5 bps = f 50 = \"0.05%\"", () => {
  assert.equal(HL_MAINNET_ENABLED, true);
  assert.equal(HL_BUILDER_ADDRESS, SATO_FEE_RECIPIENT);
  assert.equal(HL_BUILDER_TENTHS_BPS, 50);
  assert.equal(HL_BUILDER_MAX_FEE_RATE, "0.05%");
  // The approval and the order fee are one number: approve% <-> f agree both ways.
  assert.equal(percentToTenthsBps(HL_BUILDER_MAX_FEE_RATE), HL_BUILDER_TENTHS_BPS);
  assert.equal(tenthsBpsToPercent(HL_BUILDER_TENTHS_BPS), HL_BUILDER_MAX_FEE_RATE);
  // Hyperliquid's units: f=10 is 1 bp = 0.01%; the docs' example "0.001%" is f=1; the venue's perps cap 0.1% is f=100.
  for (const [t, pct] of [[0, "0%"], [1, "0.001%"], [10, "0.01%"], [30, "0.03%"], [50, "0.05%"], [100, "0.1%"], [1000, "1%"], [1234, "1.234%"]]) {
    assert.equal(tenthsBpsToPercent(t), pct);
    assert.equal(percentToTenthsBps(pct), t);
  }
  for (const bad of ["0.0005%", "0.05", "5bps", ".05%", "0.050%x", 0.05]) assert.equal(percentToTenthsBps(bad), null, String(bad));
  // The vectors embed the same fee.
  for (const v of V.l1.filter((x) => x.action.type === "order")) assert.equal(v.action.builder.f, HL_BUILDER_TENTHS_BPS, v.name);
  assert.ok(V.user_signed.some((x) => x.input.maxFeeRate === HL_BUILDER_MAX_FEE_RATE));
  assert.equal(HL_API.testnet, "https://api.hyperliquid-testnet.xyz");
});

for (const v of V.l1) {
  test(`L1 ${v.name}: msgpack, action hash and signature match the SDK`, async () => {
    assert.equal(toHex(packb(v.action)).slice(2), v.msgpack_hex);
    const h = actionHash(v.action, v.nonce, { vaultAddress: v.vaultAddress, expiresAfter: v.expiresAfter });
    assert.equal(h, v.action_hash);
    // The payload builder, for both networks (signed directly so the mainnet vectors are checked too).
    const raw = await account.signTypedData(l1TypedData(h, v.isMainnet));
    assert.deepEqual(splitSignature(raw), v.signature);
    if (v.isMainnet) return;
    // The guarded entry point: same bytes on testnet, via the closed list.
    const role = TRADING_ACTIONS.includes(v.action.type) ? "trading" : "main";
    if (v.action.type === "updateLeverage" && v.action.isCross) {
      await assert.rejects(signAction({ account, role, network: "testnet", action: v.action, nonce: v.nonce }), (e) => ruleOf(e) === "hl_action_not_allowed");
      return;
    }
    const body = await signAction({ account, role, network: "testnet", action: v.action, nonce: v.nonce, expiresAfter: v.expiresAfter });
    assert.deepEqual(body.action, v.action);
    assert.equal(JSON.stringify(body.action), JSON.stringify(v.action)); // key order too
    assert.equal(body.nonce, v.nonce);
    assert.deepEqual(body.signature, v.signature);
    assert.equal("vaultAddress" in body, false);
    assert.equal(body.expiresAfter ?? null, v.expiresAfter);
  });
}

for (const v of V.user_signed) {
  test(`user-signed ${v.name}: typed data and signature match the SDK`, async () => {
    const type = v.input.type;
    if (type === "usdSend" || type === "withdraw3") {
      // Never signed by the kit, on either key (no command sends or withdraws).
      for (const role of ["main", "trading"]) {
        await assert.rejects(signAction({ account, role, network: "testnet", action: v.input }), (e) => ruleOf(e) === "hl_action_not_allowed");
      }
      return;
    }
    const raw = await account.signTypedData(userTypedData(type, v.signed_action));
    assert.deepEqual(splitSignature(raw), v.signature);
    if (v.isMainnet) return;
    let input = v.input;
    const extra = type === "approveAgent" ? { expectedAgent: input.agentAddress, now: input.nonce } : {};
    if (type === "approveAgent" && !/ valid_until \d{13}$/.test(input.agentName)) {
      // The SDK signs an agent with no expiry; the kit never does.
      await rejectsWith(signAction({ account, role: "main", network: "testnet", action: input, ...extra }), "hl_agent_expiry_invalid");
      return;
    }
    const body = await signAction({ account, role: "main", network: "testnet", action: input, ...extra });
    assert.deepEqual(body.signature, v.signature);
    assert.deepEqual(body.action, v.posted_action);
    assert.equal(body.nonce, v.input.nonce ?? v.input.time);
  });
}

// ---------- the closed list ----------
const testnet = (role, action, extra = {}) => signAction({ account, role, network: "testnet", action, nonce: 1733500000000, ...extra });
const rejectsWith = (p, rule) => assert.rejects(p, (e) => (assert.equal(ruleOf(e), rule), true));

const order = (over = {}, builder = { b: HL_BUILDER_ADDRESS.toLowerCase(), f: HL_BUILDER_TENTHS_BPS }) => ({
  type: "order",
  orders: [{ a: 0, b: true, p: "60000", s: "0.001", r: false, t: { limit: { tif: "Gtc" } }, ...over }],
  grouping: "na",
  ...(builder ? { builder } : {}),
});

test("every type off the list is refused on both keys before signing", async () => {
  let signed = 0;
  const spy = { address: account.address, signTypedData: async (x) => (signed++, account.signTypedData(x)) };
  const others = [...NEVER_SIGNED, "modify", "batchModify", "twapCancel", "updateIsolatedMargin", "setReferrer", "createSubAccount", "agentSendAsset", "spotUser", "cDeposit", "noop", "evmUserModify", "", "ORDER", undefined, 42];
  for (const type of others) {
    for (const role of ["trading", "main"]) {
      await rejectsWith(signAction({ account: spy, role, network: "testnet", action: { type, vaultAddress: "0x1111111111111111111111111111111111111111", isDeposit: true, usd: 1 }, nonce: 1 }), "hl_action_not_allowed");
    }
  }
  await rejectsWith(signAction({ account: spy, role: "trading", network: "testnet", action: null, nonce: 1 }), "hl_action_not_allowed");
  assert.equal(signed, 0);
  for (const t of ["vaultTransfer", "usdSend", "spotSend", "sendAsset", "twapOrder"]) assert.ok(NEVER_SIGNED.includes(t), t);
});

test("each key signs only its own list", async () => {
  // The lists, exactly: the main key gains order (closes only) and cancel, nothing else (owner ruling 2026-12-09), and no
  // withdrawal (no command uses one).
  assert.deepEqual([...TRADING_ACTIONS], ["order", "cancel", "cancelByCloid", "updateLeverage", "scheduleCancel"]);
  assert.deepEqual([...MAIN_ACTIONS], ["approveBuilderFee", "approveAgent", "order", "cancel"]);
  assert.ok(NEVER_SIGNED.includes("withdraw3"));
  for (const t of MAIN_ACTIONS.filter((x) => !TRADING_ACTIONS.includes(x))) await rejectsWith(testnet("trading", { type: t }), "hl_action_not_allowed");
  for (const t of TRADING_ACTIONS.filter((x) => !MAIN_ACTIONS.includes(x))) await rejectsWith(testnet("main", { type: t }), "hl_action_not_allowed");
  await rejectsWith(testnet("owner", order()), "hl_role_unknown");
});

// ---------- closes without the builder field, and the main key's closes (owner ruling 2026-12-09) ----------
const closeOrder = (over = {}) => ({ a: 0, b: false, p: "59000", s: "0.001", r: true, t: { limit: { tif: "Ioc" } }, ...over });
const closeAction = (orders = [closeOrder()], builder = null) => ({ type: "order", orders, grouping: "na", ...(builder ? { builder } : {}) });
const PINNED = { b: HL_BUILDER_ADDRESS.toLowerCase(), f: HL_BUILDER_TENTHS_BPS };
const spyAccount = () => {
  const spy = { address: account.address, signed: 0 };
  spy.signTypedData = async (x) => (spy.signed++, account.signTypedData(x));
  return spy;
};

test("a reduce-only Ioc order without the builder field signs, on the trading key and on the main key; no builder key in the body", async () => {
  for (const role of ["trading", "main"]) {
    const body = await testnet(role, closeAction());
    assert.equal("builder" in body.action, false, role);
    assert.deepEqual(Object.keys(body.action), ["type", "orders", "grouping"]);
    // Several closes in one action, all reduce-only Ioc, with a cloid.
    const two = await testnet(role, closeAction([closeOrder(), closeOrder({ a: 1, b: true, c: "0x0000000000000000000000000000000a" })]));
    assert.equal(two.action.orders.length, 2);
  }
});

test("without the builder field, the trading key opens with no fee and the main key still only closes; a malformed field is never signed", async () => {
  const opened = await testnet("trading", closeAction([closeOrder({ r: false })]));
  assert.equal("builder" in opened.action, false, "no fee field is added");
  const spy = spyAccount();
  const s = (role, a) => signAction({ account: spy, role, network: "testnet", action: a, nonce: 1733500000000 });
  for (const orders of [
    [closeOrder({ r: false })], // an opening order
    [closeOrder({ t: { limit: { tif: "Gtc" } } })], // reduce-only but resting
    [closeOrder({ t: { limit: { tif: "Alo" } } })],
    [closeOrder(), closeOrder({ a: 1, r: false })], // mixed batch
    [closeOrder({ r: false }), closeOrder()],
  ]) await rejectsWith(s("main", closeAction(orders)), "hl_action_not_allowed");
  for (const role of ["trading", "main"]) {
    await rejectsWith(s(role, { ...closeAction(), builder: null }), "builder_not_pinned"); // null is not "no builder"
    await rejectsWith(s(role, { ...closeAction(), builder: { b: "0x1111111111111111111111111111111111111111", f: 0 } }), "builder_not_pinned");
    await rejectsWith(s(role, { ...closeAction(), builder: { b: HL_BUILDER_ADDRESS, f: 0 } }), "builder_fee_mismatch");
  }
  assert.equal(spy.signed, 0);
});

test("the main key: closes (with or without the pinned builder) and cancel only; never an opening order, leverage, cancelByCloid or scheduleCancel", async () => {
  const spy = spyAccount();
  const s = (a) => signAction({ account: spy, role: "main", network: "testnet", action: a, nonce: 1733500000000, expiresAfter: 1733500030000 });
  await rejectsWith(s({ type: "updateLeverage", asset: 0, isCross: false, leverage: 3 }), "hl_action_not_allowed");
  await rejectsWith(s({ type: "cancelByCloid", cancels: [{ asset: 0, cloid: "0x0000000000000000000000000000000a" }] }), "hl_action_not_allowed");
  await rejectsWith(s({ type: "scheduleCancel", time: 1733500100000 }), "hl_action_not_allowed");
  await rejectsWith(s({ type: "scheduleCancel" }), "hl_action_not_allowed");
  // Opening orders with Sato Hub's builder: every tif, and a batch with one opening order in it.
  await rejectsWith(s(order()), "hl_action_not_allowed");
  await rejectsWith(s(order({ t: { limit: { tif: "Ioc" } } })), "hl_action_not_allowed");
  await rejectsWith(s(closeAction([closeOrder({ r: false })], PINNED)), "hl_action_not_allowed");
  await rejectsWith(s(closeAction([closeOrder({ t: { limit: { tif: "Gtc" } } })], PINNED)), "hl_action_not_allowed");
  await rejectsWith(s(closeAction([closeOrder(), closeOrder({ a: 1, r: false })], PINNED)), "hl_action_not_allowed");
  // A close with another builder or rate is still refused.
  await rejectsWith(s(closeAction([closeOrder()], { b: "0x1111111111111111111111111111111111111111", f: HL_BUILDER_TENTHS_BPS })), "builder_not_pinned");
  await rejectsWith(s(closeAction([closeOrder()], { b: HL_BUILDER_ADDRESS, f: HL_BUILDER_TENTHS_BPS + 1 })), "builder_fee_mismatch");
  assert.equal(spy.signed, 0, "nothing was signed");
  // What it does sign: a close with the pinned builder (signed lowercase, as the SDK does), a close without it, and cancel.
  const withB = await s(closeAction([closeOrder()], { b: HL_BUILDER_ADDRESS, f: HL_BUILDER_TENTHS_BPS }));
  assert.deepEqual(withB.action.builder, PINNED);
  await s(closeAction());
  const c = await s({ type: "cancel", cancels: [{ a: 0, o: 42 }] });
  assert.deepEqual(c.action, { type: "cancel", cancels: [{ a: 0, o: 42 }] });
  assert.equal(spy.signed, 3);
});

test("no-builder close: msgpack, action hash and signature match an independently built expectation (no builder key at all)", async () => {
  const nonce = 1733500000000;
  const body = await testnet("main", { type: "order", orders: [{ a: 0, b: true, p: "60000", s: "0.001", r: true, t: { limit: { tif: "Ioc" } } }], grouping: "na" });
  // msgpack written out by hand from the spec: map(3) type/orders/grouping; the order map(6) a b p s r t.
  const hex = [
    "83",
    "a4" + "74797065", "a5" + "6f72646572", // "type": "order"
    "a6" + "6f7264657273", "91", "86", // "orders": [ {6 fields} ]
    "a161" + "00", "a162" + "c3", "a170" + "a5" + "3630303030", "a173" + "a5" + "302e303031", "a172" + "c3",
    "a174" + "81" + "a5" + "6c696d6974" + "81" + "a3" + "746966" + "a3" + "496f63", // t: { limit: { tif: "Ioc" } }
    "a8" + "67726f7570696e67", "a2" + "6e61", // "grouping": "na"
  ].join("");
  assert.equal(toHex(packb(body.action)).slice(2), hex);
  assert.ok(!hex.includes("6275696c646572"), "no \"builder\" in the bytes");
  // keccak(msgpack ‖ nonce (8 bytes BE) ‖ 0x00 no vault), with no expiresAfter.
  const expected = keccak256(`0x${hex}${nonce.toString(16).padStart(16, "0")}00`);
  assert.equal(actionHash(body.action, nonce), expected);
  const sigHex = `0x${BigInt(body.signature.r).toString(16).padStart(64, "0")}${BigInt(body.signature.s).toString(16).padStart(64, "0")}${body.signature.v.toString(16)}`;
  const recovered = await recoverTypedDataAddress({ ...l1TypedData(expected, false), signature: sigHex });
  assert.equal(recovered, account.address);
});

test(`mainnet ${HL_MAINNET_ENABLED ? "signs as Mainnet and sends to api.hyperliquid.xyz (HL_MAINNET_ENABLED = true; a stub, never the network)" : "is refused (HL_MAINNET_ENABLED = false)"}, for signing and for sending`, async () => {
  if (HL_MAINNET_ENABLED) {
    // L1: the same hash, signed under the mainnet source ("a"), and recoverable to the signer.
    const nonce = 1733500000000;
    const body = await signAction({ account, role: "trading", network: "mainnet", action: order(), nonce });
    const hash = actionHash(body.action, nonce);
    const sigHex = `0x${BigInt(body.signature.r).toString(16).padStart(64, "0")}${BigInt(body.signature.s).toString(16).padStart(64, "0")}${body.signature.v.toString(16)}`;
    assert.equal(await recoverTypedDataAddress({ ...l1TypedData(hash, true), signature: sigHex }), account.address);
    assert.notEqual(await recoverTypedDataAddress({ ...l1TypedData(hash, false), signature: sigHex }).catch(() => null), account.address, "not a testnet signature");
    // User-signed: hyperliquidChain is "Mainnet".
    const fee = await signAction({ account, role: "main", network: "mainnet", action: { type: "approveBuilderFee", maxFeeRate: HL_BUILDER_MAX_FEE_RATE, builder: HL_BUILDER_ADDRESS, nonce } });
    assert.equal(fee.action.hyperliquidChain, "Mainnet");
    // The closed list is the same on mainnet.
    await rejectsWith(signAction({ account, role: "trading", network: "mainnet", action: { type: "withdraw3", destination: account.address, amount: "1", time: nonce } }), "hl_action_not_allowed");
    await rejectsWith(signAction({ account, role: "trading", network: "mainnet", action: order({}, { b: "0x1111111111111111111111111111111111111111", f: 1 }), nonce }), "builder_not_pinned");
    await rejectsWith(signAction({ account, role: "trading", network: "Mainnet", action: order(), nonce: 1 }), "hl_network_unknown");
    // Sending: to the mainnet /exchange URL, through the stub only.
    const urls = [];
    const hl = hlClient({ network: "mainnet", fetchImpl: async (url) => (urls.push(url), new Response(JSON.stringify({ status: "ok", response: { type: "default" } }))) });
    assert.equal(hl.url, HL_API.mainnet);
    assert.deepEqual(await hl.send({ account, role: "trading", action: order(), nonce: nonce + 1 }), { status: "ok", response: { type: "default" } });
    assert.deepEqual(urls, [`${HL_API.mainnet}/exchange`]);
    return;
  }
  let signed = 0;
  const spy = { address: account.address, signTypedData: async () => (signed++, "0x") };
  await rejectsWith(signAction({ account: spy, role: "trading", network: "mainnet", action: order(), nonce: 1 }), "hl_mainnet_disabled");
  await rejectsWith(signAction({ account: spy, role: "main", network: "mainnet", action: { type: "approveBuilderFee", maxFeeRate: HL_BUILDER_MAX_FEE_RATE, builder: HL_BUILDER_ADDRESS, nonce: 1 } }), "hl_mainnet_disabled");
  await rejectsWith(signAction({ account: spy, role: "trading", network: "Mainnet", action: order(), nonce: 1 }), "hl_network_unknown");
  let fetched = 0;
  const hl = hlClient({ network: "mainnet", fetchImpl: async () => (fetched++, new Response("{}")) });
  await rejectsWith(hl.send({ account: spy, role: "trading", action: order(), nonce: 1 }), "hl_mainnet_disabled");
  await rejectsWith(hl.exchange({ action: order(), nonce: 1, signature: {} }), "hl_mainnet_disabled");
  assert.equal(signed, 0);
  assert.equal(fetched, 0);
});

test("opening orders: no builder or a lower fee is signed; never another builder, never a higher rate", async () => {
  assert.equal("builder" in (await testnet("trading", order({}, null))).action, false);
  assert.equal((await testnet("trading", order({}, { b: HL_BUILDER_ADDRESS, f: 30 }))).action.builder.f, 30);
  await rejectsWith(testnet("trading", order({}, { b: "0x1111111111111111111111111111111111111111", f: HL_BUILDER_TENTHS_BPS })), "builder_not_pinned");
  await rejectsWith(testnet("trading", order({}, { b: HL_BUILDER_ADDRESS, f: HL_BUILDER_TENTHS_BPS + 1 })), "builder_fee_mismatch");
  await rejectsWith(testnet("trading", order({}, { b: HL_BUILDER_ADDRESS, f: 0 })), "builder_fee_mismatch");
  await rejectsWith(testnet("trading", order({}, { b: HL_BUILDER_ADDRESS, f: 1.5 })), "builder_fee_mismatch");
  await rejectsWith(testnet("trading", order({}, { b: HL_BUILDER_ADDRESS, f: String(HL_BUILDER_TENTHS_BPS) })), "builder_fee_mismatch");
  // A checksummed builder is accepted and signed lowercase, as the SDK does.
  const body = await testnet("trading", order({}, { b: HL_BUILDER_ADDRESS, f: HL_BUILDER_TENTHS_BPS }));
  assert.equal(body.action.builder.b, HL_BUILDER_ADDRESS.toLowerCase());
});

test("orders: shape is closed (no trigger orders, no floats, no extra fields, no vault)", async () => {
  const bad = [
    order({ p: 60000 }), order({ s: "1e-3" }), order({ s: "0" }), order({ p: "-1" }), order({ s: "0.10" }),
    order({ t: { trigger: { isMarket: true, triggerPx: "1", tpsl: "sl" } } }), order({ t: { limit: { tif: "FrontendMarket" } } }),
    order({ c: "0xABC" }), order({ extra: 1 }), order({ a: -1 }), order({ a: 1.5 }),
    { ...order(), grouping: "normalTpsl" }, { ...order(), vaultAddress: "0x1111111111111111111111111111111111111111" },
    { ...order(), orders: [] },
  ];
  for (const a of bad) await rejectsWith(testnet("trading", a), "hl_action_not_allowed");
});

test("expiresAfter: after the nonce, at most 60 s; never on user-signed actions", async () => {
  const n = 1733500000000;
  await testnet("trading", order(), { expiresAfter: n + 60_000 });
  await rejectsWith(testnet("trading", order(), { expiresAfter: n + 60_001 }), "hl_expires_after_invalid");
  await rejectsWith(testnet("trading", order(), { expiresAfter: n }), "hl_expires_after_invalid");
  await rejectsWith(signAction({ account, role: "main", network: "testnet", action: { type: "approveBuilderFee", maxFeeRate: HL_BUILDER_MAX_FEE_RATE, builder: HL_BUILDER_ADDRESS, nonce: n }, expiresAfter: n + 1 }), "hl_action_not_allowed");
});

test("updateLeverage: isolated only", async () => {
  await testnet("trading", { type: "updateLeverage", asset: 0, isCross: false, leverage: 3 });
  await rejectsWith(testnet("trading", { type: "updateLeverage", asset: 0, isCross: true, leverage: 3 }), "hl_action_not_allowed");
  await rejectsWith(testnet("trading", { type: "updateLeverage", asset: 0, isCross: false, leverage: 0 }), "hl_action_not_allowed");
});

test("approveBuilderFee: exactly the kit's rate or 0%, only to the pinned builder", async () => {
  const a = (over) => signAction({ account, role: "main", network: "testnet", action: { type: "approveBuilderFee", maxFeeRate: HL_BUILDER_MAX_FEE_RATE, builder: HL_BUILDER_ADDRESS, nonce: 1, ...over } });
  await a({});
  await a({ maxFeeRate: "0%" });
  for (const r of ["0.1%", "0.050%", "0.06%", "1%", 0.05, "0.05"]) await rejectsWith(a({ maxFeeRate: r }), "builder_fee_mismatch");
  await rejectsWith(a({ builder: "0x1111111111111111111111111111111111111111" }), "builder_not_pinned");
});

test("an approval below the order's fee is refused before signing (it would leave every order unfillable)", async () => {
  let signed = 0;
  const spy = { address: account.address, signTypedData: async (x) => (signed++, account.signTypedData(x)) };
  const a = (maxFeeRate) => signAction({ account: spy, role: "main", network: "testnet", action: { type: "approveBuilderFee", maxFeeRate, builder: HL_BUILDER_ADDRESS, nonce: 1 } });
  // Every nonzero rate below f (in Hyperliquid's units), including the old "0.003%" (0.3 bp) and 3 bps "0.03%".
  for (let t = 1; t < HL_BUILDER_TENTHS_BPS; t++) await rejectsWith(a(tenthsBpsToPercent(t)), "builder_fee_mismatch");
  for (const r of ["0.003%", "0.03%", "0.049%"]) await rejectsWith(a(r), "builder_fee_mismatch");
  assert.equal(signed, 0);
  // The one rate approved is exactly the order's f; 0% (revoke) is the only other.
  const ok = await a(HL_BUILDER_MAX_FEE_RATE);
  assert.equal(percentToTenthsBps(ok.action.maxFeeRate), HL_BUILDER_TENTHS_BPS);
  await a("0%");
});

test("approveAgent: only the kit's own trading key, always with an expiry in (now, now + 180 days]; nothing signed otherwise", async () => {
  const NOW = 1733500000000, DAY = 24 * 3600 * 1000;
  const AGENT = "0x1111111111111111111111111111111111111111";
  let signed = 0;
  const spy = { address: account.address, signTypedData: async (x) => (signed++, account.signTypedData(x)) };
  const ag = (over = {}, opts = {}) => signAction({ account: spy, role: "main", network: "testnet", now: NOW, expectedAgent: AGENT, ...opts,
    action: { type: "approveAgent", agentAddress: AGENT, agentName: `sato valid_until ${NOW + 7 * DAY}`, nonce: NOW, ...over } });
  const before = signed;
  // wrong address (another address, the main key, zero), or no expected key given at all
  await rejectsWith(ag({ agentAddress: "0x2222222222222222222222222222222222222222" }), "hl_agent_key_mismatch");
  await rejectsWith(ag({}, { expectedAgent: null }), "hl_agent_key_mismatch");
  await rejectsWith(ag({}, { expectedAgent: "0x2222222222222222222222222222222222222222" }), "hl_agent_key_mismatch");
  await rejectsWith(ag({ agentAddress: account.address }, { expectedAgent: account.address }), "hl_action_not_allowed");
  await rejectsWith(ag({ agentAddress: "0x0000000000000000000000000000000000000000" }, { expectedAgent: "0x0000000000000000000000000000000000000000" }), "hl_action_not_allowed");
  // no expiry, a malformed one, seconds instead of ms
  for (const agentName of ["", "sato", undefined, `sato valid_until ${Math.floor((NOW + DAY) / 1000)}`, `sato valid_until ${NOW + DAY} `, `sato valid_until=${NOW + DAY}`, `${"x".repeat(41)} valid_until ${NOW + DAY}`, `bad\n valid_until ${NOW + DAY}`]) {
    await rejectsWith(ag({ agentName }), "hl_agent_expiry_invalid");
  }
  // over 180 days, in the past, exactly now
  await rejectsWith(ag({ agentName: `sato valid_until ${NOW + 180 * DAY + 1}` }), "hl_agent_expiry_invalid");
  await rejectsWith(ag({ agentName: `sato valid_until ${NOW - 1}` }), "hl_agent_expiry_invalid");
  await rejectsWith(ag({ agentName: `sato valid_until ${NOW}` }), "hl_agent_expiry_invalid");
  assert.equal(signed, before, "nothing was signed");
  // the edges that pass: 180 days exactly, a checksummed expected key, an empty name before the expiry
  await ag({ agentName: `sato valid_until ${NOW + 180 * DAY}` });
  await ag({}, { expectedAgent: AGENT.toUpperCase().replace("0X", "0x") });
  const body = await ag({ agentName: ` valid_until ${NOW + DAY}` });
  assert.equal(body.action.agentName, ` valid_until ${NOW + DAY}`);
});

test("withdraw3 is never signed, on either key, not even back to the signer's own address (no command withdraws)", async () => {
  let signed = 0;
  const spy = { address: account.address, signTypedData: async (x) => (signed++, account.signTypedData(x)) };
  for (const role of ["main", "trading"]) {
    for (const destination of [account.address, account.address.toLowerCase(), "0x1111111111111111111111111111111111111111"]) {
      await rejectsWith(signAction({ account: spy, role, network: "testnet", action: { type: "withdraw3", destination, amount: "5", time: 1 } }), "hl_action_not_allowed");
    }
  }
  assert.equal(signed, 0);
});

test("msgpack: integer and string boundaries, floats refused", () => {
  const hex = (v) => toHex(packb(v)).slice(2);
  assert.equal(hex(127), "7f");
  assert.equal(hex(128), "cc80");
  assert.equal(hex(65536), "ce00010000");
  assert.equal(hex(2 ** 32), "cf0000000100000000");
  assert.equal(hex(-1), "ff");
  assert.equal(hex(-33), "d0df");
  assert.equal(hex("a".repeat(31)).slice(0, 2), "bf");
  assert.equal(hex("a".repeat(32)).slice(0, 4), "d920");
  assert.equal(hex("a".repeat(256)).slice(0, 6), "da0100");
  assert.throws(() => packb(1.5));
  assert.throws(() => packb({ a: undefined }));
  assert.throws(() => packb(new Uint8Array(1)));
});

// ---------- the HTTP client (no network) ----------
test("client: timeouts, user-agent, unknown outcome on a failed write, nonces increase", async () => {
  const seen = [];
  const ok = async (url, init) => (seen.push({ url, init }), new Response(JSON.stringify({ status: "ok", response: { type: "default" } })));
  const hl = hlClient({ network: "testnet", fetchImpl: ok });
  await hl.meta();
  await hl.maxBuilderFee(account.address);
  const r = await hl.send({ account, role: "trading", action: order({ c: "0x00000000000000000000000000000001" }), nonce: nextNonce(), expiresAfter: null });
  assert.equal(r.status, "ok");
  assert.equal(seen[0].url, "https://api.hyperliquid-testnet.xyz/info");
  assert.equal(seen[2].url, "https://api.hyperliquid-testnet.xyz/exchange");
  for (const s of seen) {
    assert.ok(s.init.signal instanceof AbortSignal);
    assert.match(s.init.headers["user-agent"], /^sato-agent\//);
  }
  assert.deepEqual(JSON.parse(seen[1].init.body), { type: "maxBuilderFee", user: account.address.toLowerCase(), builder: HL_BUILDER_ADDRESS.toLowerCase() });

  const down = hlClient({ network: "testnet", fetchImpl: async () => { throw new DOMException("timed out", "TimeoutError"); } });
  await assert.rejects(down.send({ account, role: "trading", action: order(), nonce: nextNonce() }), HlUnknownOutcome);
  await assert.rejects(down.meta(), (e) => !(e instanceof HlUnknownOutcome));

  // The status line arrives, then the body stream fails (a timeout or reset mid-body).
  const cutOff = async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"status":')); c.error(new DOMException("timed out", "TimeoutError")); } }), { status: 200 });
  const cut = hlClient({ network: "testnet", fetchImpl: cutOff });
  const nn = nextNonce();
  await assert.rejects(cut.send({ account, role: "trading", action: order(), nonce: nn }), (e) => {
    assert.ok(e instanceof HlUnknownOutcome, e?.constructor?.name);
    assert.deepEqual(e.details, { network: "testnet", nonce: nn, status: 200 });
    return true;
  });
  await assert.rejects(cut.meta(), (e) => !(e instanceof HlUnknownOutcome) && e.status === 200);

  const a = nextNonce(5), b = nextNonce(5), c = nextNonce(4);
  assert.ok(a < b && b < c);
});

test("source: every fetch in src/perps has a timeout; no published-package UA; no key material", () => {
  for (const f of ["hl.js", "signer.js", "msgpack.js"]) {
    const src = readFileSync(new URL(`../src/perps/${f}`, import.meta.url), "utf8");
    const fetches = src.match(/fetchImpl\(/g)?.length ?? 0;
    const timeouts = src.match(/AbortSignal\.timeout\(/g)?.length ?? 0;
    assert.ok(timeouts >= fetches, `${f}: ${fetches} fetches, ${timeouts} timeouts`);
    assert.doesNotMatch(src, /@nktkas|hyperliquid-python-sdk\//);
    assert.doesNotMatch(src, /0x[0-9a-fA-F]{64}/, `${f} holds a 32-byte hex literal`);
  }
});
