// The closed list of what the kit asks a signer for. A request names one `purpose` and declares what it is for in `ctx.expect`, and the
// payload is checked against both before any signer is asked (src/signers/adapter.js). A payload that does not fit, a request that
// declares nothing, or a purpose that is not here, is refused and nothing is signed. These checks are pure: no network, no key, no
// clock. They do not count spending limits (src/ledger.js does).
//
// `request` is the adapter's own copy of the payload (src/signers/verify.js), `address` the account that is to sign. `ctx.expect` is
// what the call site says the payload moves and to whom, read from the plan the owner saw and not from the payload itself:
//
//   chain          a chain key ("base", "solana")
//   asset          "native" (the chain's coin; "SOL" on Solana) or the token's contract address / mint
//   amountUnits    exactly what moves, in the asset's smallest unit
//   maxUnits       or: at most this much (only where a third party builds the transaction)
//   recipient      who is paid, or the contract that is called
//   spender        for an approval: who may pull
//   nativeUnits    the native coin a contract call may carry, when it is not the asset itself
//   maxNativeUnits SOL a merchant's transaction may also move
//   outputAsset    for a swap: what comes back
//   loaded         for a Solana transaction with lookup tables: the addresses the caller read from them
//
// What a check cannot do is look inside a router's or a contract's own logic: for a swap or bridge it holds the call to the contract,
// the native value and (on Solana) every top-level instruction; what the program then does is what the simulation checks (src/swap/).

