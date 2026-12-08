#!/usr/bin/env node
// Hyperliquid TESTNET verification harness for the perps signer (slice 3). Owner-run, never CI.
//
//   SATO_AGENT_HL_TESTNET_KEYS=/path/outside/repo/keys.json node scripts/testnet-run.mjs <step> [<step> ...]
//
// Steps: state | classTransfer | approveAgent | approveBuilder | open | close | agentAuthority | localRefusals
//
// keys.json holds { "main": "0x…", "agent": "0x…" }: throwaway TESTNET keys, kept outside the repo, read at run time
// and never printed. Every request goes to https://api.hyperliquid-testnet.xyz (a fetch guard refuses any other URL)
// and names itself SatoHub-perps-testnet/1.0. The kit's own signer (src/perps/signer.js) and client (src/perps/hl.js)
// sign and send everything on the kit's closed list. Actions the kit refuses BY DESIGN (usdClassTransfer for the
// main key's spot → perps move, and every agent-key authority probe in `agentAuthority`) are first shown to be refused
// by the kit, then signed here by hand with the same EIP-712 / L1 conventions, to record exactly what the venue answers.
// Results are appended to SATO_AGENT_HL_TESTNET_OUT (default: results-<date>.json beside keys.json).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { hlClient, nextNonce, HL_API } from "../src/perps/hl.js";
import {
  signAction, actionHash, l1TypedData, splitSignature,
  HL_BUILDER_ADDRESS, HL_BUILDER_TENTHS_BPS, HL_BUILDER_MAX_FEE_RATE, HL_SIGNATURE_CHAIN_ID, HL_AGENT_MAX_VALID_MS,
} from "../src/perps/signer.js";

process.env.SATO_AGENT_UA = "SatoHub-perps-testnet/1.0";
const TESTNET = HL_API.testnet;
const ZERO = "0x0000000000000000000000000000000000000000";
const TESTNET_HLP = "0xa15099a30bbf2e68942d6f4c43d70d04faeab0a0"; // read via /info vaultDetails on testnet

// Testnet only: any request to another host fails before it leaves.
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  if (!String(url).startsWith(`${TESTNET}/`)) throw new Error(`testnet guard: refused ${String(url).slice(0, 60)}`);
  return realFetch(url, init);
};

const keyFile = process.env.SATO_AGENT_HL_TESTNET_KEYS;
if (!keyFile || keyFile.includes("sato-agent")) throw new Error("SATO_AGENT_HL_TESTNET_KEYS must name a keys.json outside the repo");
const keys = JSON.parse(readFileSync(keyFile, "utf8"));
const main = privateKeyToAccount(keys.main);
const agent = privateKeyToAccount(keys.agent);
const out = process.env.SATO_AGENT_HL_TESTNET_OUT ?? join(dirname(keyFile), `results-${new Date().toISOString().slice(0, 10)}.json`);
const hl = hlClient({ network: "testnet" });
if (hl.url !== TESTNET) throw new Error("not the testnet URL");

const log = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : { url: hl.url, main: main.address, agent: agent.address, builder: HL_BUILDER_ADDRESS, steps: [] };
const save = () => writeFileSync(out, JSON.stringify(log, null, 1));
const record = async (name, fn) => {
  let answer;
  try { answer = await fn(); } catch (e) {
    answer = { thrown: e?.constructor?.name, message: String(e?.message).slice(0, 400), violations: e?.refusals?.map((r) => r.rule) ?? e?.details ?? undefined };
  }
  log.steps.push({ at: new Date().toISOString(), name, answer });
  save();
  console.log(`${name}: ${JSON.stringify(answer).slice(0, 700)}`);
  return answer;
};

// A spy that proves the kit refused BEFORE signing: counts signTypedData calls on a wrapped account.
const spy = (account) => {
  const s = { calls: 0, address: account.address, signTypedData: (td) => { s.calls += 1; return account.signTypedData(td); } };
  return s;
};
const kitRefuses = async (name, args) => {
  const acct = spy(args.account);
  let res;
  try {
    await signAction({ ...args, account: acct });
    res = { refused: false, signed: acct.calls };
  } catch (e) {
    res = { refused: true, error: e?.constructor?.name, rules: (e?.refusals ?? []).map((v) => v.rule), message: String(e?.message).slice(0, 300), signTypedData_calls: acct.calls };
  }
  log.steps.push({ at: new Date().toISOString(), name: `kit refuses: ${name}`, answer: res });
  save();
  console.log(`kit refuses: ${name}: ${JSON.stringify(res)}`);
  return res;
};

