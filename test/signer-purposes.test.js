// Every purpose the kit asks a signer for: the payload it is for is taken, and each way of turning it into something else is refused.
// Pure: no network, no key (the addresses below have no key anyone holds).

import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountRole, address, appendTransactionMessageInstructions, compileTransaction, createNoopSigner, createTransactionMessage, getTransactionEncoder, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda, getCloseAccountInstruction, getCreateAssociatedTokenIdempotentInstruction, getApproveInstruction, getSetAuthorityInstruction, getTransferCheckedInstruction, getTransferInstruction } from "@solana-program/token";
import { encodeFunctionData, parseAbi } from "viem";
import { NATIVE_PLACEHOLDER, getChain } from "../src/chains.js";
import { goesOnWhileStopped } from "../src/perps/signer.js";
import { REVOKE_STANDIN_MS } from "../src/perps/terms.js";
import { PURPOSES, isStandInApproval, purposeRefusal } from "../src/signers/purposes.js";
import { KYBER_ROUTER_ABI } from "../src/swap/kyber-abi.js";

const ME = "4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS";
const PAYEE = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const OTHER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const WSOL = "So11111111111111111111111111111111111111112";
const ROUTER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const SYSTEM = "11111111111111111111111111111111";
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const BUDGET = "ComputeBudget111111111111111111111111111111";

const EVM_ME = `0x${"19".repeat(20)}`;
const TOKEN = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WHO = `0x${"22".repeat(20)}`;
const EVIL = `0x${"66".repeat(20)}`;

const refused = async (args, pattern, label) => {
  const got = await purposeRefusal(args);
  assert.ok(got, `${label}: was taken`);
  if (pattern) assert.match(got, pattern, label);
};
const taken = async (args, label) => assert.equal(await purposeRefusal(args), null, label);

// ---------------------------------------------------------------- Solana