import { address as svmAddress, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token";
import { decodeFunctionData } from "viem";
import { NATIVE_PLACEHOLDER, getChain } from "../chains.js";
import { HL_AGENT_NAME, REVOKE_STANDIN_MS } from "../perps/terms.js";
import { KYBER_ROUTER_ABI, KYBER_SWAP_SELECTOR } from "../swap/kyber-abi.js";

const APPROVE = "0x095ea7b3";
const TRANSFER = "0xa9059cbb";
const TRANSFER_FROM = "0x23b872dd";
// Calls that hand someone else the right to move funds. Only `evm_approve_exact` may carry one, and only `approve`.
const GRANTS = [APPROVE, "0x39509351" /* increaseAllowance */, "0xd505accf" /* permit */, "0x8fcbaf0c" /* permit (DAI) */, "0xa22cb465" /* setApprovalForAll */, "0x87517c45" /* Permit2 approve */, "0x2b67b570" /* Permit2 permit */];
// register(string), register(string,(string,bytes)[]), setAgentURI(uint256,string), setAgentWallet(uint256,address,uint256,bytes)
const REGISTRY_CALLS = ["0xf2c298be", "0x8ea42286", "0x0af28bd3", "0x2d1ef5ae"];
const MAX_UINT256 = (1n << 256n) - 1n;
const ZERO = `0x${"0".repeat(40)}`;

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const MEMO_PROGRAMS = ["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo"];
const WSOL_MINT = "So11111111111111111111111111111111111111112";
/** Above this, a priority fee is value leaving the wallet that nothing declared. */
const MAX_PRIORITY_LAMPORTS = 5_000_000n;
/** A merchant's transaction opens at most this many token accounts at the wallet's cost. */
const MAX_PAID_ACCOUNTS = 2;

export const PASSPORT_TITLE = "satohub.ai asks you to sign a Sato Passport action.";
export const REFERRAL_TITLE = "Sato Hub referral name";
export const BITREFILL_HOST = "api.bitrefill.com";
const PASSPORT_SINGLE = ["issue_claim", "prove_wallet", "keep_wallet", "cancel_claim", "read_pending"];

const lower = (v) => String(v).toLowerCase();
const selector = (data) => (typeof data === "string" ? data.slice(0, 10).toLowerCase() : "");
const DECLARE = "the request does not say what it is for (amount and recipient)";

/** A declared amount, or null. */
const amount = (v) => {
  try {
    if (v === undefined || v === null || v === "") return null;
    const n = BigInt(v);
    return n >= 0n ? n : null;
  } catch {
    return null;
  }
};
const evmAddress = (v) => (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : null);
const text = (v) => (typeof v === "string" && v !== "" ? v : null);

// ---------------------------------------------------------------- EVM transactions

function onChain(request, expect) {
  let id;
  try {
    const chain = getChain(expect.chain);
    id = chain.kind === "evm" ? chain.viem.id : null;
  } catch {
    id = null;
  }
  if (id === null) return "the request does not say which chain it is for";
  return request.chainId === id ? null : "the transaction is for another chain than the one declared";
}

const valueOf = (request) => amount(request.value) ?? (request.value === undefined ? 0n : null);
const noData = (request) => request.data === undefined || request.data === "0x" || request.data === "";
/** The two words after the selector of approve(address,uint256) / transfer(address,uint256). Builder Code bytes may follow. */
function addressAmount(data) {
  const d = lower(data);
  if (d.length < 138 || !/^0x[0-9a-f]+$/.test(d)) return null;
  if (d.slice(10, 34) !== "0".repeat(24)) return null;
  return { who: `0x${d.slice(34, 74)}`, units: BigInt(`0x${d.slice(74, 138)}`) };
}

/** A token transfer of `expect.asset` to the declared recipient, for the declared amount (`exact`) or at most that. */
function tokenTransfer(request, expect, { units, exact }) {
  if (evmAddress(request.to) !== evmAddress(expect.asset)) return "the transaction calls another token than the one declared";
  if (valueOf(request) !== 0n) return "a token transfer sends no native coin";
  if (selector(request.data) !== TRANSFER) return "a token payment must call transfer(recipient, amount)";
  const call = addressAmount(request.data);
  if (!call) return "the transfer call cannot be read";
  if (exact) {
    if (call.who !== evmAddress(expect.recipient)) return "the transfer pays another recipient than the one declared";
    if (call.units !== units) return "the transfer is not for the amount declared";
  } else if (call.units > units) return "the transfer is for more than the amount declared";
  return null;
}

function evmTransfer({ request, ctx: { expect } }) {
  const units = amount(expect.amountUnits);
  const to = evmAddress(expect.recipient);
  if (units === null || !to || (expect.asset !== "native" && !evmAddress(expect.asset))) return DECLARE;
  const chain = onChain(request, expect);
  if (chain) return chain;
  if (expect.asset !== "native") return tokenTransfer(request, expect, { units, exact: true });
  if (evmAddress(request.to) !== to) return "the transaction pays another recipient than the one declared";
  if (valueOf(request) !== units) return "the transaction is not for the amount declared";
  return noData(request) ? null : "a plain payment of the native coin carries no call data";
}

function evmApprove({ request, ctx: { expect } }) {
  const units = amount(expect.amountUnits);
  const spender = evmAddress(expect.spender);
  const token = evmAddress(expect.asset);
  if (units === null || !spender || !token) return "an approval needs the expected token, spender and amount";
  const chain = onChain(request, expect);
  if (chain) return chain;
  if (selector(request.data) !== APPROVE) return "an approval step must call approve(spender, amount)";
  const call = addressAmount(request.data);
  if (!call) return "an approval step must call approve(spender, amount)";
  if (valueOf(request) !== 0n) return "an approval sends no value";
  if (call.units === MAX_UINT256) return "an unlimited approval is never signed";
  if (call.who !== spender) return "the approval names another spender than the one expected";
  if (call.units !== units) return "the approval is not for the exact amount expected";
  if (evmAddress(request.to) !== token) return "the approval is on another token than the one expected";
  return null;
}

/** A router or order contract: the call goes to it, and carries no more native coin than declared. */
function evmContractCall({ request, ctx: { expect } }) {
  const units = amount(expect.amountUnits);
  const contract = evmAddress(expect.recipient);
  if (units === null || !contract || (expect.asset !== "native" && !evmAddress(expect.asset))) return DECLARE;
  const native = expect.nativeUnits === undefined ? (expect.asset === "native" ? units : 0n) : amount(expect.nativeUnits);
  if (native === null) return DECLARE;
  const chain = onChain(request, expect);
  if (chain) return chain;
  if (evmAddress(request.to) !== contract) return "the transaction calls another contract than the one declared";
  if (expect.asset !== "native" && contract === evmAddress(expect.asset)) return "the call is on the token itself, not on the venue";
  if (noData(request)) return "a contract call was expected";
  if (GRANTS.includes(selector(request.data))) return "this transaction grants an allowance, which only an exact approval step may do";
  if (selector(request.data) === TRANSFER || selector(request.data) === TRANSFER_FROM) return "this transaction is a token transfer, not a call to the venue";
  if (valueOf(request) !== native) return "the transaction carries another amount of the native coin than the one declared";
  return null;
}

/**
 * A KyberSwap swap on an EVM chain: the pinned router, and the call read for what leaves and where the output goes. The
 * receiver must be the signing wallet itself, whatever the caller declares. A call that is not the router's `swap` cannot be
 * read, so it is not signed. What the router and its executor then do inside is not bounded here (docs/signers.md).
 */
function evmSwap(input) {
  const { request, address, ctx: { expect } } = input;
  const wrong = evmContractCall(input);
  if (wrong) return wrong;
  const asset = expect.asset === "native" ? lower(NATIVE_PLACEHOLDER) : evmAddress(expect.asset);
  const out = evmAddress(expect.outputAsset);
  if (!out) return "the request does not say what comes back from the swap";
  let desc;
  try {
    if (selector(request.data) !== KYBER_SWAP_SELECTOR) return "the call is not the router's swap, so what it moves cannot be read";
    desc = decodeFunctionData({ abi: KYBER_ROUTER_ABI, data: request.data }).args[0].desc;
  } catch {
    return "the swap call cannot be read";
  }
  if (lower(desc.dstReceiver) !== lower(address)) return "the swap sends what it buys to another address than the signing wallet";
  if (lower(desc.srcToken) !== asset) return "the swap sells another token than the one declared";
  if (lower(desc.dstToken) !== out) return "the swap buys another token than the one declared";
  return desc.amount === amount(expect.amountUnits) ? null : "the swap sells another amount than the one declared";
}

function erc8004Call({ request, ctx: { expect } }) {
  const registry = evmAddress(expect.recipient);
  if (!registry) return DECLARE;
  const chain = onChain(request, expect);
  if (chain) return chain;
  if (evmAddress(request.to) !== registry) return "the transaction calls another contract than the registry declared";
  if (valueOf(request) !== 0n) return "a registry call sends no value";
  return REGISTRY_CALLS.includes(selector(request.data)) ? null : "only the registry's register, setAgentURI and setAgentWallet calls are signed here";
}

/** A purchase: a payment of at most the total, or the merchant's own checked contract call with no value and no grant. */
function evmPurchase({ request, ctx: { expect } }) {
  const max = amount(expect.maxUnits);
  const to = evmAddress(expect.recipient);
  if (max === null || !to || !evmAddress(expect.asset)) return DECLARE;
  const chain = onChain(request, expect);
  if (chain) return chain;
  if (evmAddress(request.to) !== to) return "the transaction pays another contract than the one checked";
  if (GRANTS.includes(selector(request.data))) return "this transaction grants an allowance, which only an exact approval step may do";
  if (to === evmAddress(expect.asset)) return tokenTransfer(request, expect, { units: max, exact: false });
  if (selector(request.data) === TRANSFER_FROM) return "this transaction moves tokens on someone's allowance, which a purchase never does";
  // A plain transfer on any other contract than the payment's token would move another token, by an amount nothing here bounds.
  if (selector(request.data) === TRANSFER) return "this transaction transfers another token than the one the purchase is paid in";
  return valueOf(request) === 0n ? null : "a purchase sends no native coin";
}

// ---------------------------------------------------------------- EVM typed data

function x402Authorization({ request, address, ctx: { expect } }) {
  const { domain, types, primaryType, message } = request;
  if (primaryType !== "TransferWithAuthorization" || !Array.isArray(types.TransferWithAuthorization)) return "only an EIP-3009 TransferWithAuthorization is signed for an x402 payment";
  const fields = types.TransferWithAuthorization.map((f) => f.name).join();
  if (fields !== "from,to,value,validAfter,validBefore,nonce") return "the authorization has other fields than TransferWithAuthorization";
  const exact = amount(expect.amountUnits);
  const max = amount(expect.maxUnits);
  if (!evmAddress(expect.asset) || !evmAddress(expect.recipient) || (exact === null && max === null)) return "an x402 payment needs the expected token, payee and amount";
  if (evmAddress(domain.verifyingContract) !== evmAddress(expect.asset)) return "the authorization is for another token contract";
  const chain = onChain({ chainId: Number(domain.chainId) }, expect);
  if (chain) return "the authorization is for another chain";
  if (lower(message.from) !== lower(address)) return "the authorization is from another account";
  const value = amount(message.value);
  if (value === null || (exact !== null ? value !== exact : value > max)) return "the authorization is for another amount than the one declared";
  if (evmAddress(message.to) !== evmAddress(expect.recipient)) return "the authorization pays another recipient";
  // These checks have no clock: the caller says the latest expiry it will accept (now plus the window it asks for).
  const latest = amount(expect.maxValidBefore);
  const until = amount(message.validBefore);
  if (latest === null) return "an x402 payment needs the latest expiry it may carry";
  if (until === null || until > latest) return "the authorization would stay valid longer than declared";
  return null;
}

function agentWalletProof({ request, address, ctx: { expect } }) {
  if (request.primaryType !== "AgentWalletSet" || request.domain.name !== "ERC8004IdentityRegistry") return "only the ERC-8004 AgentWalletSet proof is signed here";
  if (lower(request.message.newWallet) !== lower(address)) return "the proof names another wallet than the signer";
  if (amount(expect.agentId) === null) return DECLARE;
  if (amount(request.message.agentId) !== amount(expect.agentId)) return "the proof is for another agent";
  if (onChain({ chainId: Number(request.domain.chainId) }, expect)) return "the proof is for another chain";
  const registry = evmAddress(getChain(expect.chain).erc8004Registry);
  return registry && evmAddress(request.domain.verifyingContract) === registry ? null : "the proof is for another contract than the chain's registry";
}

/** ApproveAgent and ApproveBuilderFee: the address they name (and the rate) are the declared ones, on the declared network. */
const hlUserAction = (primaryType, check) => ({ request, ctx: { expect } }) => {
  const { domain, message } = request;
  if (domain.name !== "HyperliquidSignTransaction" || domain.verifyingContract !== ZERO || request.primaryType !== primaryType) return `only a ${primaryType.slice(primaryType.indexOf(":") + 1)} request is signed here`;
  if (expect.network !== "Testnet" && expect.network !== "Mainnet") return DECLARE;
  if (message.hyperliquidChain !== expect.network) return "the request is for another Hyperliquid network";
  return check(message, expect);
};
const approveAgent = hlUserAction("HyperliquidTransaction:ApproveAgent", (message, expect) => {
  if (!evmAddress(expect.recipient)) return DECLARE;
  return evmAddress(message.agentAddress) === evmAddress(expect.recipient) ? null : "the approval names another trading key than the one declared";
});
const approveBuilderFee = hlUserAction("HyperliquidTransaction:ApproveBuilderFee", (message, expect) => {
  if (!evmAddress(expect.recipient) || !text(expect.maxFeeRate)) return DECLARE;
  if (evmAddress(message.builder) !== evmAddress(expect.recipient)) return "the approval names another builder than the one declared";
  return message.maxFeeRate === expect.maxFeeRate ? null : "the approval is for another fee rate than the one declared";
});

/**
 * An order action. What is signed is a hash of the action, so the check holds it to the hash the call site computed from the action
 * it shows (`expect.connectionId`) and to the network; which order it is, is judged where it is built (src/perps/signer.js).
 */
function hlL1Action({ request, ctx: { expect } }) {
  const { domain, message } = request;
  if (domain.name !== "Exchange" || domain.chainId !== 1337 || domain.verifyingContract !== ZERO || request.primaryType !== "Agent") return "only a Hyperliquid order action (Agent over the Exchange domain) is signed here";
  if (!text(expect.connectionId) || (expect.network !== "Testnet" && expect.network !== "Mainnet")) return DECLARE;
  if (message.source !== (expect.network === "Mainnet" ? "a" : "b")) return "the order is for another Hyperliquid network";
  return lower(message.connectionId) === lower(expect.connectionId) ? null : "the order is not the one declared";
}

// ---------------------------------------------------------------- messages

const textOf = (request) => {
  if (typeof request === "string") return request;
  if (request instanceof Uint8Array) return Buffer.from(request).toString("utf8");
  return null;
};

function passport(actions) {
  return ({ request, address, ctx: { expect } }) => {
    const lines = textOf(request)?.split("\n");
    if (!lines || lines[0] !== PASSPORT_TITLE || !lines.includes("domain: satohub.ai")) return "this is not a Sato Passport message";
    const action = lines.find((l) => l.startsWith("action: "))?.slice(8);
    if (!text(expect.action)) return "the request does not say which passport action it is";
    if (action !== expect.action || !actions.includes(action)) return "the passport message is for another action";
    const wallet = lines.find((l) => l.startsWith("wallet: "));
    if (!wallet || !lower(wallet).endsWith(lower(address))) return "the passport message names another wallet than the signer";
    return null;
  };
}

function referralName({ request, address, ctx: { expect } }) {
  const lines = textOf(request)?.split("\n");
  if (!lines || lines[0] !== REFERRAL_TITLE || lines.length !== 6) return "this is not a referral name message";
  if (lines[1] !== "action: create" && lines[1] !== "action: set_payout") return "the referral message is for another action";
  // `payout` is where referral earnings go: declared, never taken from the message.
  if (!text(expect.action) || !text(expect.name) || !text(expect.payout)) return "a referral message needs the expected action, name and payout address";
  if (lines[1] !== `action: ${expect.action}` || lines[2] !== `name: ${expect.name}`) return "the referral message is for another name or action";
  if (lower(lines[3]) !== `signer: ${lower(address)}`) return "the referral message names another signer";
  if (lines[4] !== `payout: ${expect.payout}`) return "the referral message pays another address than the one declared";
  return null;
}

function bitrefillLogin({ request, address, ctx: { expect } }) {
  if (typeof request !== "string") return "a sign-in message was expected";
  if (expect.recipient !== BITREFILL_HOST) return `the request does not say it is a sign-in to ${BITREFILL_HOST}`;
  const lines = request.split("\n");
  if (lines[0] !== `${BITREFILL_HOST} wants you to sign in with your Ethereum account:`) return `only a sign-in for ${BITREFILL_HOST} is signed here`;
  if (lower(lines[1]) !== lower(address)) return "the sign-in message is for another address";
  const uris = lines.filter((l) => l.startsWith("URI: ")); // one only: a statement line cannot stand in for the URI
  const uri = uris.length === 1 ? uris[0].slice(5) : undefined;
  if (uri !== `https://${BITREFILL_HOST}` && !uri?.startsWith(`https://${BITREFILL_HOST}/`)) return "the sign-in message's URI is elsewhere";
  return null;
}

// ---------------------------------------------------------------- Solana transactions

const u32 = (d, at = 0) => new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(at, true);
const u64 = (d, at) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(at, true);

/**
 * The instructions of a transaction, their accounts resolved from its own keys and the declared lookup-table addresses. An address a
 * table holds that the caller did not declare stays unnamed: it then matches nothing any check expects.
 */
function decode(bytes, expect) {
  const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(bytes).messageBytes);
  const lookups = message.addressTableLookups ?? [];
  const count = lookups.reduce((n, l) => n + l.writableIndexes.length + l.readonlyIndexes.length, 0);
  const loaded = expect.loaded === undefined ? Array.from({ length: count }, (_, i) => `lookup:${i}`) : expect.loaded.map(String);
  if (loaded.length !== count) throw new Error("lookup tables");
  const keys = [...message.staticAccounts.map(String), ...loaded];
  const at = (i) => {
    const key = keys[i];
    if (key === undefined) throw new Error("account");
    return key;
  };
  return {
    keys,
    feePayer: keys[0],
    instructions: (message.instructions ?? []).map((i) => ({ program: at(i.programAddressIndex), accounts: (i.accountIndices ?? []).map(at), data: i.data ?? new Uint8Array() })),
  };
}

