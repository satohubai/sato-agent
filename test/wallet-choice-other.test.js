// The rest of what an outside wallet ("an account you already have") does through the kit: send with the folder's own keys made
// unusable, checkout, a gift card, bridge, the read commands, a wallet choice changed mid-command, and perps revoke under a stop.

import assert from "node:assert/strict";
import test from "node:test";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { encodeAbiParameters, encodeEventTopics, recoverTransactionAddress, recoverTypedDataAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bitrefillWorld, CODE } from "./bitrefill-world.js";
import { compiledOf, EVM, folder, seen, signedBy, SVM, TO, TO_SOL, USDC, USDC_SOL } from "./outside-world.js";
import { fakeChain, transferLog } from "./swap-evm-helpers.js";

const PAY = ["evm", "solana"];
const signedAs = (row) => [row.chain, row.signer, row.signer_address];

/** Point this test process at a kit folder, as a spawned command would be. */
const enter = (w) => Object.assign(process.env, w.env());

test("send on both chains never builds a key from the folder's wallet file: with unusable keys there the chosen wallet still signs", async () => {
  const w = await folder({ choose: PAY });
  w.breakOwnKeys();
  const evm = await w.run(["send", "--chain", "base", "--to", TO, "--amount", "2", "--asset", "USDC", "--skip-check"]);
  assert.equal(evm.status, 0, evm.all);
  const svm = await w.run(["send", "--chain", "solana", "--to", TO_SOL, "--amount", "3", "--asset", "USDC", "--skip-check"]);
  assert.equal(svm.status, 0, svm.all);
  assert.deepEqual(w.signed(), ["evm signTx", "svm signTx"]);
  assert.ok(![evm.all, svm.all].join("").match(/not-a-key|bm90IGEga2V5/), "the key fields are not printed");
  // The control: the same unusable keys do stop a signature by the folder's own wallet.
  await w.owner("wallet", "use", "local", "evm");
  const own = await w.run(["send", "--chain", "base", "--to", TO, "--amount", "1", "--asset", "USDC", "--skip-check"]);
  assert.notEqual(own.status, 0, own.all);
  assert.equal(w.signed().length, 2);
});

test("checkout: a Solana Pay request and an EIP-681 link are each paid by the chosen wallet", async () => {
  const w = await folder({ choose: PAY, limits: ["--per-tx", "200", "--per-day", "1000", "--purchases", "auto"] });
  const sol = await w.run(["checkout", `solana:${TO_SOL}?amount=3&spl-token=${USDC_SOL}`, "--skip-check"]);
  assert.equal(sol.status, 0, sol.all);
  const tx = seen.solSent.at(-1);
  assert.equal(compiledOf(tx).staticAccounts[0], SVM);
  assert.deepEqual(signedBy(tx), [SVM]);
  const evm = await w.run(["checkout", `ethereum:${USDC}@8453/transfer?address=${TO}&uint256=2000000`, "--skip-check"]);
  assert.equal(evm.status, 0, evm.all);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: seen.sent.at(-1) }), EVM);
  const paid = w.spends().filter((r) => r.signer === "external-command");
  assert.deepEqual(paid.map(signedAs), [["solana", "external-command", SVM], ["base", "external-command", EVM]]);
});

test("giftcard buy signs the store's sign-in and the payment with the chosen wallet", async () => {
  const w = await folder({ choose: ["evm"], ops: ["signTx", "signTypedData", "signMessage"], limits: ["--per-tx", "50", "--per-day", "100", "--purchases", "auto"] });
  w.breakOwnKeys();
  const r = await w.run(["giftcard", "buy", "amazon-us", "--value", "25"]);
  assert.equal(r.status, 0, r.all);
  assert.match(r.stdout, new RegExp(CODE));
  assert.deepEqual(w.signed(), ["evm signMessage", "evm signTypedData"]);
  const [row] = w.spends();
  assert.deepEqual(signedAs(row).slice(1), ["external-command", EVM]);
});

const BUY_LIMITS = ["--per-tx", "50", "--per-day", "100", "--purchases", "auto"];
/** The wallet address in a Bitrefill sign-in header the fake received. */
const signedInAs = (log) => JSON.parse(Buffer.from(log.find((r) => r.siwx).siwx, "base64").toString("utf8")).address;

