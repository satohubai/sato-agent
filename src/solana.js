// Solana mainnet: balances and USDC sends under the limits.
//
// The recipient must be a wallet: a token account or another off-curve address
// is refused, because USDC sent "to" it lands in an account nobody can sign for.
// A send is reserved against the limits first, simulated unsigned, and signed
// here; the signature is recorded before broadcast. If the broadcast is refused
// or fails, or the status checks do, the spend stays counted and the command
// says "do not retry" (Pending) until there is proof (src/reconcile.js).
// The recipient's token account is created if missing (the agent pays that
// rent, about 0.002 SOL, not counted against the USD limits).

import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isAddress,
  isOffCurveAddress,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import {
  TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
} from "@solana-program/token";
import { loadPolicy } from "./policy.js";
import { record, release, reserve } from "./ledger.js";
import { requestIdFor } from "./jobs.js";
import { Pending, Refused } from "./errors.js";
import { usdcUnits, unitsToUsd } from "./amount.js";
import { activeAddress } from "./wallet.js";
import { assertNotStoppedBeforeSending } from "./stop.js";
import { holdOpen, signSolanaTx, solanaAdapter } from "./signers/sign.js";
import { userAgent } from "./version.js";
import { isPractice } from "./store.js";
import { armPracticeGuard } from "./practice/guard.js";
import { practiceSolanaRpc } from "./practice/solana.js";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
// From @solana-program/token-2022 0.19.0 (TOKEN_2022_PROGRAM_ADDRESS); confirmed
// executable on mainnet 2026-10-09. (v0.1.x had a wrong id here, so token-2022
// token accounts slipped past the recipient check.)
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const LAMPORTS = 1_000_000_000;
export const explorer = (sig) => (isPractice() ? `practice://solana/tx/${sig}` : `https://solscan.io/tx/${sig}`);

export const PUBLIC_SOLANA_RPC = "https://api.mainnet-beta.solana.com";

/** The clients made here: for a spend sent through one of them, `reconcile`'s own list of RPCs is asked for proof. */
const ownRpcs = new WeakSet();

/** Which two RPCs `reconcile` asks, or how the owner gives it a second one. Only the host is shown: an RPC's path often holds a key. */
function secondRpcAdvice() {
  const open = new URL(PUBLIC_SOLANA_RPC).host;
  const url = process.env.SATO_AGENT_SOLANA_RPC ?? "";
  const own = URL.canParse(url) ? new URL(url).host : null;
  if (own && own !== open) return `It asks ${own} (SATO_AGENT_SOLANA_RPC) and ${open}.`;
  return `To have two, the owner sets SATO_AGENT_SOLANA_RPC to another provider's RPC than ${open}, which it asks as well.`;
}

export function rpc(url = process.env.SATO_AGENT_SOLANA_RPC || PUBLIC_SOLANA_RPC) {
  // A practice folder is answered by the simulated network, whatever RPC is set.
  if (isPractice()) armPracticeGuard();
  const r = isPractice() ? practiceSolanaRpc() : createSolanaRpc(url, { headers: { "user-agent": userAgent() } });
  ownRpcs.add(r);
  return r;
}