const ataOf = async (owner, mint, tokenProgram) => (await findAssociatedTokenPda({ owner: svmAddress(owner), mint: svmAddress(mint), tokenProgram: svmAddress(tokenProgram) }))[0];

/**
 * Every instruction of a transaction, sorted by what it does. { refuse } for one that no kit purpose signs; otherwise what moves:
 * `sends` (SOL from the wallet), `tokens` (token transfers the wallet authorizes), `accounts` (token accounts created), `memos`,
 * `other` (programs this kit does not decode: a swap's router only).
 */
function sort(tx, me, { router }) {
  const out = { sends: [], tokens: [], accounts: [], memos: 0, other: [] };
  let limit = null;
  let price = 0n;
  let others = 0;
  for (const ix of tx.instructions) {
    const { program, accounts, data } = ix;
    if (program !== COMPUTE_BUDGET_PROGRAM) others++;
    if (program === COMPUTE_BUDGET_PROGRAM) {
      if (data[0] === 2 && data.length === 5) limit = BigInt(u32(data, 1));
      else if (data[0] === 3 && data.length === 9) price += u64(data, 1);
      else if (!((data[0] === 1 || data[0] === 4) && data.length === 5)) return { refuse: "an unknown compute budget instruction" };
    } else if (program === SYSTEM_PROGRAM) {
      if (data.length !== 12 || u32(data) !== 2) return { refuse: "a System instruction other than a plain SOL transfer" };
      if (accounts[0] === me) out.sends.push({ to: accounts[1], units: u64(data, 4) });
    } else if (program === ATA_PROGRAM) {
      if (data.length > 1 || (data.length === 1 && data[0] !== 0 && data[0] !== 1) || accounts.length < 6) return { refuse: "an Associated Token instruction other than creating an account" };
      const [payer, ata, owner, mint, , tokenProgram] = accounts;
      out.accounts.push({ payer, ata, owner, mint, tokenProgram });
    } else if (program === TOKEN_PROGRAM || program === TOKEN_2022) {
      const kind = data[0];
      if (kind === 4 || kind === 13 || kind === 6) return { refuse: "this transaction delegates or hands over a token account" };
      const checked = kind === 12 && data.length === 10;
      const withFee = program === TOKEN_2022 && kind === 26 && data[1] === 1 && data.length === 19;
      if (checked || withFee) {
        const [source, mint, destination, authority] = accounts;
        if (authority === me) out.tokens.push({ program, source, mint, destination, units: u64(data, checked ? 1 : 2) });
      } else if (kind === 3 && data.length === 9) {
        const [source, destination, authority] = accounts;
        if (authority === me) out.tokens.push({ program, source, mint: null, destination, units: u64(data, 1) }); // names no mint
      } else if (kind === 9) {
        if (accounts[2] === me && accounts[1] !== me) return { refuse: "a token account is closed into someone else's account" };
      } else if (kind !== 17 /* SyncNative */) return { refuse: `a token instruction (type ${kind}) this kit does not sign` };
    } else if (MEMO_PROGRAMS.includes(program)) out.memos++;
    else if (router) out.other.push(ix);
    else return { refuse: "a program this kit does not sign for in a payment" };
  }
  const units = limit ?? BigInt(Math.min(200_000 * Math.max(1, others), 1_400_000));
  if ((price * units + 999_999n) / 1_000_000n > MAX_PRIORITY_LAMPORTS) return { refuse: "the priority fee is more than this kit signs" };
  return out;
}

