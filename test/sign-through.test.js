// The commands sign through the signer adapters. What the kit's own wallet signs is byte for byte what the code before that signed:
// test/sign-goldens.json was written by running that code on these same inputs, with test keys made of one repeated byte.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.SATO_AGENT_HOME = mkdtempSync(join(tmpdir(), "sato-sign-through-"));

const { createKeyPairSignerFromBytes, getBase64Encoder, getTransactionDecoder } = await import("@solana/kit");
const { USDC_MINT, buildUsdcTransfer, unsignedUsdcTransferWire } = await import("../src/solana.js");
const { buildSolanaSend } = await import("../src/send/solana.js");
const { signWithAgent } = await import("../src/purchase-solana.js");
const { solanaSigner } = await import("../src/x402-solana.js");
const { DLN, KEY, PAYEE, ROUTER, USDC, approveData, goldenClient, kyberData, transferData } = await import("./sign-golden-client.js");
const { NATIVE_PLACEHOLDER } = await import("../src/chains.js");
const { signAndSend } = await import("../src/base.js");

const GOLDEN = JSON.parse(readFileSync(new URL("./sign-goldens.json", import.meta.url), "utf8"));
const SECRET = Uint8Array.from(GOLDEN.address.secret);
const TO = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const BLOCKHASH = { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 1000n };
const plain = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
const tx = (wire) => getTransactionDecoder().decode(getBase64Encoder().encode(wire));

test("Solana: a USDC transfer, a send and a purchase payment are the bytes signed before", async () => {
  assert.deepEqual(plain(await buildUsdcTransfer({ secret: SECRET, to: TO, units: 1_500_000n, blockhash: BLOCKHASH })), GOLDEN.usdc);
  assert.deepEqual(plain(await buildSolanaSend({ secret: SECRET, to: TO, asset: { kind: "native" }, units: 5_000n, blockhash: BLOCKHASH })), GOLDEN.sendSol);
  const unsigned = await unsignedUsdcTransferWire({ owner: GOLDEN.address.svm, to: TO, units: 1_500_000n, blockhash: BLOCKHASH });
  assert.equal(unsigned, GOLDEN.unsigned);
  const expect = { chain: "solana", asset: USDC_MINT, maxUnits: 1_500_000n };
  assert.deepEqual(plain(await signWithAgent(tx(unsigned), await createKeyPairSignerFromBytes(SECRET), { expect })), GOLDEN.withAgent);
});

test("Solana: what x402 is handed signs as the key pair signer did", async () => {
  const own = await createKeyPairSignerFromBytes(SECRET);
  const through = await solanaSigner(SECRET, { expect: () => ({ chain: "solana", asset: USDC_MINT, amountUnits: 1_500_000n, recipient: TO }) });
  assert.equal(through.address, own.address);
  const [was] = await own.signTransactions([tx(GOLDEN.unsigned)]);
  const [now] = await through.signTransactions([tx(GOLDEN.unsigned)]);
  assert.deepEqual(Buffer.from(now[own.address]), Buffer.from(was[own.address]));
  assert.deepEqual(Object.keys(now), [own.address]);
});

// The golden's own inputs (read back from its bytes), signed the way src/base.js signs: through a viem wallet client with a local account.
test("EVM: a prepared transaction signed through the adapter is the bytes signed before", async () => {
  const { createWalletClient, custom, parseTransaction } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { base } = await import("viem/chains");
  const { signEvmTx } = await import("../src/signers/sign.js");
  const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
  assert.equal(account.address, GOLDEN.address.evm);
  const wallet = createWalletClient({ account, chain: base, transport: custom({ request: async () => "0x2105" }) });
  const { r: _r, s: _s, v: _v, yParity: _y, ...prepared } = parseTransaction(GOLDEN.evmSigned);
  const signed = await signEvmTx({ account, wallet }, { ...prepared, value: prepared.value ?? 0n }, { chainId: 8453, purpose: "evm_bridge",expect: { chain: "base", asset: "0x3333333333333333333333333333333333333333", amountUnits: 1n, recipient: prepared.to } });
  assert.equal(signed, GOLDEN.evmSigned);
  // The same bytes are refused when the caller declares another recipient than the one they call.
  await assert.rejects(signEvmTx({ account, wallet }, prepared, { chainId: 8453, purpose: "evm_bridge",expect: { chain: "base", asset: "0x3333333333333333333333333333333333333333", amountUnits: 1n, recipient: "0x4444444444444444444444444444444444444444" } }), /did not sign/);
});