test("giftcard: a wallet choice changed after the sign-in pays nothing: the wallet that signed in is the one that pays", async () => {
  const w = await folder({ choose: ["evm"], ops: ["signTx", "signTypedData", "signMessage"], limits: BUY_LIMITS });
  enter(w);
  const { buyGiftcard } = await import("../src/bitrefill.js");
  const { storeSigner } = await import("../src/wallet-choice.js");
  const world = bitrefillWorld();
  const fetchImpl = async (input, init) => {
    const res = await world.fetch(input, init);
    if (world.log.at(-1).path === "/x402/invoice/create") storeSigner("evm", "local"); // the owner changes the wallet here
    return res;
  };
  await assert.rejects(() => buyGiftcard({ product: "amazon-us", value: "25" }, { fetchImpl }), /the wallet that signed in to Bitrefill .* is not the one that would pay/);
  assert.equal(signedInAs(world.log), EVM);
  assert.deepEqual(w.signed(), ["evm signMessage"], "no payment was signed");
  assert.ok(!world.log.some((r) => r.paid), "no payment was sent");
  assert.deepEqual(w.spends(), []);
});

test("giftcard: a program's own signer both signs in and pays", async () => {
  const w = await folder({ choose: [], limits: BUY_LIMITS });
  enter(w);
  const { buyGiftcard } = await import("../src/bitrefill.js");
  const { createLocalEvmAdapter } = await import("../src/signers/local.js");
  const own = privateKeyToAccount(generatePrivateKey());
  const signer = createLocalEvmAdapter({ deps: { account: () => own, address: () => own.address } });
  const world = bitrefillWorld();
  const r = await buyGiftcard({ product: "amazon-us", value: "25" }, { signer, fetchImpl: world.fetch });
  assert.equal(signedInAs(world.log), own.address);
  assert.equal(world.log.find((x) => x.paid).payment.payload.authorization.from, own.address, JSON.stringify(r));
});

test("the read commands show the chosen wallet: fund, report and the default pay-to of sell offer", async () => {
  const w = await folder({ choose: PAY });
  for (const [chain, mine, own] of [["base", EVM, w.mine.base], ["solana", SVM, w.mine.solana]]) {
    const fund = await w.run(["fund", "--chain", chain, "--amount", "5", "--json"]);
    assert.equal(fund.status, 0, fund.all);
    assert.ok(fund.stdout.includes(mine) && !fund.stdout.includes(own), `fund ${chain}: ${fund.stdout}`);
    const offer = await w.json("sell", "offer", "--price", "1", "--chain", chain, ...(chain === "solana" ? ["--facilitator", "https://x402.test/facilitator"] : []));
    assert.ok(JSON.stringify(offer).includes(`"pay_to":"${mine}"`), JSON.stringify(offer));
  }
  const report = await w.run(["report", "--json"]);
  assert.equal(report.status, 0, report.all);
  assert.ok(report.stdout.includes(EVM) && report.stdout.includes(SVM), report.stdout);
  assert.ok(!report.stdout.includes(w.mine.base) && !report.stdout.includes(w.mine.solana), report.stdout);
  assert.deepEqual(w.signed(), []);
});

test("a wallet choice changed while a payment runs signs nothing and releases what was reserved", async () => {
  const w = await folder({ choose: ["evm"], ops: ["signTx", "signTypedData"] });
  enter(w);
  const { pay } = await import("../src/x402.js");
  const { storeSigner } = await import("../src/wallet-choice.js");
  const { spentLast24h } = await import("../src/ledger.js");
  const seller = async (input, init) => {
    const { encodePaymentRequiredHeader } = await import("@x402/core/http");
    const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
    assert.ok(!headers.has("payment-signature"), "no payment is ever sent");
    const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "500000", asset: USDC, payTo: TO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
    return new Response("{}", { status: 402, headers: { "payment-required": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: "https://x402.test/evm" }, accepts }) } });
  };
  const real = ExactEvmScheme.prototype.createPaymentPayload;
  let e;
  try {
    ExactEvmScheme.prototype.createPaymentPayload = function (...args) {
      assert.equal(spentLast24h().usd, 0.5, "the payment is reserved by now");
      storeSigner("evm", "local"); // the owner's choice changes after the reservation, before the signature
      return real.apply(this, args);
    };
    e = await pay("https://x402.test/evm", { chain: "base", fetchImpl: seller }).then(() => null, (x) => x);
  } finally {
    ExactEvmScheme.prototype.createPaymentPayload = real;
  }
  assert.match(String(e?.message), /the wallet choice changed while this command ran, so nothing was signed/, String(e?.stack));
  assert.deepEqual(w.signed(), [], "the wallet was never asked");
  assert.equal(spentLast24h().usd, 0, "the reservation was released");
});