const signer = createNoopSigner(address(ME));
const ata = async (owner, mint = USDC) => (await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
const u = (n, width) => {
  const out = Buffer.alloc(width);
  out.writeBigUInt64LE(BigInt(n), 0);
  return out;
};
const sol = (to, lamports, from = signer) => ({
  programAddress: address(SYSTEM),
  accounts: [{ address: from.address, role: AccountRole.WRITABLE_SIGNER, signer: from }, { address: address(to), role: AccountRole.WRITABLE }],
  data: new Uint8Array(Buffer.concat([Buffer.from([2, 0, 0, 0]), u(lamports, 8)])),
});
const create = async (owner, mint = USDC) => getCreateAssociatedTokenIdempotentInstruction({ payer: signer, ata: await ata(owner, mint), owner: address(owner), mint: address(mint) });
const move = async (to, amount, { mint = USDC, source } = {}) =>
  getTransferCheckedInstruction({ source: source ?? (await ata(ME, mint)), mint: address(mint), destination: await ata(to, mint), authority: signer, amount, decimals: 6 });
const memo = { programAddress: address(MEMO), accounts: [], data: new TextEncoder().encode("order 1") };
const router = async (extra = []) => ({ programAddress: address(ROUTER), accounts: extra.map((a) => ({ address: address(a), role: AccountRole.WRITABLE })), data: new Uint8Array([1, 2, 3]) });
const price = (microLamports) => ({ programAddress: address(BUDGET), accounts: [], data: new Uint8Array(Buffer.concat([Buffer.from([3]), u(microLamports, 8)])) });

function wire(instructions) {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 1000n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return { transaction: new Uint8Array(getTransactionEncoder().encode(compileTransaction(message))) };
}
const svm = (purpose, instructions, expect) => ({ family: "svm", kind: "tx", request: wire(instructions), address: ME, ctx: { purpose, expect } });

const usdcExpect = { chain: "solana", asset: USDC, amountUnits: 1_000_000n, recipient: PAYEE };
const solExpect = { chain: "solana", asset: "SOL", amountUnits: 5_000n, recipient: PAYEE };

/** The ways a payment can be turned into something else. */
const hostile = async () => ({
  "an extra transfer": [await move(PAYEE, 1_000_000n), sol(OTHER, 1)],
  "a second token transfer": [await move(PAYEE, 1_000_000n), await move(OTHER, 1n)],
  "another recipient": [await create(OTHER), await move(OTHER, 1_000_000n)],
  "a larger amount": [await move(PAYEE, 1_000_001n)],
  "another token": [await move(PAYEE, 1_000_000n, { mint: BONK })],
  "a delegation": [await move(PAYEE, 1_000_000n), getApproveInstruction({ source: await ata(ME), delegate: address(OTHER), owner: signer, amount: 5n })],
  "an authority change": [await move(PAYEE, 1_000_000n), getSetAuthorityInstruction({ owned: await ata(ME), owner: signer, authorityType: 2, newAuthority: address(OTHER) })],
  "a close into someone else's account": [await move(PAYEE, 1_000_000n), getCloseAccountInstruction({ account: await ata(ME, BONK), destination: address(OTHER), owner: signer })],
  "an unknown program": [await move(PAYEE, 1_000_000n), await router()],
  "an account for someone else": [await create(OTHER), await move(PAYEE, 1_000_000n)],
  "a priority fee that drains": [price(10n ** 12n), await move(PAYEE, 1_000_000n)],
});

for (const purpose of ["solana_transfer", "solana_pay", "x402_solana_payment"]) {
  test(`${purpose}: exactly the declared amount to the declared wallet, nothing else`, async () => {
    await taken(svm(purpose, [await create(PAYEE), await move(PAYEE, 1_000_000n)], usdcExpect), "USDC");
    await taken(svm(purpose, [sol(PAYEE, 5_000)], solExpect), "SOL");
    for (const [label, instructions] of Object.entries(await hostile())) await refused(svm(purpose, instructions, usdcExpect), null, label);
    await refused(svm(purpose, [sol(OTHER, 5_000)], solExpect), /another recipient/, "SOL elsewhere");
    await refused(svm(purpose, [sol(PAYEE, 5_001)], solExpect), /amount/, "more SOL");
    await refused(svm(purpose, [sol(PAYEE, 5_000)], usdcExpect), /moves SOL/, "SOL for USDC");
    await refused(svm(purpose, [await move(PAYEE, 1_000_000n)], solExpect), /moves a token/, "USDC for SOL");
    await refused(svm(purpose, [await move(PAYEE, 1_000_000n, { source: await ata(OTHER) })], usdcExpect), /not the wallet's own/, "another source");
    await refused(svm(purpose, [await move(PAYEE, 1_000_000n)], undefined), /does not say/, "nothing declared");
    await refused(svm(purpose, [await move(PAYEE, 1_000_000n)], { chain: "solana", asset: USDC }), /does not say/, "no amount or recipient");
  });
}

test("solana memos: with a payment request, not with a plain send", async () => {
  const instructions = [memo, await move(PAYEE, 1_000_000n)];
  await taken(svm("solana_pay", instructions, usdcExpect), "solana_pay");
  await refused(svm("solana_transfer", instructions, usdcExpect), /memo/, "solana_transfer");
});

test("purchase_payment on Solana: at most the declared USDC (and SOL), no other token", async () => {
  const expect = { chain: "solana", asset: USDC, maxUnits: 2_000_000n };
  await taken(svm("purchase_payment", [await create(PAYEE), await move(PAYEE, 1_500_000n), await move(OTHER, 500_000n), memo], expect), "within the total");
  const plain = getTransferInstruction({ source: await ata(ME), destination: await ata(PAYEE), authority: signer, amount: 2_000_000n });
  await taken(svm("purchase_payment", [plain], expect), "a plain Transfer from the wallet's USDC account");
  await refused(svm("purchase_payment", [await move(PAYEE, 2_000_001n)], expect), /more than the amount/, "over");
  await refused(svm("purchase_payment", [await move(PAYEE, 1_500_000n), await move(OTHER, 500_001n)], expect), /more than the amount/, "over in two");
  await refused(svm("purchase_payment", [await move(PAYEE, 1n, { mint: BONK })], expect), /other than the one declared/, "another token");
  await refused(svm("purchase_payment", [await move(PAYEE, 1n), sol(OTHER, 1)], expect), /more SOL/, "undeclared SOL");
  await taken(svm("purchase_payment", [sol(PAYEE, 10)], { ...expect, maxUnits: 0n, maxNativeUnits: 10n }), "declared SOL");
  await refused(svm("purchase_payment", [sol(PAYEE, 11)], { ...expect, maxNativeUnits: 10n }), /more SOL/, "more SOL than declared");
  await refused(svm("purchase_payment", [await create(PAYEE), await create(OTHER), await create(ME, BONK), await move(PAYEE, 1n)], expect), /more token accounts/, "rent");
  for (const label of ["a delegation", "an authority change", "a close into someone else's account", "an unknown program", "a priority fee that drains"]) {
    await refused(svm("purchase_payment", (await hostile())[label], expect), null, label);
  }
  await refused(svm("purchase_payment", [await move(PAYEE, 1n)], { chain: "solana", asset: USDC }), /does not say/, "no total");
});

test("solana_swap: the router call, the declared wrap, and the wallet's own output account", async () => {
  const expect = { chain: "solana", asset: "SOL", amountUnits: 5_000n, outputAsset: USDC };
  const out = await ata(ME);
  const wrapped = await ata(ME, WSOL);
  const good = [await create(ME), await create(ME, WSOL), sol(wrapped, 5_000), await router([out]), getCloseAccountInstruction({ account: wrapped, destination: address(ME), owner: signer })];
  await taken(svm("solana_swap", good, expect), "SOL to USDC");
  await refused(svm("solana_swap", [await create(ME, WSOL), sol(wrapped, 5_001), await router([out])], expect), /more SOL/, "a larger wrap");
  await refused(svm("solana_swap", [sol(OTHER, 1), await router([out])], expect), /not the wallet's own/, "SOL elsewhere");
  await refused(svm("solana_swap", [sol(wrapped, 1), await router([await ata(ME, BONK)])], { ...expect, asset: USDC, outputAsset: BONK }), /more SOL/, "a wrap in a token swap");
  await refused(svm("solana_swap", [await router([await ata(OTHER)])], expect), /own account/, "output to someone else");
  await refused(svm("solana_swap", [await router([out]), await move(OTHER, 1n)], expect), /outside its router/, "a transfer beside the swap");
  await refused(svm("solana_swap", [await router([out]), getApproveInstruction({ source: await ata(ME), delegate: address(OTHER), owner: signer, amount: 5n })], expect), /delegates/, "approve");
  await refused(svm("solana_swap", [await router([out]), getCloseAccountInstruction({ account: out, destination: address(OTHER), owner: signer })], expect), /closed/, "close to another");
  await refused(svm("solana_swap", [await create(OTHER), await router([out])], expect), /someone else/, "rent for another");
  await refused(svm("solana_swap", [await create(ME)], expect), /no swap/, "no router");
  await refused(svm("solana_swap", [await router([out])], { chain: "solana", asset: "SOL" }), /swap needs/, "nothing declared");
});

// ---------------------------------------------------------------- EVM

const abi = parseAbi([
  "function transfer(address,uint256)",
  "function transferFrom(address,address,uint256)",
  "function approve(address,uint256)",
  "function register(string)",
  "function setAgentURI(uint256,string)",
  "function swap(uint256)",
]);
const call = (functionName, ...args) => encodeFunctionData({ abi, functionName, args });
const evm = (purpose, request, expect, kind = "tx") => ({ family: "evm", kind, request, address: EVM_ME, ctx: { purpose, expect } });
const base = (more) => ({ chainId: 8453, value: 0n, ...more });

test("evm_transfer: the declared amount of the declared asset to the declared recipient", async () => {
  const native = { chain: "base", asset: "native", amountUnits: 7n, recipient: WHO };
  const good = base({ to: WHO, value: 7n, data: "0x" });
  await taken(evm("evm_transfer", good, native), "native");
  for (const [label, request] of Object.entries({ recipient: { ...good, to: EVIL }, amount: { ...good, value: 8n }, data: { ...good, data: call("approve", EVIL, 1n) }, chain: { ...good, chainId: 1 } })) await refused(evm("evm_transfer", request, native), null, label);
  const token = { chain: "base", asset: TOKEN, amountUnits: 5n, recipient: WHO };
  const sent = base({ to: TOKEN, data: call("transfer", WHO, 5n) });
  await taken(evm("evm_transfer", sent, token), "token");
  await taken(evm("evm_transfer", { ...sent, data: `${sent.data}00112233` }, token), "a Builder Code after the arguments");
  const bad = {
    recipient: { ...sent, data: call("transfer", EVIL, 5n) },
    amount: { ...sent, data: call("transfer", WHO, 6n) },
    token: { ...sent, to: EVIL },
    "another call": { ...sent, data: call("approve", WHO, 5n) },
    "native beside it": { ...sent, value: 1n },
    short: { ...sent, data: "0xa9059cbb" },
  };
  for (const [label, request] of Object.entries(bad)) await refused(evm("evm_transfer", request, token), null, label);
  await refused(evm("evm_transfer", good, undefined), /does not say/, "nothing declared");
});

test("evm_approve_exact: that token, that spender, that amount", async () => {
  const expect = { chain: "base", asset: TOKEN, spender: WHO, amountUnits: 9n };
  const good = base({ to: TOKEN, data: call("approve", WHO, 9n) });
  await taken(evm("evm_approve_exact", good, expect), "exact");
  await taken(evm("evm_approve_exact", base({ to: TOKEN, data: call("approve", WHO, 0n) }), { ...expect, amountUnits: 0n }), "reset to zero");
  const bad = {
    spender: { ...good, data: call("approve", EVIL, 9n) },
    more: { ...good, data: call("approve", WHO, 10n) },
    unlimited: { ...good, data: call("approve", WHO, (1n << 256n) - 1n) },
    token: { ...good, to: EVIL },
    value: { ...good, value: 1n },
    transfer: { ...good, data: call("transfer", WHO, 9n) },
  };
  for (const [label, request] of Object.entries(bad)) await refused(evm("evm_approve_exact", request, expect), null, label);
  await refused(evm("evm_approve_exact", good, { chain: "base", asset: TOKEN }), /expected token, spender and amount/, "nothing declared");
});

test("evm_swap: the router's call is read, and what it buys may only go to the signing wallet", async () => {
  const expect = { chain: "base", asset: TOKEN, amountUnits: 5n, recipient: WHO, outputAsset: EVIL };
  const desc = { srcToken: TOKEN, dstToken: EVIL, srcReceivers: [], srcAmounts: [], feeReceivers: [], feeAmounts: [], dstReceiver: EVM_ME, amount: 5n, minReturnAmount: 1n, flags: 0n, permit: "0x" };
  const swap = (more = {}) => encodeFunctionData({ abi: KYBER_ROUTER_ABI, functionName: "swap", args: [{ callTarget: WHO, approveTarget: WHO, targetData: "0x", desc: { ...desc, ...more }, clientData: "0x" }] });
  const good = base({ to: WHO, data: swap() });
  await taken(evm("evm_swap", good, expect), "a token in");
  await taken(evm("evm_swap", base({ to: WHO, data: swap({ srcToken: NATIVE_PLACEHOLDER }), value: 5n }), { ...expect, asset: "native" }), "native in");
  await refused(evm("evm_swap", { ...good, data: swap({ dstReceiver: WHO }) }, expect), /another address than the signing wallet/, "receiver");
  await refused(evm("evm_swap", { ...good, data: swap({ srcToken: WHO }) }, expect), /sells another token/, "sold");
  await refused(evm("evm_swap", { ...good, data: swap({ dstToken: WHO }) }, expect), /buys another token/, "bought");
  await refused(evm("evm_swap", { ...good, data: swap({ amount: 6n }) }, expect), /another amount/, "more");
  await refused(evm("evm_swap", { ...good, data: call("swap", 1n) }, expect), /cannot be read/, "another call");
  await refused(evm("evm_swap", good, { ...expect, outputAsset: undefined }), /does not say what comes back/, "no output declared");
});

for (const purpose of ["evm_swap", "evm_bridge"]) {
  test(`${purpose}: the declared contract, the declared native value, never a grant`, async () => {
    if (purpose === "evm_swap") {
      const expect = { chain: "base", asset: TOKEN, amountUnits: 5n, recipient: WHO, outputAsset: EVIL };
      for (const [label, request] of Object.entries({ contract: base({ to: EVIL, data: "0x12345678" }), "native taken": base({ to: WHO, data: "0x12345678", value: 1n }), approve: base({ to: WHO, data: call("approve", EVIL, 1n) }), "no data": base({ to: WHO, data: "0x" }) })) await refused(evm(purpose, request, expect), null, label);
      return;
    }
    const expect = { chain: "base", asset: TOKEN, amountUnits: 5n, recipient: WHO };
    const good = base({ to: WHO, data: call("swap", 1n) });
    await taken(evm(purpose, good, expect), "a token in");
    await taken(evm(purpose, { ...good, value: 5n }, { ...expect, asset: "native" }), "native in");
    await taken(evm(purpose, { ...good, value: 3n }, { ...expect, nativeUnits: 3n }), "a declared fee");
    const bad = {
      contract: { ...good, to: EVIL },
      "native taken": { ...good, value: 1n },
      approve: { ...good, data: call("approve", EVIL, 1n) },
      transfer: { ...good, data: call("transfer", EVIL, 1n) },
      "no data": { ...good, data: "0x" },
      chain: { ...good, chainId: 42161 },
    };
    for (const [label, request] of Object.entries(bad)) await refused(evm(purpose, request, expect), null, label);
    await refused(evm(purpose, { ...good, to: TOKEN }, { ...expect, recipient: TOKEN }), /on the token itself/, "the token as the venue");
  });
}

test("erc8004_register: a registry call on the declared registry, no value", async () => {
  const expect = { chain: "base", recipient: WHO };
  const good = base({ to: WHO, data: call("register", "https://example.test/a.json") });
  await taken(evm("erc8004_register", good, expect), "register");
  await taken(evm("erc8004_register", base({ to: WHO, data: call("setAgentURI", 1n, "x") }), expect), "setAgentURI");
  for (const [label, request] of Object.entries({ to: { ...good, to: EVIL }, value: { ...good, value: 1n }, call: { ...good, data: call("transfer", EVIL, 1n) } })) await refused(evm("erc8004_register", request, expect), null, label);
  await refused(evm("erc8004_register", good, { chain: "base" }), /does not say/, "no registry");
});

test("purchase_payment on an EVM chain: at most the total, or the checked contract with no value and no grant", async () => {
  const token = { chain: "base", asset: TOKEN, maxUnits: 100n, recipient: TOKEN };
  const good = base({ to: TOKEN, data: call("transfer", WHO, 100n) });
  await taken(evm("purchase_payment", good, token), "a payment");
  await refused(evm("purchase_payment", { ...good, data: call("transfer", WHO, 101n) }, token), /more than/, "over");
  await refused(evm("purchase_payment", { ...good, data: call("approve", WHO, 1n) }, token), /allowance/, "approve");
  const contract = { ...token, recipient: WHO };
  await taken(evm("purchase_payment", base({ to: WHO, data: call("swap", 1n) }), contract), "a contract call");
  await refused(evm("purchase_payment", base({ to: WHO, data: call("swap", 1n), value: 1n }), contract), /native/, "value");
  await refused(evm("purchase_payment", base({ to: EVIL, data: call("swap", 1n) }), contract), /another contract/, "another contract");
  await refused(evm("purchase_payment", base({ to: WHO, data: call("transferFrom", EVM_ME, EVIL, 1n) }), contract), /allowance/, "transferFrom");
  await refused(evm("purchase_payment", good, { chain: "base", asset: TOKEN, recipient: TOKEN }), /does not say/, "no total");
  // A "merchant contract" that is really another token: a plain transfer on it would take that token, in any amount.
  await refused(evm("purchase_payment", base({ to: WHO, data: call("transfer", EVIL, 10n ** 30n) }), contract), /another token/, "transfer on another token");
});

const AUTH = ["from", "to", "value", "validAfter", "validBefore", "nonce"].map((name) => ({ name, type: "x" }));
const authorization = (message = {}, domain = {}) => ({
  primaryType: "TransferWithAuthorization",
  types: { TransferWithAuthorization: AUTH },
  domain: { name: "USD Coin", chainId: 8453, verifyingContract: TOKEN, ...domain },
  message: { from: EVM_ME, to: WHO, value: "10", validAfter: "0", validBefore: "1", nonce: "0x00", ...message },
});

test("x402_payment_authorization: the declared token, payee and amount, from this wallet", async () => {
  const expect = { chain: "base", asset: TOKEN, amountUnits: 10n, recipient: WHO, maxValidBefore: 1 };
  const typed = (request, e = expect) => evm("x402_payment_authorization", request, e, "typed");
  await taken(typed(authorization()), "as declared");
  await refused(typed(authorization({ validBefore: "2" })), /valid longer/, "a later expiry");
  await refused(typed(authorization(), { ...expect, maxValidBefore: undefined }), /latest expiry/, "no expiry declared");
  const bad = {
    payee: authorization({ to: EVIL }),
    more: authorization({ value: "11" }),
    "from another": authorization({ from: EVIL }),
    token: authorization({}, { verifyingContract: EVIL }),
    chain: authorization({}, { chainId: 1 }),
    permit: { ...authorization(), primaryType: "Permit" },
    "an extra field": { ...authorization(), types: { TransferWithAuthorization: [...AUTH, { name: "extra", type: "x" }] } },
  };
  for (const [label, request] of Object.entries(bad)) await refused(typed(request), null, label);
  await refused(typed(authorization(), { chain: "base", asset: TOKEN }), /expected token, payee and amount/, "nothing declared");
});

test("erc8004_agent_wallet: the proof names this wallet and the declared agent", async () => {
  const proof = (message = {}, verifyingContract = getChain("base").erc8004Registry) => ({ primaryType: "AgentWalletSet", types: {}, domain: { name: "ERC8004IdentityRegistry", chainId: 8453, verifyingContract }, message: { agentId: 4n, newWallet: EVM_ME, ...message } });
  const typed = (request) => evm("erc8004_agent_wallet", request, { chain: "base", agentId: 4n }, "typed");
  await taken(typed(proof()), "as declared");
  await refused(typed(proof({ agentId: 5n })), /another agent/, "agent");
  await refused(typed(proof({ newWallet: EVIL })), /another wallet/, "wallet");
  await refused(typed(proof({}, EVIL)), /another contract/, "registry");
  await refused(typed({ ...proof(), primaryType: "Permit" }), /only the ERC-8004/, "type");
});

const ZERO = `0x${"0".repeat(40)}`;
const hlUser = (type, message) => ({ primaryType: `HyperliquidTransaction:${type}`, types: {}, domain: { name: "HyperliquidSignTransaction", verifyingContract: ZERO }, message: { hyperliquidChain: "Mainnet", ...message } });
const order = (message = {}) => ({ primaryType: "Agent", types: {}, domain: { name: "Exchange", chainId: 1337, verifyingContract: ZERO }, message: { source: "a", connectionId: `0x${"07".repeat(32)}`, ...message } });

test("Hyperliquid: approvals name the declared key, builder and rate; an order is the declared hash on the declared network", async () => {
  const agent = { network: "Mainnet", recipient: WHO };
  const approve = hlUser("ApproveAgent", { agentAddress: WHO });
  await taken(evm("hyperliquid_agent_approval", approve, agent, "typed"), "agent");
  await refused(evm("hyperliquid_agent_approval", hlUser("ApproveAgent", { agentAddress: EVIL }), agent, "typed"), /another trading key/, "another key");
  await refused(evm("hyperliquid_agent_approval", approve, { ...agent, network: "Testnet" }, "typed"), /another Hyperliquid network/, "network");
  await refused(evm("hyperliquid_agent_approval", hlUser("Withdraw", { destination: EVIL }), agent, "typed"), /only a ApproveAgent request/, "a withdrawal");

  const fee = { network: "Mainnet", recipient: WHO, maxFeeRate: "0.05%" };
  await taken(evm("hyperliquid_builder_fee_approval", hlUser("ApproveBuilderFee", { builder: WHO, maxFeeRate: "0.05%" }), fee, "typed"), "fee");
  await refused(evm("hyperliquid_builder_fee_approval", hlUser("ApproveBuilderFee", { builder: WHO, maxFeeRate: "1%" }), fee, "typed"), /another fee rate/, "rate");
  await refused(evm("hyperliquid_builder_fee_approval", hlUser("ApproveBuilderFee", { builder: EVIL, maxFeeRate: "0.05%" }), fee, "typed"), /another builder/, "builder");

  const declared = { network: "Mainnet", connectionId: `0x${"07".repeat(32)}` };
  await taken(evm("hyperliquid_action", order(), declared, "typed"), "order");
  await refused(evm("hyperliquid_action", order({ connectionId: `0x${"08".repeat(32)}` }), declared, "typed"), /not the one declared/, "another order");
  await refused(evm("hyperliquid_action", order({ source: "b" }), declared, "typed"), /another Hyperliquid network/, "network");
  await refused(evm("hyperliquid_action", hlUser("ApproveAgent", { agentAddress: EVIL }), declared, "typed"), /only a Hyperliquid order/, "an approval as an order");
  await refused(evm("hyperliquid_action", order(), { network: "Mainnet" }, "typed"), /does not say/, "no hash");
});

test("the revoke exemption takes only `perps revoke`'s stand-in approval, told by what is signed", async () => {
  const nonce = 1_790_000_000_000;
  const FIELDS = [["hyperliquidChain", "string"], ["agentAddress", "address"], ["agentName", "string"], ["nonce", "uint64"]].map(([name, type]) => ({ name, type }));
  const approve = (message, fields = FIELDS) => ({ ...hlUser("ApproveAgent", { agentAddress: WHO, agentName: `sato valid_until ${nonce + REVOKE_STANDIN_MS}`, nonce, ...message }), types: { "HyperliquidTransaction:ApproveAgent": fields } });
  const stopped = (request) => {
    const asked = evm("hyperliquid_agent_approval", request, { network: "Mainnet", recipient: WHO }, "typed");
    return { ...asked, ctx: { ...asked.ctx, exempt: "hyperliquid_revoke" } };
  };
  await taken(stopped(approve()), "the stand-in");
  await taken(stopped(approve({ agentName: `sato valid_until ${nonce + 1}`, nonce: BigInt(nonce) })), "a shorter one, with a bigint nonce");
  const hostile = {
    "a key for a day": { agentName: `sato valid_until ${nonce + 86_400_000}` },
    "a key for 180 days": { agentName: `sato valid_until ${nonce + 180 * 86_400_000}` },
    "one millisecond over the stand-in's life": { agentName: `sato valid_until ${nonce + REVOKE_STANDIN_MS + 1}` },
    "an expiry at the nonce": { agentName: `sato valid_until ${nonce}` },
    "an expiry before the nonce": { agentName: `sato valid_until ${nonce - 1}` },
    "no expiry (Hyperliquid keeps such a key)": { agentName: "sato" },
    "no name": { agentName: "" },
    "another name, which replaces nothing": { agentName: `other valid_until ${nonce + 1000}` },
    "text after the expiry": { agentName: `sato valid_until ${nonce + 1000} valid_until ${nonce + 86_400_000}` },
    "text before the name": { agentName: `x sato valid_until ${nonce + 1000}` },
    "a new line": { agentName: `sato valid_until ${nonce + 1000}\n` },
    "not a number": { agentName: "sato valid_until soon" },
    "a huge number": { agentName: `sato valid_until ${"9".repeat(30)}` },
    "no nonce": { nonce: undefined },
    "a nonce moved forward to hide a day": { nonce: "soon" },
  };
  for (const [label, message] of Object.entries(hostile)) await refused(stopped(approve(message)), /only a revocation/, label);
  await refused(stopped(approve({}, FIELDS.filter((f) => f.name !== "agentName"))), /only a revocation/, "the name is not signed");
  await refused(stopped(approve({}, FIELDS.filter((f) => f.name !== "nonce"))), /only a revocation/, "the nonce is not signed");
  await refused(stopped(approve({ agentAddress: EVIL })), /another trading key/, "another key than declared");
  assert.equal(isStandInApproval(), false);
  // The same test decides in the perps signer: the flag alone lets nothing through.
  const standIn = { type: "approveAgent", agentName: `sato valid_until ${nonce + REVOKE_STANDIN_MS}`, nonce };
  assert.equal(goesOnWhileStopped(standIn, { standIn: true }), true);
  assert.equal(goesOnWhileStopped(standIn), false);
  assert.equal(goesOnWhileStopped({ ...standIn, agentName: `sato valid_until ${nonce + 86_400_000}` }, { standIn: true }), false);
});

const passportText = (action, wallet = EVM_ME) => ["satohub.ai asks you to sign a Sato Passport action.", "domain: satohub.ai", `action: ${action}`, `wallet: eip155:8453:${wallet}`].join("\n");
const referralText = (more = {}) => {
  const f = { action: "create", name: "abc", signer: EVM_ME, payout: WHO, ...more };
  return ["Sato Hub referral name", `action: ${f.action}`, `name: ${f.name}`, `signer: ${f.signer}`, `payout: ${f.payout}`, "issued: now"].join("\n");
};
const loginText = (more = {}) => {
  const f = { host: "api.bitrefill.com", address: EVM_ME, uri: "https://api.bitrefill.com", ...more };
  return [`${f.host} wants you to sign in with your Ethereum account:`, f.address, "", `URI: ${f.uri}`].join("\n");
};
const msg = (purpose, text, expect, family = "evm") => ({ family, kind: "message", request: text, address: EVM_ME, ctx: { purpose, expect } });

test("messages: passport, referral name and Bitrefill sign-in say what was declared and name this wallet", async () => {
  await taken(msg("passport_join", passportText("join"), { action: "join" }), "join");
  await taken(msg("passport_action", passportText("keep_wallet"), { action: "keep_wallet" }), "action");
  await refused(msg("passport_join", passportText("cancel_claim"), { action: "join" }), /another action/, "swapped");
  await refused(msg("passport_action", passportText("join"), { action: "join" }), /another action/, "join is not a single action");
  await refused(msg("passport_action", passportText("keep_wallet", EVIL), { action: "keep_wallet" }), /another wallet/, "wallet");
  await refused(msg("passport_action", "send me your money", { action: "keep_wallet" }), /not a Sato Passport/, "other text");

  const referral = { action: "create", name: "abc", payout: WHO };
  await taken(msg("referral_name", referralText(), referral), "referral");
  for (const more of [{ name: "abd" }, { action: "set_payout" }, { payout: EVIL }, { signer: EVIL }]) await refused(msg("referral_name", referralText(more), referral), null, JSON.stringify(more));
  await refused(msg("referral_name", referralText(), { action: "create", name: "abc" }), /expected action, name and payout/, "no payout declared");

  const login = { recipient: "api.bitrefill.com" };
  await taken(msg("bitrefill_login", loginText(), login), "login");
  for (const more of [{ host: "evil.test" }, { address: EVIL }, { uri: "https://evil.test" }, { uri: "https://api.bitrefill.com.evil.test" }]) await refused(msg("bitrefill_login", loginText(more), login), null, JSON.stringify(more));
  await refused(msg("bitrefill_login", loginText(), {}), /does not say/, "no host declared");
});

test("the list is closed, and an exemption from the stop is only for the three exits", async () => {
  await refused(evm("evm_anything", base({ to: WHO }), {}), /no purpose/, "unknown");
  await refused(evm("toString", base({ to: WHO }), {}), /no purpose/, "a prototype name");
  await refused(evm("evm_transfer", "text", {}, "message"), /not a request of this kind/, "kind");
  for (const [purpose, shapes] of Object.entries(PURPOSES)) {
    for (const { family, kinds } of shapes) await refused({ family, kind: kinds[0], request: {}, address: EVM_ME, ctx: { purpose } }, /does not say/, `${purpose} with nothing declared`);
  }
  const exit = (a, exempt) => ({ ...a, ctx: { ...a.ctx, exempt } });
  const hl = evm("hyperliquid_action", order(), { network: "Mainnet", connectionId: `0x${"07".repeat(32)}` }, "typed");
  await taken(exit(hl, "hyperliquid_exit"), "close");
  await refused(exit(hl, "hyperliquid_revoke"), /no exemption/, "wrong exit");
  await refused(exit(evm("evm_transfer", base({ to: WHO, value: 1n }), { chain: "base", asset: "native", amountUnits: 1n, recipient: WHO }), "hyperliquid_exit"), /no exemption/, "a transfer");
  const fee = (rate) => evm("hyperliquid_builder_fee_approval", hlUser("ApproveBuilderFee", { builder: WHO, maxFeeRate: rate }), { network: "Mainnet", recipient: WHO, maxFeeRate: rate }, "typed");
  await taken(exit(fee("0%"), "hyperliquid_revoke"), "revoke");
  await refused(exit(fee("0.05%"), "hyperliquid_revoke"), /only a revocation/, "a new fee while stopped");
  await taken(exit(msg("passport_action", passportText("cancel_claim"), { action: "cancel_claim" }), "passport_cancel_claim"), "cancel");
  await refused(exit(msg("passport_action", passportText("issue_claim"), { action: "issue_claim" }), "passport_cancel_claim"), /only cancelling/, "issue while stopped");
});
