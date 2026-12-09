// Hyperliquid TESTNET run. Opt-in only (SATO_AGENT_HL_TESTNET=1), never in CI.
//
//   SATO_AGENT_HL_TESTNET=1 SATO_AGENT_HL_TESTNET_KEYS=/path/outside/repo/keys.json npm test -- test/perps-testnet.test.js
//
// keys.json holds { "main": "0x…", "agent": "0x…" }: throwaway testnet keys made for this run, kept outside the
// repo, never printed. The run approves Sato Hub's builder fee and an agent (trading) key with the main key, places and
// cancels a tiny order with the agent key, then signs vaultTransfer, withdraw3 and usdSend WITH THE AGENT KEY (outside
// the kit's closed list, by hand, in this test only) and records exactly what Hyperliquid answers. Results go to
// SATO_AGENT_HL_TESTNET_OUT (default: results.json beside keys.json). Every request goes to the testnet URL only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { hlClient, nextNonce, HL_API } from "../src/perps/hl.js";
import { actionHash, l1TypedData, splitSignature, HL_BUILDER_ADDRESS, HL_BUILDER_TENTHS_BPS, HL_BUILDER_MAX_FEE_RATE, HL_SIGNATURE_CHAIN_ID } from "../src/perps/signer.js";

const ON = process.env.SATO_AGENT_HL_TESTNET === "1" && !process.env.CI;