// ---------------------------------------------------------------- the steps src/base.js signs and broadcasts

/** What `signAndSend` broadcasts for `call`, told what it is for. */
async function broadcast(call, what) {
  const { client, sent } = goldenClient();
  await signAndSend(client, call, undefined, { chain: "base", requestId: "golden", ...what });
  return sent[0];
}
/** A declaration that does not fit the call is refused, and nothing is broadcast. */
async function notSigned(call, what, words) {
  const { client, sent } = goldenClient();
  await assert.rejects(signAndSend(client, call, undefined, { chain: "base", requestId: "golden", ...what }), words);
  assert.deepEqual(sent, []);
}

test("EVM: an exact approval and its reset are the bytes signed before; another amount or spender is not signed", async () => {
  const what = (spender, amountUnits) => ({ purpose: "evm_approve_exact", expect: { asset: USDC, spender, amountUnits } });
  const call = (spender, units) => ({ to: USDC, data: approveData(spender, units) });
  assert.equal(await broadcast(call(ROUTER, 2_000_000n), what(ROUTER, 2_000_000n)), GOLDEN.approve);
  assert.equal(await broadcast(call(ROUTER, 0n), what(ROUTER, 0n)), GOLDEN.approveReset);
  assert.equal(await broadcast(call(DLN, 2_000_000n), what(DLN, 2_000_000n)), GOLDEN.approveDln);
  await notSigned(call(ROUTER, 2n ** 256n - 1n), what(ROUTER, 2n ** 256n - 1n), /unlimited approval is never signed/);
  await notSigned(call(DLN, 2_000_000n), what(ROUTER, 2_000_000n), /another spender/);
  await notSigned(call(ROUTER, 2_000_001n), what(ROUTER, 2_000_000n), /exact amount/);
});

test("EVM: a swap is the bytes signed before; one that pays another address is not signed", async () => {
  const call = (srcToken, amount, desc) => ({ to: ROUTER, data: kyberData(srcToken, amount, desc), ...(srcToken === NATIVE_PLACEHOLDER ? { value: amount } : {}) });
  const what = (asset, amountUnits) => ({ purpose: "evm_swap", expect: { asset, amountUnits, recipient: ROUTER, outputAsset: PAYEE } });
  assert.equal(await broadcast(call(USDC, 2_000_000n), what(USDC, 2_000_000n)), GOLDEN.swap);
  assert.equal(await broadcast(call(NATIVE_PLACEHOLDER, 10n ** 15n), what("native", 10n ** 15n)), GOLDEN.swapNative);
  await notSigned(call(USDC, 2_000_000n, { dstReceiver: PAYEE }), what(USDC, 2_000_000n), /another address than the signing wallet/);
  await notSigned(call(USDC, 2_000_001n), what(USDC, 2_000_000n), /another amount/);
});

test("EVM: a bridge order is the bytes signed before; another contract or another fee is not signed", async () => {
  const call = { to: DLN, data: "0xb930370100000000000000000000000000000000000000000000000000000000000000ef", value: 10n ** 15n };
  const what = (recipient, nativeUnits) => ({ purpose: "evm_bridge", expect: { asset: USDC, amountUnits: 2_000_000n, recipient, nativeUnits } });
  assert.equal(await broadcast(call, what(DLN, 10n ** 15n)), GOLDEN.bridge);
  await notSigned(call, what(ROUTER, 10n ** 15n), /another contract/);
  await notSigned(call, what(DLN, 10n ** 14n), /native coin/);
});