test("bridge: the chosen wallet signs both transactions and is the destination", async () => {
  const w = await folder({ choose: ["evm"], chains: "base,arbitrum,solana", limits: ["--per-tx", "5000", "--per-day", "20000", "--bridges", "on"] });
  enter(w);
  const B = await import("../src/bridge/run.js");
  const { clientAccount } = await import("../src/signers/sign.js");
  const { evmChain } = await import("../src/chains.js");
  const give = 1_000_000_000n;
  const take = 997_500_000n;
  const fee = 10n ** 15n;
  const orderId = `0x${"be".repeat(32)}`;
  const taker = "0x555ce236c0220695b68341bc48c68d52210cc35b";
  const affiliateTo = "0xcEE53Eb001d4d1743EF9df333Dcf45bC38622bE9";
  const tokenIn = evmChain("base").stables.USDC.address;
  const tokenOut = evmChain("arbitrum").stables.USDC.address;
  const percentFee = (give * 4n) / 10_000n;
  const affiliate = (give * 25n) / 10_000n;
  const order = { makerOrderNonce: 1n, makerSrc: EVM, giveChainId: 8453n, giveTokenAddress: tokenIn, giveAmount: give - percentFee - affiliate, takeChainId: 42161n, takeTokenAddress: tokenOut, takeAmount: take, receiverDst: EVM, givePatchAuthoritySrc: EVM, orderAuthorityAddressDst: EVM, allowedTakerDst: taker, allowedCancelBeneficiarySrc: "0x", externalCall: "0x" };
  const log = {
    address: B.DLN_SOURCE.toLowerCase(),
    topics: encodeEventTopics({ abi: B.CREATED_ORDER_EVENT, eventName: "CreatedOrder" }),
    data: encodeAbiParameters(B.CREATED_ORDER_EVENT[0].inputs, [order, orderId, `0x${affiliateTo.slice(2).toLowerCase()}${affiliate.toString(16).padStart(64, "0")}`, fee, percentFee, 0, "0x"]),
  };
  const { c, state } = fakeChain({ address: EVM, real: true, balance: 10n ** 18n, receipts: ["success", { status: "success", logs: [log], spends: give }] });
  c.account = clientAccount(); // the chosen wallet, as the real client carries it
  const asked = [];
  const response = {
    mode: "build-tx", chain: "Base", chain_out: "Arbitrum", venue: "debridge", token_in: tokenIn, token_out: tokenOut,
    amount_in: give.toString(), amount_out: take.toString(), sato_fee_bps: 25, sato_fee_tier: "cross_chain", sato_fee_recipient: affiliateTo, simulation: { ok: true },
    bridge: { protocol: "debridge-dln", order_id: orderId, fix_fee_wei: fee.toString(), take_amount: take.toString(), allowed_taker_dst: taker },
    tx: { to: B.DLN_SOURCE, data: `0xb9303701${"00".repeat(64)}`, value: fee.toString(), chain_id: 8453, approval_target: B.DLN_SOURCE },
    meta: { signature: { alg: "EdDSA", kid: "test", sig: "x", signed_at: new Date().toISOString() } },
  };
  const deps = {
    c,
    callTool: async (name, args) => (asked.push(args), { structured: response, isError: false }),
    verifySignature: async () => ({ ok: true }),
    verifyDlnTx: async () => ({ order: {}, orderIdHint: orderId, giveAmount: give, takeAmount: take, fixFeeWei: fee, value: fee, feeBps: 25, feeAmount: affiliate, approvalSpender: B.DLN_SOURCE, allowedTakerDst: taker }),
    readFixFee: async () => fee,
    oraclePrice: async (asset) => ({ asset, usd: 2500, updated_at: new Date().toISOString(), age_s: 20, source: "chainlink:test" }),
    simulate: async ({ calls }) => [{ calls: calls.map((call) => ({ status: "0x1", gasUsed: "0x30000", logs: call.data.startsWith("0x095ea7b3") ? [] : [transferLog("0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", EVM, B.DLN_SOURCE, fee), transferLog(tokenIn, EVM, B.DLN_SOURCE, give)] })) }],
  };
  const { prepared } = await B.runBridge({ chain: "base", toChain: "arbitrum", asset: "USDC", amount: "1000" }, {}, deps);
  const done = await prepared.execute();
  assert.ok(done, "the bridge ran");
  const [quote] = asked;
  assert.deepEqual([quote.taker, quote.recipient ?? quote.taker], [EVM, EVM], `what Sato Hub is asked: ${JSON.stringify(quote)}`);
  assert.deepEqual(w.signed(), ["evm signTx", "evm signTx"]);
  const [approveId, orderStep] = w.ids().map((l) => l.split(" ")[2]);
  assert.deepEqual([approveId.split(":")[1], orderStep.split(":")[1], approveId.split(":")[0]], ["approve", "order", orderStep.split(":")[0]]);
  assert.equal(state.hashes.length, 2);
  const [row] = w.spends().filter((r) => r.kind === "bridge");
  assert.deepEqual(signedAs(row), ["base", "external-command", EVM]);
});