const sum = (list) => list.reduce((n, x) => n + x.units, 0n);
const svmAsset = (v) => v === "SOL" || text(v) !== null;

/** A payment of one declared amount to one declared wallet, and nothing else of value. `memo`: memos may come with it. */
function solanaPaymentOf({ memo }) {
  return async ({ request, address, ctx: { expect } }) => {
    const units = amount(expect.amountUnits);
    const recipient = text(expect.recipient);
    const native = expect.asset === "SOL" || expect.asset === "native";
    if (units === null || !recipient || !text(expect.asset)) return DECLARE;
    const tx = decode(request.transaction, expect);
    const got = sort(tx, address, { router: false });
    if (got.refuse) return got.refuse;
    if (got.memos && !memo) return "a memo this kind of payment does not carry";
    if (got.sends.length + got.tokens.length !== 1) return "a payment has exactly one transfer";
    if (native) {
      const [send] = got.sends;
      if (!send) return "a SOL payment was declared and the transaction moves a token";
      if (send.to !== recipient) return "the transfer pays another recipient than the one declared";
      if (send.units !== units) return "the transfer is not for the amount declared";
      return got.accounts.length ? "a SOL payment creates no token account" : null;
    }
    const [move] = got.tokens;
    if (!move) return "a token payment was declared and the transaction moves SOL";
    if (move.mint !== expect.asset) return "the transfer is of another token than the one declared";
    if (move.units !== units) return "the transfer is not for the amount declared";
    if (move.source !== (await ataOf(address, move.mint, move.program))) return "the transfer takes from an account that is not the wallet's own";
    const destination = await ataOf(recipient, move.mint, move.program);
    if (move.destination !== destination) return "the transfer pays another recipient than the one declared";
    for (const made of got.accounts) {
      if (made.owner !== recipient || made.mint !== move.mint || made.ata !== destination) return "it opens a token account other than the recipient's own";
    }
    return got.accounts.length > 1 ? "it opens the recipient's account twice" : null;
  };
}

