// The closed list of what the kit asks a signer for. A request names one `purpose`, and the payload's shape is checked against it
// before any signer is asked (src/signers/adapter.js). A payload that does not fit, or a purpose that is not here, is refused and
// nothing is signed. These checks are pure: no network, no key, no clock. They do not count spending limits (src/ledger.js does).
//
// `request` is the adapter's own copy of the payload (src/signers/verify.js), `address` the account that is to sign, `ctx` what the
// caller declares about the request (spender, amount, token, maxValue, payTo, domain).

import { getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";

const APPROVE = "0x095ea7b3";
// Calls that hand someone else the right to move funds. Only `evm_approve_exact` may carry one, and only `approve`.
const GRANTS = [APPROVE, "0x39509351" /* increaseAllowance */, "0xd505accf" /* permit */, "0x8fcbaf0c" /* permit (DAI) */, "0xa22cb465" /* setApprovalForAll */, "0x87517c45" /* Permit2 approve */, "0x2b67b570" /* Permit2 permit */];
const MAX_UINT256 = (1n << 256n) - 1n;
const ZERO = `0x${"0".repeat(40)}`;
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
// SPL token instructions that give away authority instead of paying: Approve (4), SetAuthority (6), ApproveChecked (13).
const TOKEN_GRANTS = [4, 6, 13];
export const PASSPORT_TITLE = "satohub.ai asks you to sign a Sato Passport action.";
export const REFERRAL_TITLE = "Sato Hub referral name";
export const BITREFILL_HOST = "api.bitrefill.com";
const PASSPORT_SINGLE = ["issue_claim", "prove_wallet", "keep_wallet", "cancel_claim", "read_pending"];

const lower = (v) => String(v).toLowerCase();
const isAmount = (v) => {
  try {
    return BigInt(v) >= 0n;
  } catch {
    return false;
  }
};
const selector = (data) => (typeof data === "string" ? data.slice(0, 10).toLowerCase() : "");

// ---------------------------------------------------------------- EVM transactions

function evmCall({ request }) {
  if (GRANTS.includes(selector(request.data))) return "this transaction grants an allowance, which only an exact approval step may do";
  return null;
}

function evmApprove({ request, ctx }) {
  const data = typeof request.data === "string" ? request.data.toLowerCase() : "";
  // approve(address,uint256): 4 + 32 + 32 bytes. Builder Code bytes may follow.
  if (!data.startsWith(APPROVE) || data.length < 138) return "an approval step must call approve(spender, amount)";
  if (request.value && BigInt(request.value) !== 0n) return "an approval sends no value";
  const spender = `0x${data.slice(34, 74)}`;
  const amount = BigInt(`0x${data.slice(74, 138)}`);
  if (typeof ctx.spender !== "string" || !isAmount(ctx.amount)) return "an approval needs the expected spender and amount";
  if (amount === MAX_UINT256) return "an unlimited approval is never signed";
  if (spender !== lower(ctx.spender)) return "the approval names another spender than the one expected";
  if (amount !== BigInt(ctx.amount)) return "the approval is not for the exact amount expected";
  if (ctx.token !== undefined && lower(request.to) !== lower(ctx.token)) return "the approval is on another token than the one expected";
  return null;
}

// ---------------------------------------------------------------- EVM typed data

function x402Authorization({ request, address, ctx }) {
  const { domain, types, primaryType, message } = request;
  if (primaryType !== "TransferWithAuthorization" || !Array.isArray(types.TransferWithAuthorization)) return "only an EIP-3009 TransferWithAuthorization is signed for an x402 payment";
  const fields = types.TransferWithAuthorization.map((f) => f.name).join();
  if (fields !== "from,to,value,validAfter,validBefore,nonce") return "the authorization has other fields than TransferWithAuthorization";
  if (typeof ctx.token !== "string" || !isAmount(ctx.maxValue)) return "an x402 payment needs the expected token and amount";
  if (lower(domain.verifyingContract) !== lower(ctx.token)) return "the authorization is for another token contract";
  if (ctx.chainId !== undefined && Number(domain.chainId) !== Number(ctx.chainId)) return "the authorization is for another chain";
  if (lower(message.from) !== lower(address)) return "the authorization is from another account";
  if (!isAmount(message.value) || BigInt(message.value) > BigInt(ctx.maxValue)) return "the authorization is for more than the amount declared";
  if (ctx.payTo !== undefined && lower(message.to) !== lower(ctx.payTo)) return "the authorization pays another recipient";
  return null;
}

function agentWalletProof({ request, address }) {
  if (request.primaryType !== "AgentWalletSet" || request.domain.name !== "ERC8004IdentityRegistry") return "only the ERC-8004 AgentWalletSet proof is signed here";
  if (lower(request.message.newWallet) !== lower(address)) return "the proof names another wallet than the signer";
  return null;
}

const hlUserAction = (primaryType) => ({ request }) => {
  const { domain } = request;
  if (domain.name !== "HyperliquidSignTransaction" || domain.verifyingContract !== ZERO || request.primaryType !== primaryType) return `only a ${primaryType} request is signed here`;
  return null;
};

function hlL1Action({ request }) {
  const { domain } = request;
  if (domain.name !== "Exchange" || domain.chainId !== 1337 || domain.verifyingContract !== ZERO || request.primaryType !== "Agent") return "only a Hyperliquid order action (Agent over the Exchange domain) is signed here";
  return null;
}

// ---------------------------------------------------------------- messages

const textOf = (request) => {
  if (typeof request === "string") return request;
  if (request instanceof Uint8Array) return Buffer.from(request).toString("utf8");
  return null;
};

function passport(actions) {
  return ({ request, address, ctx }) => {
    const lines = textOf(request)?.split("\n");
    if (!lines || lines[0] !== PASSPORT_TITLE || !lines.includes("domain: satohub.ai")) return "this is not a Sato Passport message";
    const action = lines.find((l) => l.startsWith("action: "))?.slice(8);
    if (!actions.includes(action)) return "the passport message is for another action";
    if (ctx.action !== undefined && action !== ctx.action) return "the passport message is for another action";
    const wallet = lines.find((l) => l.startsWith("wallet: "));
    if (!wallet || !lower(wallet).endsWith(lower(address))) return "the passport message names another wallet than the signer";
    return null;
  };
}

function referralName({ request, address }) {
  const lines = textOf(request)?.split("\n");
  if (!lines || lines[0] !== REFERRAL_TITLE || lines.length !== 6) return "this is not a referral name message";
  if (lines[1] !== "action: create" && lines[1] !== "action: set_payout") return "the referral message is for another action";
  if (lower(lines[3]) !== `signer: ${lower(address)}`) return "the referral message names another signer";
  return null;
}

function bitrefillLogin({ request, address }) {
  if (typeof request !== "string") return "a sign-in message was expected";
  const lines = request.split("\n");
  if (lines[0] !== `${BITREFILL_HOST} wants you to sign in with your Ethereum account:`) return `only a sign-in for ${BITREFILL_HOST} is signed here`;
  if (lower(lines[1]) !== lower(address)) return "the sign-in message is for another address";
  const uri = lines.find((l) => l.startsWith("URI: "))?.slice(5);
  if (uri !== `https://${BITREFILL_HOST}` && !uri?.startsWith(`https://${BITREFILL_HOST}/`)) return "the sign-in message's URI is elsewhere";
  return null;
}

// ---------------------------------------------------------------- Solana transactions

/** The instructions of a transaction, as [program address, data]. */
function instructions(bytes) {
  const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(bytes).messageBytes);
  return (message.instructions ?? []).map((i) => [message.staticAccounts[i.programAddressIndex], i.data ?? new Uint8Array()]);
}