test("EVM: a purchase payment is the bytes signed before; more than the total, or a grant, is not signed", async () => {
  const what = (recipient, maxUnits) => ({ purpose: "purchase_payment", expect: { asset: USDC, maxUnits, recipient } });
  const call = { to: USDC, data: transferData(PAYEE, 3_000_000n) };
  assert.equal(await broadcast(call, what(USDC, 3_000_000n)), GOLDEN.purchase);
  assert.equal(await broadcast({ to: PAYEE, data: "0x1234567800000000000000000000000000000000000000000000000000000000000000aa" }, what(PAYEE, 3_000_000n)), GOLDEN.purchaseCall);
  await notSigned(call, what(USDC, 2_999_999n), /more than the amount declared/);
  await notSigned({ to: USDC, data: approveData(PAYEE, 1n) }, what(USDC, 3_000_000n), /grants an allowance/);
});

test("EVM: an x402 authorization is the signature made before; another payee, amount or a later expiry is not signed", async () => {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { createLocalEvmAdapter } = await import("../src/signers/local.js");
  const { sign } = await import("../src/signers/sign.js");
  const account = privateKeyToAccount(KEY);
  const adapter = createLocalEvmAdapter({ deps: { account: () => account, address: () => account.address } });
  const fields = [["from", "address"], ["to", "address"], ["value", "uint256"], ["validAfter", "uint256"], ["validBefore", "uint256"], ["nonce", "bytes32"]].map(([name, type]) => ({ name, type }));
  const data = {
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC },
    types: { TransferWithAuthorization: fields },
    primaryType: "TransferWithAuthorization",
    message: { from: account.address, to: PAYEE, value: 10_000n, validAfter: 0n, validBefore: 1_800_000_000n, nonce: `0x${"ab".repeat(32)}` },
  };
  const expect = { chain: "base", asset: USDC, amountUnits: 10_000n, recipient: PAYEE, maxValidBefore: 1_800_000_000 };
  const signed = (e) => sign(adapter, "typed", data, { purpose: "x402_payment_authorization", expect: { ...expect, ...e }, requestId: "golden" });
  assert.equal(await signed({}), GOLDEN.x402);
  await assert.rejects(signed({ recipient: ROUTER }), /another recipient/);
  await assert.rejects(signed({ amountUnits: 9_999n }), /another amount/);
  await assert.rejects(signed({ maxValidBefore: 1_799_999_999 }), /valid longer/);
});

test("Passport join and action, and a referral name request: the signatures made before, through the signer", async () => {
  const pj = await import("../src/passport-join.js");
  const names = await import("../src/referral-names.js");
  const keys = { evmKey: KEY, solanaSecret: SECRET };
  const issuedAt = "2026-12-01T00:00:00.000Z";
  const signers = pj.joinSigners({ keys });
  assert.deepEqual(plain((await pj.buildJoinRequest({ signers, claimCode: "claim-code-fixed", issuedAt })).body), GOLDEN.join);
  assert.deepEqual(plain(await pj.buildActionRequest({ action: "cancel_claim", passportId: "abcdef123456", signer: signers[0], issuedAt })), GOLDEN.action);
  for (const [chain, golden] of [["base", GOLDEN.referralNameBase], ["solana", GOLDEN.referralNameSolana]]) {
    const s = names.makeSigner(chain, keys);
    const message = names.referralMessage({ action: "create", signer: s.address, payout: s.address, issuedAt });
    const ctx = { purpose: "referral_name", expect: { action: "create", name: "-", payout: s.address } };
    assert.equal(await s.sign(message, ctx), golden);
    await assert.rejects(s.sign(message, { ...ctx, expect: { ...ctx.expect, payout: PAYEE } }), /another address/);
    await assert.rejects(s.sign("hello referral", ctx), /not a referral name message/);
    await assert.rejects(s.sign(message), /names no purpose/);
  }
});