test("perps revoke with an outside wallet still runs while the owner's stop is on; perps open refuses", async () => {
  const w = await folder({ choose: ["evm"], ops: ["signTx", "signTypedData"] });
  enter(w);
  const { hlClient } = await import("../src/perps/hl.js");
  const { percentToTenthsBps, userTypedData } = await import("../src/perps/signer.js");
  const { perpsEnable, perpsRevoke } = await import("../src/perps/setup.js");
  const { setPolicy } = await import("../src/policy.js");
  const { NeedsApproval } = await import("../src/errors.js");
  const hub = { fee: 0, agents: [], signers: [] };
  const answer = (x) => ({ ok: true, status: 200, text: async () => JSON.stringify(x) });
  const hl = hlClient({
    network: "testnet",
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (String(url).endsWith("/info")) return answer({ legalCheck: { ipAllowed: true, acceptedTerms: true, userAllowed: true }, maxBuilderFee: hub.fee, extraAgents: hub.agents }[body.type] ?? null);
      const a = body.action;
      const { r, s, v } = body.signature;
      hub.signers.push(await recoverTypedDataAddress({ ...userTypedData(a.type, a), signature: `0x${BigInt(r).toString(16).padStart(64, "0")}${BigInt(s).toString(16).padStart(64, "0")}${v.toString(16)}` }));
      if (a.type === "approveBuilderFee") hub.fee = percentToTenthsBps(a.maxFeeRate);
      if (a.type === "approveAgent") {
        const [name, until] = a.agentName.split(" valid_until ");
        hub.agents = [...hub.agents.filter((x) => x.name !== name), { name, address: a.agentAddress.toLowerCase(), validUntil: Number(until) }];
      }
      return answer({ status: "ok", response: { type: "default" } });
    },
  });
  setPolicy({ perps: "on", perpMarkets: "BTC", perpMaxOrder: "100", perpMaxDay: "300", perpMaxLeverage: "3", perpMaxOrdersPerDay: "10" });
  let approve = null;
  for (let i = 0; i < 6; i++) {
    try {
      await perpsEnable({ network: "testnet", hl, keyDays: "30", approve });
      break;
    } catch (e) {
      if (!(e instanceof NeedsApproval)) throw e;
      approve = e.approval.code;
    }
  }
  assert.deepEqual(hub.signers, [EVM, EVM], "enable: both approvals signed by the chosen wallet");
  const stopped = await w.run(["stop"]);
  assert.equal(stopped.status, 0, stopped.all);
  const open = await w.run(["perps", "open", "--market", "BTC", "--side", "buy", "--size", "0.001", "--leverage", "2"]);
  assert.equal(open.status, 3, open.all);
  assert.match(open.all, /kit_stopped/);
  const r = await perpsRevoke({ network: "testnet", hl });
  assert.deepEqual(r.problems, []);
  assert.equal(hub.fee, 0);
  assert.deepEqual(hub.signers, [EVM, EVM, EVM, EVM]);
  assert.equal(w.signed().length, 4);
});