/**
 * A transaction a merchant or a shop's service built: only USDC (and, for Solana Pay, the declared SOL) may leave the wallet, up to
 * the declared amounts.
 */
async function solanaPurchase({ request, address, ctx: { expect } }) {
  const max = amount(expect.maxUnits);
  const maxNative = amount(expect.maxNativeUnits ?? 0n);
  const mint = text(expect.asset);
  if (max === null || maxNative === null || !mint) return DECLARE;
  const tx = decode(request.transaction, expect);
  const got = sort(tx, address, { router: false });
  if (got.refuse) return got.refuse;
  if (sum(got.sends) > maxNative) return "the transaction moves more SOL than declared";
  if (got.tokens.length) {
    const own = await ataOf(address, mint === "SOL" ? WSOL_MINT : mint, TOKEN_PROGRAM);
    // A plain Transfer names no mint: coming out of the wallet's own account for the declared token, it is that token.
    if (mint === "SOL" || got.tokens.some((t) => (t.mint !== null && t.mint !== mint) || t.source !== own)) return "the transaction moves a token other than the one declared";
    if (sum(got.tokens) > max) return "the transaction moves more than the amount declared";
  }
  if (got.accounts.filter((a) => a.payer === address).length > MAX_PAID_ACCOUNTS) return "the transaction opens more token accounts at the wallet's cost than a payment needs";
  return null;
}