/** A swap: whatever its router built. The kit's swap checks decide that (src/swap/solana.js). */
function solanaAny({ request }) {
  return instructions(request.transaction).length ? null : "the transaction does nothing";
}

/** A payment: no instruction that hands over authority over a token account. */
function solanaPayment({ request }) {
  const list = instructions(request.transaction);
  if (!list.length) return "the transaction does nothing";
  if (list.some(([program, data]) => TOKEN_PROGRAMS.includes(program) && TOKEN_GRANTS.includes(data[0]))) return "this transaction delegates or hands over a token account, which a payment never does";
  return null;
}

// ---------------------------------------------------------------- the list

const tx = (check) => ({ family: "evm", kinds: ["tx", "send"], check });
const typed = (check) => ({ family: "evm", kinds: ["typed"], check });
const message = (family, check) => ({ family, kinds: ["message"], check });
const solana = (check) => ({ family: "svm", kinds: ["tx", "send"], check });

/** purpose → the shapes it may be: [{ family, kinds, check }]. */
export const PURPOSES = Object.freeze({
  evm_transfer: [tx(evmCall)],
  evm_approve_exact: [tx(evmApprove)],
  evm_swap: [tx(evmCall)],
  evm_bridge: [tx(evmCall)],
  erc8004_register: [tx(evmCall)],
  purchase_payment: [tx(evmCall), solana(solanaPayment)],
  erc8004_agent_wallet: [typed(agentWalletProof)],
  x402_payment_authorization: [typed(x402Authorization)],
  solana_transfer: [solana(solanaPayment)],
  solana_swap: [solana(solanaAny)],
  solana_pay: [solana(solanaPayment)],
  x402_solana_payment: [solana(solanaPayment)],
  passport_join: [message("evm", passport(["join"])), message("svm", passport(["join"]))],
  passport_action: [message("evm", passport(PASSPORT_SINGLE)), message("svm", passport(PASSPORT_SINGLE))],
  referral_name: [message("evm", referralName), message("svm", referralName)],
  bitrefill_login: [message("evm", bitrefillLogin)],
  hyperliquid_action: [typed(hlL1Action)],
  hyperliquid_agent_approval: [typed(hlUserAction("HyperliquidTransaction:ApproveAgent"))],
  hyperliquid_builder_fee_approval: [typed(hlUserAction("HyperliquidTransaction:ApproveBuilderFee"))],
});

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
    check: ({ request }) => (request.primaryType === "HyperliquidTransaction:ApproveBuilderFee" && request.message.maxFeeRate !== "0%" ? "only a revocation goes on while the kit is stopped" : null),
  },
  passport_cancel_claim: {
    purposes: ["passport_action"],
    check: ({ request }) => (textOf(request)?.split("\n").includes("action: cancel_claim") ? null : "only cancelling a claim goes on while the kit is stopped"),
  },
});

/** Why this request is not signed, or null. Never throws. `kind`: "tx", "send", "typed" or "message". */
export function purposeRefusal({ family, kind, request, address, ctx }) {
  const purpose = ctx?.purpose;
  if (typeof purpose !== "string" || !Object.hasOwn(PURPOSES, purpose)) return "the request names no purpose this kit signs for";
  const shape = PURPOSES[purpose].find((s) => s.family === family && s.kinds.includes(kind));
  if (!shape) return `${purpose} is not a request of this kind`;
  try {
    const reason = shape.check({ request, address, ctx });
    if (reason) return reason;
    if (ctx.exempt === undefined) return null;
    const exemption = Object.hasOwn(EXEMPTIONS, ctx.exempt) ? EXEMPTIONS[ctx.exempt] : null;
    if (!exemption?.purposes.includes(purpose)) return "that request has no exemption from the owner's stop";
    return exemption.check?.({ request, address, ctx }) ?? null;
  } catch {
    return `the request could not be read as ${purpose}`;
  }
}