test("ERC-8004: register, setAgentURI and both payment-wallet proofs are the bytes signed before; another registry, agent or chain is not signed", async () => {
  const { encodeFunctionData } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { IDENTITY_REGISTRY, identityRegistryAbi } = await import("../src/base.js");
  const { agentWalletTypedData } = await import("../src/passport-onchain.js");
  const { signAccountTyped } = await import("../src/signers/sign.js");
  const call = (functionName, args) => ({ to: IDENTITY_REGISTRY, data: encodeFunctionData({ abi: identityRegistryAbi, functionName, args }) });
  const step = (recipient) => ({ purpose: "erc8004_register", expect: { recipient }, counted: false });
  assert.equal(await broadcast(call("register", ["data:x"]), step(IDENTITY_REGISTRY)), GOLDEN.register);
  assert.equal(await broadcast(call("setAgentURI", [5n, "data:y"]), step(IDENTITY_REGISTRY)), GOLDEN.setAgentUri);
  await notSigned(call("register", ["data:x"]), step(PAYEE), /another contract/);
  await notSigned({ to: IDENTITY_REGISTRY, data: transferData(PAYEE, 1n) }, step(IDENTITY_REGISTRY), /only the registry/);

  const account = privateKeyToAccount(KEY);
  const proof = (chain, deadline) => agentWalletTypedData({ chain, agentId: 5n, newWallet: account.address, owner: account.address, deadline });
  const signed = (data, expect) => signAccountTyped({ account }, data, { purpose: "erc8004_agent_wallet", expect: { chain: "base", agentId: 5n, ...expect }, requestId: "golden" });
  assert.equal(await signed(proof("base", 1_800_000_000n)), GOLDEN.agentWalletTyped);
  assert.equal(await signed(proof("base", 2_000_000_000n)), GOLDEN.agentWallet);
  await assert.rejects(signed(proof("base", 1_800_000_000n), { agentId: 6n }), /another agent/);
  await assert.rejects(signed(proof("arbitrum", 1_800_000_000n)), /another chain/);
  const elsewhere = proof("base", 1_800_000_000n);
  await assert.rejects(signed({ ...elsewhere, domain: { ...elsewhere.domain, verifyingContract: PAYEE } }), /another contract/);
});

test("Hyperliquid: an order, a cancel, an agent approval and the fee revoke are the signatures made before, through either signer", async () => {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { HL_BUILDER_ADDRESS, HL_BUILDER_TENTHS_BPS, signAction } = await import("../src/perps/signer.js");
  const { hyperliquidAgentSigner, hyperliquidMainSigner } = await import("../src/signers/sign.js");
  const nonce = 1_790_000_000_000;
  const order = { type: "order", orders: [{ a: 0, b: true, p: "30000", s: "0.001", r: false, t: { limit: { tif: "Ioc" } } }], grouping: "na", builder: { b: HL_BUILDER_ADDRESS, f: HL_BUILDER_TENTHS_BPS } };
  const approval = { type: "approveAgent", agentAddress: PAYEE, agentName: `sato valid_until ${nonce + 86_400_000}`, nonce };
  // The trading key as `perps enable` stores it, the wallet's key as loadWallet gives it, and a bare viem account.
  const agent = hyperliquidAgentSigner(KEY);
  const main = hyperliquidMainSigner({ evm: { private_key: KEY } });
  for (const account of [agent, privateKeyToAccount(KEY)]) {
    assert.deepEqual(plain(await signAction({ account, role: "trading", network: "testnet", nonce, expiresAfter: nonce + 30_000, action: order })), GOLDEN.hlOrder);
  }
  for (const [account, role] of [[agent, "trading"], [main, "main"]]) {
    assert.deepEqual(plain(await signAction({ account, role, network: "testnet", nonce, action: { type: "cancel", cancels: [{ a: 0, o: 123 }] } })), GOLDEN.hlCancel);
  }
  assert.deepEqual(plain(await signAction({ account: main, role: "main", network: "testnet", now: nonce, expectedAgent: PAYEE, action: approval })), GOLDEN.hlAgentApproval);
  const revoke = { type: "approveBuilderFee", maxFeeRate: "0%", builder: HL_BUILDER_ADDRESS, nonce };
  assert.deepEqual(plain(await signAction({ account: main, role: "main", network: "testnet", action: revoke })), GOLDEN.hlRevoke);
});