/**
 * A swap. The router's own instructions are not decoded here (src/swap/solana.js reads and simulates them). Outside the router, SOL
 * may only be wrapped into the wallet's own account, up to the amount being swapped, no token leaves, and what comes back is the
 * wallet's own account.
 */
async function solanaSwap({ request, address, ctx: { expect } }) {
  const units = amount(expect.amountUnits);
  if (units === null || !svmAsset(expect.asset) || !svmAsset(expect.outputAsset)) return "a swap needs the expected input, amount and output";
  const tx = decode(request.transaction, expect);
  const got = sort(tx, address, { router: true });
  if (got.refuse) return got.refuse;
  if (got.tokens.length) return "a swap moves no token outside its router";
  if (got.sends.length) {
    const wrapped = await ataOf(address, WSOL_MINT, TOKEN_PROGRAM);
    if (got.sends.some((s) => s.to !== wrapped)) return "the transaction moves SOL to an account that is not the wallet's own";
    if (sum(got.sends) > (expect.asset === "SOL" ? units : 0n)) return "the transaction wraps more SOL than is being swapped";
  }
  if (got.accounts.some((a) => a.payer !== address || a.owner !== address)) return "the transaction opens a token account for someone else";
  if (!got.other.length) return "the transaction has no swap in it";
  if (expect.outputAsset === "SOL") return null;
  for (const program of [TOKEN_PROGRAM, TOKEN_2022]) {
    if (tx.keys.includes(await ataOf(address, expect.outputAsset, program))) return null;
  }
  return "the swap does not pay into the wallet's own account";
}