test("Hyperliquid testnet: builder fee, agent key, order + cancel, and what the agent key can sign", { skip: !ON && "set SATO_AGENT_HL_TESTNET=1 (never in CI)" }, async () => {
  const keyFile = process.env.SATO_AGENT_HL_TESTNET_KEYS;
  assert.ok(keyFile, "SATO_AGENT_HL_TESTNET_KEYS must name a keys.json outside the repo");
  assert.ok(!keyFile.includes("sato-agent"), "the key file must live outside the repo");
  const keys = JSON.parse(readFileSync(keyFile, "utf8"));
  const main = privateKeyToAccount(keys.main);
  const agent = privateKeyToAccount(keys.agent);
  const out = process.env.SATO_AGENT_HL_TESTNET_OUT ?? join(dirname(keyFile), "results.json");
  const hl = hlClient({ network: "testnet" });
  assert.equal(hl.url, HL_API.testnet);
  const log = { at: new Date().toISOString(), url: hl.url, main: main.address, agent: agent.address, steps: [] };
  const record = async (name, fn) => {
    let answer;
    try { answer = await fn(); } catch (e) { answer = { thrown: e?.constructor?.name, message: String(e?.message).slice(0, 400) }; }
    log.steps.push({ name, answer });
    writeFileSync(out, JSON.stringify(log, null, 1));
    return answer;
  };

  await record("clearinghouseState(main)", () => hl.clearinghouseState(main.address));
  await record("legalCheck(main)", () => hl.legalCheck(main.address));
  await record("userRole(main)", () => hl.userRole(main.address));

  // 1. Main key: approve exactly Sato Hub's fee, then an agent (trading) key, valid ≤ 180 days.
  await record("approveBuilderFee (main)", () => hl.send({ account: main, role: "main", action: { type: "approveBuilderFee", maxFeeRate: HL_BUILDER_MAX_FEE_RATE, builder: HL_BUILDER_ADDRESS, nonce: nextNonce() } }));
  await record("maxBuilderFee(main)", () => hl.maxBuilderFee(main.address));
  const validUntil = Date.now() + 7 * 24 * 3600 * 1000;
  await record("approveAgent (main)", () => hl.send({ account: main, role: "main", action: { type: "approveAgent", agentAddress: agent.address, agentName: `sato valid_until ${validUntil}`, nonce: nextNonce() }, expectedAgent: agent.address }));
  await record("extraAgents(main)", () => hl.extraAgents(main.address));
  await record("userRole(agent)", () => hl.userRole(agent.address));

  // 2. Agent key: isolated leverage, a tiny resting BTC buy far below the mid (with the builder field), then cancel it.
  const meta = await hl.meta();
  const btc = meta.universe.findIndex((u) => u.name === "BTC");
  const mids = await hl.allMids();
  const mid = Number(mids.BTC);
  const px = String(Math.round(mid * 0.5)); // far from the mid: rests, never fills
  const sz = (Math.ceil((11 / Number(px)) * 1e5) / 1e5).toFixed(5).replace(/0+$/, ""); // ≈ $11 notional (venue minimum $10)
  log.order_inputs = { asset: btc, mid, px, sz };
  await record("updateLeverage isolated 1x (agent)", () => hl.send({ account: agent, role: "trading", action: { type: "updateLeverage", asset: btc, isCross: false, leverage: 1 }, nonce: nextNonce() }));
  const cloid = "0x" + [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const n = nextNonce();
  const placed = await record("order GTC with builder (agent)", () => hl.send({
    account: agent, role: "trading", nonce: n, expiresAfter: n + 60_000,
    action: { type: "order", orders: [{ a: btc, b: true, p: px, s: sz, r: false, t: { limit: { tif: "Gtc" } }, c: cloid }], grouping: "na", builder: { b: HL_BUILDER_ADDRESS, f: HL_BUILDER_TENTHS_BPS } },
  }));
  const oid = placed?.response?.data?.statuses?.[0]?.resting?.oid;
  await record("orderStatus by cloid", () => hl.orderStatus(main.address, cloid));
  if (oid !== undefined) await record("cancel (agent)", () => hl.send({ account: agent, role: "trading", action: { type: "cancel", cancels: [{ a: btc, o: oid }] }, nonce: nextNonce() }));
  else await record("cancelByCloid (agent)", () => hl.send({ account: agent, role: "trading", action: { type: "cancelByCloid", cancels: [{ asset: btc, cloid }] }, nonce: nextNonce() }));

  // 3. Privileged actions signed by the AGENT key, by hand (the kit's signer refuses all three). Tiny amounts; the
  //    destinations are the main account itself or a testnet vault address read from Hyperliquid, never a third party's wallet.
  const signL1 = async (account, action) => {
    const nonce = nextNonce();
    const sig = await account.signTypedData(l1TypedData(actionHash(action, nonce), false));
    return { action, nonce, signature: splitSignature(sig) };
  };
  const signUser = async (account, action, primaryType, fields) => {
    const signed = { ...action, signatureChainId: HL_SIGNATURE_CHAIN_ID, hyperliquidChain: "Testnet" };
    const sig = await account.signTypedData({
      domain: { name: "HyperliquidSignTransaction", version: "1", chainId: Number.parseInt(HL_SIGNATURE_CHAIN_ID, 16), verifyingContract: "0x0000000000000000000000000000000000000000" },
      types: { [primaryType]: fields }, primaryType, message: signed,
    });
    return { action: signed, nonce: signed.time, signature: splitSignature(sig) };
  };
  const sendFields = [{ name: "hyperliquidChain", type: "string" }, { name: "destination", type: "string" }, { name: "amount", type: "string" }, { name: "time", type: "uint64" }];
  const vaults = await record("vaultSummaries", () => hl.info({ type: "vaultSummaries" }));
  // Only a vault Hyperliquid itself lists; with none listed the step is skipped and recorded as skipped, never sent elsewhere.
  const vault = Array.isArray(vaults) ? vaults.find((v) => /^0x[0-9a-fA-F]{40}$/.test(v?.summary?.vaultAddress ?? ""))?.summary.vaultAddress : undefined;
  log.vault_used = vault ?? null;
  if (vault) await record("vaultTransfer deposit 1 USDC (agent key)", async () => hl.exchange(await signL1(agent, { type: "vaultTransfer", vaultAddress: vault.toLowerCase(), isDeposit: true, usd: 1_000_000 })));
  else log.steps.push({ name: "vaultTransfer deposit 1 USDC (agent key)", answer: { skipped: "no vault listed by vaultSummaries; not sent" } });
  await record("withdraw3 to main, 2 USDC (agent key)", async () => hl.exchange(await signUser(agent, { destination: main.address, amount: "2", time: nextNonce(), type: "withdraw3" }, "HyperliquidTransaction:Withdraw", sendFields)));
  await record("usdSend to agent address, 1 USDC (agent key)", async () => hl.exchange(await signUser(agent, { destination: agent.address, amount: "1", time: nextNonce(), type: "usdSend" }, "HyperliquidTransaction:UsdSend", sendFields)));
  await record("clearinghouseState(main) after", () => hl.clearinghouseState(main.address));

  // The run's job is to record answers; it passes when every step got an answer from testnet. The run has exactly 17 steps:
  // 3 reads, 5 for the fee and the agent, 4 for leverage + order + status + cancel, then vaultSummaries, the vault deposit (sent
  // or recorded as skipped), withdraw3, usdSend and the closing read.
  assert.equal(log.steps.length, 17);
  for (const s of log.steps) assert.notEqual(s.answer, undefined, `${s.name} has no answer`);
});