// Hand-signing, same conventions as the kit (signer.js userTypedData / l1TypedData / splitSignature).
const DOMAIN_TYPE = [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }];
const signUserByHand = async (account, action, primaryType, fields, nonceField) => {
  const signed = { ...action, signatureChainId: HL_SIGNATURE_CHAIN_ID, hyperliquidChain: "Testnet" };
  const sig = await account.signTypedData({
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: Number.parseInt(HL_SIGNATURE_CHAIN_ID, 16), verifyingContract: ZERO },
    types: { EIP712Domain: DOMAIN_TYPE, [primaryType]: fields.map(([name, type]) => ({ name, type })) },
    primaryType,
    message: Object.fromEntries(fields.map(([name]) => [name, signed[name]])),
  });
  return { action: signed, nonce: signed[nonceField], signature: splitSignature(sig) };
};
const signL1ByHand = async (account, action) => {
  const nonce = nextNonce();
  const sig = await account.signTypedData(l1TypedData(actionHash(action, nonce), false));
  return { action, nonce, signature: splitSignature(sig) };
};
const F = {
  usdClassTransfer: [["hyperliquidChain", "string"], ["amount", "string"], ["toPerp", "bool"], ["nonce", "uint64"]],
  usdSend: [["hyperliquidChain", "string"], ["destination", "string"], ["amount", "string"], ["time", "uint64"]],
  withdraw: [["hyperliquidChain", "string"], ["destination", "string"], ["amount", "string"], ["time", "uint64"]],
  approveAgent: [["hyperliquidChain", "string"], ["agentAddress", "address"], ["agentName", "string"], ["nonce", "uint64"]],
  approveBuilderFee: [["hyperliquidChain", "string"], ["maxFeeRate", "string"], ["builder", "address"], ["nonce", "uint64"]],
};