const withTimeout = (p, ms = 20_000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Solana RPC timed out after ${ms} ms`)), ms);
    Promise.resolve(p).then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });

// The network accepts a blockhash for 150 blocks; one more for the block it is read in.
export const MAX_BLOCKHASH_LIFETIME_BLOCKS = 151;

/** A block height as a plain number, or null when it is not one. */
export const heightOf = (v) => (v !== null && v !== undefined && Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

/**
 * The last block height at which a transaction this wallet did NOT build could still land: this RPC's own height plus the longest life
 * a blockhash has. Never the height a server or a merchant names: a low one would make a live payment look dead to `reconcile`.
 * Only for the record, so an RPC that does not answer costs the record (null), not the payment.
 */
export async function expiryCeiling(r, timeoutMs = 5_000) {
  try {
    const h = heightOf(await withTimeout(r.getBlockHeight({ commitment: "confirmed" }).send(), timeoutMs));
    return h === null ? null : h + MAX_BLOCKHASH_LIFETIME_BLOCKS;
  } catch {
    return null;
  }
}

export async function balances(owner = activeAddress("svm"), r = rpc()) {
  const [lamports, accounts] = await Promise.all([
    withTimeout(r.getBalance(address(owner)).send()),
    withTimeout(r.getTokenAccountsByOwner(address(owner), { mint: address(USDC_MINT) }, { encoding: "jsonParsed" }).send()),
  ]);
  const usdc = accounts.value.reduce((s, a) => s + Number(a.account.data.parsed.info.tokenAmount.uiAmountString || 0), 0);
  return { address: owner, sol: (Number(lamports.value) / LAMPORTS).toString(), usdc: usdc.toString() };
}

/**
 * Refuse recipients that are not wallets (a policy refusal: exit 3, nothing signed).
 * Returns nothing when `to` is a plausible wallet.
 */
export async function assertWalletRecipient(to, r = rpc()) {
  const notWallet = (message) => new Refused([{ rule: "recipient_not_wallet", limit: "a wallet address", observed: to, message }]);
  if (!isAddress(to)) throw new Error(`not a Solana address: ${to}`);
  if (isOffCurveAddress(address(to))) {
    throw notWallet(`${to} is not a wallet address (it has no private key, e.g. a token account or a program account). USDC sent to it would be lost.`);
  }
  const { value } = await withTimeout(r.getAccountInfo(address(to), { encoding: "base64" }).send());
  if (value && (value.owner === TOKEN_PROGRAM_ADDRESS || value.owner === TOKEN_2022_PROGRAM)) {
    throw notWallet(`${to} is a token account, not a wallet. Ask for the recipient's wallet address; USDC sent to a token account's address would be lost.`);
  }
}

/** The USDC transfer as a transaction message for `signer` (the real one, or a noop signer for a dry run). */
async function usdcTransferMessage({ signer, to, units, blockhash }) {
  const mint = address(USDC_MINT);
  const owner = address(to);
  const [source] = await findAssociatedTokenPda({ owner: signer.address, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  const [destination] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  const instructions = [
    getCreateAssociatedTokenIdempotentInstruction({ payer: signer, ata: destination, owner, mint }),
    getTransferCheckedInstruction({ source, mint, destination, authority: signer, amount: units, decimals: 6 }),
  ];
  return pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
}

/** Build and sign a USDC transfer. Pure apart from the blockhash it is given. `adapter` or `secret`: src/signers/sign.js. */
export async function buildUsdcTransfer({ secret, adapter: given, requestId, to, units, blockhash }) {
  const adapter = await solanaAdapter({ given, secret });
  const from = await adapter.address();
  const message = await usdcTransferMessage({ signer: createNoopSigner(address(from)), to, units, blockhash });
  const tx = await signSolanaTx(adapter, compileTransaction(message), { purpose: "solana_transfer", requestId, expect: { chain: "solana", asset: USDC_MINT, amountUnits: units, recipient: to } });
  return { wire: getBase64EncodedWireTransaction(tx), signature: getSignatureFromTransaction(tx), from, expires_by_height: heightOf(blockhash.lastValidBlockHeight) };
}

/** The same transfer with NO signature at all (a noop signer for the wallet's address): all a dry run ever hands to an RPC. */
export async function unsignedUsdcTransferWire({ owner, to, units, blockhash }) {
  return getBase64EncodedWireTransaction(compileTransaction(await usdcTransferMessage({ signer: createNoopSigner(address(owner)), to, units, blockhash })));
}

/** Same parser as Base (src/amount.js), kept under its old name for callers. */
export const toUnits = usdcUnits;

/**
 * Dry run of a USDC send: recipient checks, then the same build + simulation a
 * real send runs. Nothing is reserved, signed or sent: the RPC simulates the
 * unsigned transaction.
 */
export async function dryRunSendUsdc({ to, amount }, r = rpc()) {
  const units = toUnits(amount);
  await assertWalletRecipient(to, r);
  const { value: blockhash } = await withTimeout(r.getLatestBlockhash({ commitment: "confirmed" }).send());
  // Unsigned: a dry run never lets a signed transaction leave the machine.
  const wire = await unsignedUsdcTransferWire({ owner: activeAddress("svm"), to, units, blockhash });
  const sim = await withTimeout(r.simulateTransaction(wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }).send());
  if (sim.value.err) throw new Error(`simulation failed: ${JSON.stringify(sim.value.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  return { dry_run: true, chain: "solana", usd: unitsToUsd(units), to, simulated: true };
}

/** Send USDC on Solana. Throws Refused when the limits say no; nothing is signed then. `opts` (tests): broadcastAndConfirm's. */
export async function sendUsdc({ to, amount, checkout }, r = rpc(), opts = {}) {
  const units = toUnits(amount);
  const usd = unitsToUsd(units);
  await assertWalletRecipient(to, r);
  // A deposit-address checkout is recorded as kind "checkout" (subtype in `checkout`), not as a send.
  const entry = await reserve(loadPolicy(), { kind: checkout ? "checkout" : "send", ...(checkout ? { checkout } : {}), chain: "solana", asset: "USDC", usd, to });

  let built;
  try {
    const { value: blockhash } = await withTimeout(r.getLatestBlockhash({ commitment: "confirmed" }).send());
    // Simulated BEFORE it is signed: the RPC sees the same transaction without a signature, so one that fails here can never land.
    const wire = await unsignedUsdcTransferWire({ owner: activeAddress("svm"), to, units, blockhash });
    const sim = await withTimeout(r.simulateTransaction(wire, { encoding: "base64", sigVerify: false, commitment: "confirmed" }).send());
    if (sim.value.err) throw new Error(`simulation failed: ${JSON.stringify(sim.value.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    built = await buildUsdcTransfer({ adapter: opts.signer, requestId: requestIdFor(entry), to, units, blockhash });
  } catch (err) {
    if (holdOpen(entry, err)) throw err;
    release(entry, "failed before broadcast; nothing sent", { error: String(err.message) });
    throw err;
  }

  await broadcastAndConfirm(entry, built, r, opts);
  return { tx: built.signature, explorer: explorer(built.signature), usd, to };
}

/**
 * The tail every Solana spend shares, once a transaction is reserved and signed: record the signature, broadcast,
 * poll. From the broadcast on the RPC holds the signed bytes, so nothing here releases the reservation without proof: an RPC's
 * preflight refusal is not proof (it, or whoever pays the fee, can still land the transaction until its blockhash expires), and an
 * onchain error is proof only once final (`proveNow`, src/reconcile.js). Everything else stays counted (Pending, exit 4: do NOT retry).
 * Returns { tx, explorer } once confirmed, with `onConfirmed(signature)`'s fields, which also go on the ledger line.
 */
export async function broadcastAndConfirm(entry, { wire, signature, expires_by_height = null, payer_signature = null, agent_pays_fee = null }, r = rpc(), { sleep = (ms) => new Promise((res) => setTimeout(res, ms)), pollMs = 1500, maxPolls = 40, onConfirmed = async () => ({}) } = {}) {
  const url = explorer(signature);
  const unknown = (message) => new Pending(message, { tx: signature, explorer: url });
  const confirmed = async () => {
    const more = await onConfirmed(signature);
    record({ id: entry.id, status: "confirmed", tx: signature, ...more });
    return { tx: signature, explorer: url, ...more };
  };
  // The last two, for a transaction someone else built (signWithAgent, src/purchase-solana.js): `reconcile` needs them.
  record({ id: entry.id, status: "signed", tx: signature, ...(expires_by_height ? { expires_by_height } : {}), ...(payer_signature ? { payer_signature } : {}), ...(typeof agent_pays_fee === "boolean" ? { agent_pays_fee } : {}) });
  assertNotStoppedBeforeSending(`transaction ${signature}`, { tx: signature, explorer: url });
  let refused = null;
  try {
    await withTimeout(r.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send());
  } catch (err) {
    const msg = `${err.message} ${JSON.stringify(err.context ?? {}, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`;
    if (!/PREFLIGHT_FAILURE|preflight|-32002|Blockhash not found|insufficient (funds|lamports)/i.test(msg)) throw unknown(`broadcast of ${signature} reported an error (${err.message}).`);
    refused = String(err.message);
  }
  // Refused: a few looks only, in case it is in a block all the same.
  for (let i = 0; i < (refused === null ? maxPolls : Math.min(maxPolls, 4)); i++) {
    await sleep(pollMs);
    let s;
    try {
      s = (await withTimeout(r.getSignatureStatuses([signature]).send())).value[0];
    } catch {
      continue; // a flaky status read is not a failed transaction
    }
    if (s?.err) {
      // Final in about 13 s when all is well: `reconcile`'s own judgement is asked for up to 24 s.
      const { proveNow } = await import("./reconcile.js"); // here, not at the top: it imports this file
      const v = await proveNow(entry.id, { polls: 16, pollMs, sleep, ...(ownRpcs.has(r) ? {} : { solana: () => [{ name: "the RPC", r }] }) });
      if (v.status === "failed") throw new Error(`transaction failed onchain: ${url}`);
      if (v.status === "confirmed") return confirmed();
      throw unknown(`the transaction failed onchain (${url}), but that is not final yet as far as the RPC says, so it could still change.`);
    }
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return confirmed();
  }
  if (refused !== null) throw unknown(`the RPC refused ${signature} (${refused}), but it was handed the signed transaction, so that is not proof that it can never land. One RPC can never prove that a payment expired: \`sato-agent reconcile\` needs the answers of two providers for that. ${secondRpcAdvice()}`);
  throw unknown(`${signature} was sent but not confirmed within ${Math.round((maxPolls * pollMs) / 1000)} s.`);
}