// ---------------------------------------------------------------- the list

const tx = (check) => ({ family: "evm", kinds: ["tx", "send"], check });
const typed = (check) => ({ family: "evm", kinds: ["typed"], check });
const message = (family, check) => ({ family, kinds: ["message"], check });
const solana = (check) => ({ family: "svm", kinds: ["tx", "send"], check });

/** purpose → the shapes it may be: [{ family, kinds, check }]. */
export const PURPOSES = Object.freeze({
  evm_transfer: [tx(evmTransfer)],
  evm_approve_exact: [tx(evmApprove)],
  evm_swap: [tx(evmSwap)],
  evm_bridge: [tx(evmContractCall)],
  erc8004_register: [tx(erc8004Call)],
  purchase_payment: [tx(evmPurchase), solana(solanaPurchase)],
  erc8004_agent_wallet: [typed(agentWalletProof)],
  x402_payment_authorization: [typed(x402Authorization)],
  solana_transfer: [solana(solanaPaymentOf({ memo: false }))],
  solana_swap: [solana(solanaSwap)],
  solana_pay: [solana(solanaPaymentOf({ memo: true }))],
  x402_solana_payment: [solana(solanaPaymentOf({ memo: true }))],
  passport_join: [message("evm", passport(["join"])), message("svm", passport(["join"]))],
  passport_action: [message("evm", passport(PASSPORT_SINGLE)), message("svm", passport(PASSPORT_SINGLE))],
  referral_name: [message("evm", referralName), message("svm", referralName)],
  bitrefill_login: [message("evm", bitrefillLogin)],
  hyperliquid_action: [typed(hlL1Action)],
  hyperliquid_agent_approval: [typed(approveAgent)],
  hyperliquid_builder_fee_approval: [typed(approveBuilderFee)],
});