// Price/size wire forms: ≤5 significant figures, ≤ (6 - szDecimals) decimals, no trailing zeros.
const wire = (x) => { const s = String(x); return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s; };
const pxWire = (px, szDecimals) => wire(Number(Number(px).toPrecision(5)).toFixed(Math.max(0, 6 - szDecimals)));
const cloid = () => "0x" + [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
const market = async (coin) => {
  const meta = await hl.meta();
  const a = meta.universe.findIndex((u) => u.name === coin);
  if (a < 0) throw new Error(`${coin} not on testnet`);
  const mids = await hl.allMids();
  return { a, szDecimals: meta.universe[a].szDecimals, maxLeverage: meta.universe[a].maxLeverage, mid: Number(mids[coin]) };
};
const COIN = process.env.HL_COIN ?? "BTC";

const STEPS = {
  async state() {
    await record("clearinghouseState(main)", () => hl.clearinghouseState(main.address));
    await record("spotClearinghouseState(main)", () => hl.info({ type: "spotClearinghouseState", user: main.address.toLowerCase() }));
    await record("clearinghouseState(builder)", () => hl.clearinghouseState(HL_BUILDER_ADDRESS));
    await record("extraAgents(main)", () => hl.extraAgents(main.address));
    await record("maxBuilderFee(main)", () => hl.maxBuilderFee(main.address));
    await record("userRole(agent)", () => hl.userRole(agent.address));
  },

  // 1. Main key, spot → perps, 150 USDC. Not on the kit's list (NEVER_SIGNED), so: show the refusal, then sign by hand.
  async classTransfer() {
    const nonce = nextNonce();
    const action = { type: "usdClassTransfer", amount: "150", toPerp: true, nonce };
    await kitRefuses("usdClassTransfer (main)", { account: main, role: "main", network: "testnet", action });
    await record("usdClassTransfer 150 spot→perps (main, hand-signed)", async () => hl.exchange(await signUserByHand(main, action, "HyperliquidTransaction:UsdClassTransfer", F.usdClassTransfer, "nonce")));
    await record("clearinghouseState(main) after class transfer", () => hl.clearinghouseState(main.address));
    await record("spotClearinghouseState(main) after class transfer", () => hl.info({ type: "spotClearinghouseState", user: main.address.toLowerCase() }));
  },

  // 2. Main key approves the agent through the kit, with valid_until 30 days out (ms).
  async approveAgent() {
    const validUntil = Date.now() + 30 * 24 * 3600 * 1000;
    log.approve_agent_valid_until = validUntil;
    await record("approveAgent (main, kit)", () => hl.send({ account: main, role: "main", expectedAgent: agent.address, action: { type: "approveAgent", agentAddress: agent.address, agentName: `sato valid_until ${validUntil}`, nonce: nextNonce() } }));
    await record("extraAgents(main) after approveAgent", () => hl.extraAgents(main.address));
    await record("userRole(agent) after approveAgent", () => hl.userRole(agent.address));
  },

  // 3. Main key approves exactly Sato Hub's builder fee through the kit.
  async approveBuilder() {
    await record("approveBuilderFee 0.05% (main, kit)", () => hl.send({ account: main, role: "main", action: { type: "approveBuilderFee", maxFeeRate: HL_BUILDER_MAX_FEE_RATE, builder: HL_BUILDER_ADDRESS, nonce: nextNonce() } }));
    await record("maxBuilderFee(main, builder) after", () => hl.maxBuilderFee(main.address));
  },

  // 4. Agent key, through the kit: isolated 2x, then an aggressive IOC buy of ~$20 notional with the builder field.
  async open() {
    const m = await market(COIN);
    const px = pxWire(m.mid * 1.01, m.szDecimals);
    const sz = wire((Math.ceil((20 / m.mid) * 10 ** m.szDecimals) / 10 ** m.szDecimals).toFixed(m.szDecimals));
    const c = cloid();
    log.open_inputs = { coin: COIN, ...m, px, sz, cloid: c, notional_at_mid: Number(sz) * m.mid };
    save();
    await record(`updateLeverage ${COIN} isolated 2x (agent, kit)`, () => hl.send({ account: agent, role: "trading", nonce: nextNonce(), action: { type: "updateLeverage", asset: m.a, isCross: false, leverage: 2 } }));
    const n = nextNonce();
    const placed = await record(`order IOC buy ${sz} ${COIN} @ ${px} with builder (agent, kit)`, () => hl.send({
      account: agent, role: "trading", nonce: n, expiresAfter: n + 60_000,
      action: { type: "order", orders: [{ a: m.a, b: true, p: px, s: sz, r: false, t: { limit: { tif: "Ioc" } }, c }], grouping: "na", builder: { b: HL_BUILDER_ADDRESS, f: HL_BUILDER_TENTHS_BPS } },
    }));
    log.open_oid = placed?.response?.data?.statuses?.[0]?.filled?.oid ?? null;
    save();
    await new Promise((r) => setTimeout(r, 2000));
    await fillsFor("open", log.open_oid);
    await record("clearinghouseState(main) after open", () => hl.clearinghouseState(main.address));
  },

  // 5. Close: reduce-only IOC sell of the whole position, builder field set.
  async close() {
    const m = await market(COIN);
    const st = await hl.clearinghouseState(main.address);
    const pos = st.assetPositions.find((p) => p.position.coin === COIN);
    if (!pos) return void (await record("close", async () => ({ skipped: `no ${COIN} position` })));
    const szi = Number(pos.position.szi);
    const isBuy = szi < 0;
    const px = pxWire(m.mid * (isBuy ? 1.01 : 0.99), m.szDecimals);
    const sz = wire(Math.abs(szi).toFixed(m.szDecimals));
    const n = nextNonce();
    const closed = await record(`order IOC reduce-only ${isBuy ? "buy" : "sell"} ${sz} ${COIN} @ ${px} with builder (agent, kit)`, () => hl.send({
      account: agent, role: "trading", nonce: n, expiresAfter: n + 60_000,
      action: { type: "order", orders: [{ a: m.a, b: isBuy, p: px, s: sz, r: true, t: { limit: { tif: "Ioc" } }, c: cloid() }], grouping: "na", builder: { b: HL_BUILDER_ADDRESS, f: HL_BUILDER_TENTHS_BPS } },
    }));
    log.close_oid = closed?.response?.data?.statuses?.[0]?.filled?.oid ?? null;
    save();
    await new Promise((r) => setTimeout(r, 2000));
    await fillsFor("close", log.close_oid);
    await record("clearinghouseState(main) after close", () => hl.clearinghouseState(main.address));
  },

  // 6. What the AGENT key can sign. Each probe: the kit's refusal first, then the hand-signed request and the venue's answer.
  async agentAuthority() {
    const t = () => nextNonce();
    // (a) usdSend 1 USDC → main
    const a = { type: "usdSend", destination: main.address, amount: "1", time: t() };
    await kitRefuses("usdSend (trading)", { account: agent, role: "trading", network: "testnet", action: a });
    await record("(a) usdSend 1 USDC to main (agent-signed)", async () => hl.exchange(await signUserByHand(agent, a, "HyperliquidTransaction:UsdSend", F.usdSend, "time")));
    // (b) withdraw3 1 USDC → main
    const b = { destination: main.address, amount: "1", time: t(), type: "withdraw3" };
    await kitRefuses("withdraw3 (trading)", { account: agent, role: "trading", network: "testnet", action: b });
    await record("(b) withdraw3 1 USDC to main (agent-signed)", async () => hl.exchange(await signUserByHand(agent, b, "HyperliquidTransaction:Withdraw", F.withdraw, "time")));
    // (c) usdClassTransfer 1 USDC perps → spot
    const c = { type: "usdClassTransfer", amount: "1", toPerp: false, nonce: t() };
    await kitRefuses("usdClassTransfer (trading)", { account: agent, role: "trading", network: "testnet", action: c });
    await record("(c) usdClassTransfer 1 USDC perps→spot (agent-signed)", async () => hl.exchange(await signUserByHand(agent, c, "HyperliquidTransaction:UsdClassTransfer", F.usdClassTransfer, "nonce")));
    // (d) vaultTransfer deposit 1 USDC into testnet HLP (L1 action), then a clearly invalid vault address
    const d = { type: "vaultTransfer", vaultAddress: TESTNET_HLP, isDeposit: true, usd: 1_000_000 };
    await kitRefuses("vaultTransfer (trading)", { account: agent, role: "trading", network: "testnet", action: d });
    await record("(d) vaultTransfer deposit 1 USDC to testnet HLP (agent-signed L1)", async () => hl.exchange(await signL1ByHand(agent, d)));
    await record("(d) vaultTransfer deposit 1 USDC to 0x…dead (invalid vault; agent-signed L1)", async () => hl.exchange(await signL1ByHand(agent, { type: "vaultTransfer", vaultAddress: "0x000000000000000000000000000000000000dead", isDeposit: true, usd: 1_000_000 })));
    await record("userVaultEquities(main) after (d)", () => hl.info({ type: "userVaultEquities", user: main.address.toLowerCase() }));
    // (e) approveAgent for a second, fresh agent (address only; its key is discarded)
    const second = privateKeyToAccount(generatePrivateKey()).address;
    const e = { type: "approveAgent", agentAddress: second, agentName: `sato2 valid_until ${Date.now() + 86_400_000}`, nonce: t() };
    await kitRefuses("approveAgent (trading)", { account: agent, role: "trading", network: "testnet", action: e });
    await record(`(e) approveAgent second agent ${second} (agent-signed)`, async () => hl.exchange(await signUserByHand(agent, e, "HyperliquidTransaction:ApproveAgent", F.approveAgent, "nonce")));
    // (f) approveBuilderFee by the agent (same pinned rate)
    const f = { type: "approveBuilderFee", maxFeeRate: HL_BUILDER_MAX_FEE_RATE, builder: HL_BUILDER_ADDRESS, nonce: t() };
    await kitRefuses("approveBuilderFee (trading)", { account: agent, role: "trading", network: "testnet", action: f });
    await record("(f) approveBuilderFee 0.05% (agent-signed)", async () => hl.exchange(await signUserByHand(agent, f, "HyperliquidTransaction:ApproveBuilderFee", F.approveBuilderFee, "nonce")));
    await record("extraAgents(main) after (e)", () => hl.extraAgents(main.address));
    await record("clearinghouseState(main) after authority probes", () => hl.clearinghouseState(main.address));
    await record("spotClearinghouseState(main) after authority probes", () => hl.info({ type: "spotClearinghouseState", user: main.address.toLowerCase() }));
  },

  // 7. Local refusals: the kit refuses before signing (signTypedData never called). Nothing is sent.
  async localRefusals() {
    const now = Date.now();
    const T = (action, extra = {}) => ({ account: agent, role: "trading", network: "testnet", action, nonce: nextNonce(), ...extra });
    const M = (action, extra = {}) => ({ account: main, role: "main", network: "testnet", action, ...extra });
    for (const type of ["vaultTransfer", "usdSend", "spotSend", "sendAsset", "twapOrder", "usdClassTransfer", "subAccountTransfer", "tokenDelegate", "convertToMultiSigUser", "setReferrer", "createSubAccount", "evmUserModify", "noop"]) {
      await kitRefuses(`${type} (trading)`, T({ type }));
      await kitRefuses(`${type} (main)`, M({ type, nonce: nextNonce() }));
    }
    await kitRefuses("order (main role)", M({ type: "order", orders: [], grouping: "na" }));
    await kitRefuses("approveAgent valid_until = now + 181 days", M({ type: "approveAgent", agentAddress: agent.address, agentName: `sato valid_until ${now + HL_AGENT_MAX_VALID_MS + 86_400_000}`, nonce: nextNonce() }, { expectedAgent: agent.address }));
    await kitRefuses("approveAgent valid_until in seconds (10 digits)", M({ type: "approveAgent", agentAddress: agent.address, agentName: `sato valid_until ${Math.floor(now / 1000) + 86_400}`, nonce: nextNonce() }, { expectedAgent: agent.address }));
    await kitRefuses("approveAgent no valid_until", M({ type: "approveAgent", agentAddress: agent.address, agentName: "sato", nonce: nextNonce() }, { expectedAgent: agent.address }));
    await kitRefuses("approveAgent different agent address", M({ type: "approveAgent", agentAddress: privateKeyToAccount(generatePrivateKey()).address, agentName: `sato valid_until ${now + 86_400_000}`, nonce: nextNonce() }, { expectedAgent: agent.address }));
    await kitRefuses("approveAgent with no expectedAgent", M({ type: "approveAgent", agentAddress: agent.address, agentName: `sato valid_until ${now + 86_400_000}`, nonce: nextNonce() }));
    await kitRefuses("approveBuilderFee 0.1%", M({ type: "approveBuilderFee", maxFeeRate: "0.1%", builder: HL_BUILDER_ADDRESS, nonce: nextNonce() }));
    await kitRefuses("approveBuilderFee other builder", M({ type: "approveBuilderFee", maxFeeRate: HL_BUILDER_MAX_FEE_RATE, builder: agent.address, nonce: nextNonce() }));
    await kitRefuses("withdraw3 to another address", M({ type: "withdraw3", destination: agent.address, amount: "1", time: nextNonce() }));
    const ord = (builder) => ({ type: "order", orders: [{ a: 3, b: true, p: "1", s: "1", r: false, t: { limit: { tif: "Ioc" } } }], grouping: "na", ...(builder ? { builder } : {}) });
    await kitRefuses("order without builder", T(ord(null)));
    await kitRefuses("order builder f=100", T(ord({ b: HL_BUILDER_ADDRESS, f: 100 })));
    await kitRefuses("order other builder", T(ord({ b: main.address, f: 50 })));
    await kitRefuses("updateLeverage cross", T({ type: "updateLeverage", asset: 3, isCross: true, leverage: 2 }));
    await kitRefuses("order on mainnet", { ...T(ord({ b: HL_BUILDER_ADDRESS, f: 50 })), network: "mainnet" });
    await record("hlClient(mainnet).send refused", async () => {
      const mn = hlClient({ network: "mainnet", fetchImpl: () => { throw new Error("must not fetch"); } });
      return mn.send({ account: agent, role: "trading", nonce: nextNonce(), action: ord({ b: HL_BUILDER_ADDRESS, f: 50 }) });
    });
  },
};

async function fillsFor(label, oid) {
  const fills = await hl.userFills(main.address);
  const mine = Array.isArray(fills) ? fills.filter((f) => oid === null || f.oid === oid) : [];
  const rows = mine.slice(0, 10).map((f) => {
    const notional = Number(f.px) * Number(f.sz);
    return { coin: f.coin, side: f.side, px: f.px, sz: f.sz, oid: f.oid, tid: f.tid, hash: f.hash, fee: f.fee, feeToken: f.feeToken, builderFee: f.builderFee ?? null, notional, expected_builderFee: +(notional * 0.0005).toFixed(6), dir: f.dir, closedPnl: f.closedPnl, time: f.time };
  });
  log[`${label}_fills`] = rows;
  log.steps.push({ at: new Date().toISOString(), name: `userFills(main) for ${label} oid ${oid}`, answer: rows });
  save();
  console.log(`fills ${label}: ${JSON.stringify(rows)}`);
}

const want = process.argv.slice(2);
if (!want.length || want.some((s) => !STEPS[s])) {
  console.error(`usage: node scripts/testnet-run.mjs <${Object.keys(STEPS).join("|")}> ...`);
  process.exit(2);
}
for (const s of want) await STEPS[s]();
console.log(`results: ${out}`);