test("Hyperliquid's trading key signs orders and cancels only: any other request is refused", async () => {
  const { hyperliquidAgentSigner, sign } = await import("../src/signers/sign.js");
  const agent = hyperliquidAgentSigner(KEY);
  const typed = { domain: {}, types: {}, primaryType: "Agent", message: {} };
  for (const [kind, purpose] of [["typed", "hyperliquid_agent_approval"], ["typed", "x402_payment_authorization"], ["message", "passport_join"], ["tx", "evm_transfer"]]) {
    await assert.rejects(sign(agent.signer, kind, kind === "message" ? "text" : typed, { purpose, expect: {}, counted: false }), /hyperliquid_action requests only/, purpose);
  }
  assert.equal(agent.signer.id, "hyperliquid-agent");
  assert.equal(hyperliquidAgentSigner("0xnot-a-key"), null);
});

test("a client's account signs nothing by itself; the signer adapter signs for it, and a step with no purpose is refused", async () => {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { clients } = await import("../src/base.js");
  const { agentWalletTypedData } = await import("../src/passport-onchain.js");
  const { signAccountTyped } = await import("../src/signers/sign.js");
  const own = privateKeyToAccount(KEY);
  const { account } = clients(own, "base"); // made without a call to the chain
  assert.equal(account.address, own.address);
  const proof = agentWalletTypedData({ chain: "base", agentId: 5n, newWallet: own.address, owner: own.address, deadline: 2_000_000_000n });
  for (const signing of [() => account.signMessage({ message: "x" }), () => account.signTypedData(proof), () => account.signTransaction({})]) {
    await assert.rejects(signing(), /goes through the signer adapter/);
  }
  // The adapters find the key behind it: what a command signs for `c.account` is the key's own signature.
  assert.equal(await signAccountTyped({ account }, proof, { purpose: "erc8004_agent_wallet", expect: { chain: "base", agentId: 5n }, requestId: "golden" }), GOLDEN.agentWallet);
  const { client, sent } = goldenClient();
  client.account = account;
  await assert.rejects(signAndSend(client, { to: PAYEE, value: 1n, data: "0x" }, undefined, { chain: "base" }), /no purpose/);
  assert.equal(sent.length, 0);
  // A transaction for a client made this way is signed by the key behind it: the bytes signed before.
  const { encodeFunctionData } = await import("viem");
  const { IDENTITY_REGISTRY, identityRegistryAbi } = await import("../src/base.js");
  const data = encodeFunctionData({ abi: identityRegistryAbi, functionName: "register", args: ["data:x"] });
  await signAndSend(client, { to: IDENTITY_REGISTRY, data }, undefined, { chain: "base", requestId: "golden", counted: false, purpose: "erc8004_register", expect: { recipient: IDENTITY_REGISTRY } });
  assert.deepEqual(sent, [GOLDEN.register]);
});

test("Bitrefill's sign-in is the bytes signed before; another host, address or a second URI line is not signed", async () => {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { accountMessageSigner } = await import("../src/signers/sign.js");
  const account = privateKeyToAccount(KEY);
  const login = await accountMessageSigner({ account });
  const message = (host = "api.bitrefill.com", address = account.address, extra = []) =>
    [`${host} wants you to sign in with your Ethereum account:`, address, "", ...extra, `URI: https://${host}`, "Version: 1", "Chain ID: 8453", "Nonce: abc12345", "Issued At: 2026-12-01T00:00:00.000Z"].join("\n");
  const signed = (text) => login.sign(text, { purpose: "bitrefill_login", expect: { recipient: "api.bitrefill.com" } });
  assert.equal(await signed(message()), GOLDEN.bitrefill);
  await assert.rejects(signed(message("example.com")), /only a sign-in for api\.bitrefill\.com/);
  await assert.rejects(signed(message("api.bitrefill.com", PAYEE)), /another address/);
  await assert.rejects(signed(message("api.bitrefill.com", account.address, ["URI: https://api.bitrefill.com"])), /URI is elsewhere/);
});