/**
 * `perps revoke`'s stand-in among agent approvals, told by what is signed: an approval under the kit's own key name that is over
 * within REVOKE_STANDIN_MS of its own nonce. It takes the real trading key's place; `perps enable` approves a key for a day or more.
 */
export function isStandInApproval({ agentName, nonce } = {}) {
  const until = new RegExp(`^${HL_AGENT_NAME} valid_until ([0-9]{1,16})$`).exec(String(agentName))?.[1];
  if (!until) return false;
  const left = Number(until) - Number(nonce);
  return left > 0 && left <= REVOKE_STANDIN_MS;
}

/** Is a user-signed Hyperliquid approval one of the two `perps revoke` sends? Both fields it is judged by must be signed. */
function revokes({ primaryType, types, message }) {
  if (primaryType === "HyperliquidTransaction:ApproveBuilderFee") return message.maxFeeRate === "0%";
  if (primaryType !== "HyperliquidTransaction:ApproveAgent") return false;
  const signed = new Set((types?.[primaryType] ?? []).map((f) => f.name));
  return signed.has("agentName") && signed.has("nonce") && isStandInApproval(message);
}

/**
 * What may still be signed while the owner's stop is on: the same three exits as before (close and cancel on Hyperliquid, revoking
 * what `perps revoke` revokes, and cancelling a passport claim). `ctx.exempt` names one; it counts only for the purposes listed, and
 * only when the payload fits. Which order is reduce-only is judged where the order is built (src/perps/signer.js): the payload a
 * Hyperliquid order signs is a hash of it.
 */
export const EXEMPTIONS = Object.freeze({
  hyperliquid_exit: { purposes: ["hyperliquid_action"] },
  hyperliquid_revoke: {
    purposes: ["hyperliquid_builder_fee_approval", "hyperliquid_agent_approval"],
    check: ({ request }) => (revokes(request) ? null : "only a revocation goes on while the kit is stopped"),
  },
  passport_cancel_claim: {
    purposes: ["passport_action"],
    check: ({ request }) => (textOf(request)?.split("\n").includes("action: cancel_claim") ? null : "only cancelling a claim goes on while the kit is stopped"),
  },
});

/** Why this request is not signed, or null. Never throws. `kind`: "tx", "send", "typed" or "message". */
export async function purposeRefusal({ family, kind, request, address, ctx }) {
  const purpose = ctx?.purpose;
  if (typeof purpose !== "string" || !Object.hasOwn(PURPOSES, purpose)) return "the request names no purpose this kit signs for";
  const shape = PURPOSES[purpose].find((s) => s.family === family && s.kinds.includes(kind));
  if (!shape) return `${purpose} is not a request of this kind`;
  if (ctx.expect === null || typeof ctx.expect !== "object") return DECLARE;
  try {
    const reason = await shape.check({ request, address, ctx });
    if (reason) return reason;
    if (ctx.exempt === undefined) return null;
    const exemption = Object.hasOwn(EXEMPTIONS, ctx.exempt) ? EXEMPTIONS[ctx.exempt] : null;
    if (!exemption?.purposes.includes(purpose)) return "that request has no exemption from the owner's stop";
    return exemption.check?.({ request, address, ctx }) ?? null;
  } catch {
    return `the request could not be read as ${purpose}`;
  }
}
