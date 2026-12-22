// Solana mainnet: balances and USDC sends under the limits.
//
// The recipient must be a wallet: a token account or another off-curve address
// is refused, because USDC sent "to" it lands in an account nobody can sign for.
// A send is reserved against the limits first, simulated, and signed here; the
// signature is recorded before broadcast. If the broadcast or the status checks
// fail, the spend stays counted and the command says "do not retry" (Pending).
// The recipient's token account is created if missing (the agent pays that
// rent, about 0.002 SOL, not counted against the USD limits).

import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairSignerFromBytes,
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
  signTransactionMessageWithSigners,
} from "@solana/kit";
import {
  TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
} from "@solana-program/token";
import { loadPolicy } from "./policy.js";
import { record, release, reserve } from "./ledger.js";
import { Pending, Refused, Rejected } from "./errors.js";
import { usdcUnits, unitsToUsd } from "./amount.js";
import { loadWallet, solanaSecret } from "./wallet.js";
import { userAgent } from "./version.js";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
// From @solana-program/token-2022 0.19.0 (TOKEN_2022_PROGRAM_ADDRESS); confirmed
// executable on mainnet 2026-10-09. (v0.1.x had a wrong id here, so token-2022
// token accounts slipped past the recipient check.)
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const LAMPORTS = 1_000_000_000;
export const explorer = (sig) => `https://solscan.io/tx/${sig}`;

export const PUBLIC_SOLANA_RPC = "https://api.mainnet-beta.solana.com";

export function rpc(url = process.env.SATO_AGENT_SOLANA_RPC || PUBLIC_SOLANA_RPC) {
  return createSolanaRpc(url, { headers: { "user-agent": userAgent() } });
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

export async function balances(owner = loadWallet().solana.address, r = rpc()) {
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

/** Build and sign a USDC transfer. Pure apart from the blockhash it is given. */
export async function buildUsdcTransfer({ secret, to, units, blockhash }) {
  const signer = await createKeyPairSignerFromBytes(secret);
  const tx = await signTransactionMessageWithSigners(await usdcTransferMessage({ signer, to, units, blockhash }));
  return { wire: getBase64EncodedWireTransaction(tx), signature: getSignatureFromTransaction(tx), from: signer.address, expires_by_height: heightOf(blockhash.lastValidBlockHeight) };
}

/** The same transfer with NO signature at all (a noop signer for the wallet's address): all a dry run ever hands to an RPC. */
export async function unsignedUsdcTransferWire({ owner, to, units, blockhash }) {
  return getBase64EncodedWireTransaction(compileTransaction(await usdcTransferMessage({ signer: createNoopSigner(address(owner)), to, units, blockhash })));
}

/** Same parser as Base (src/amount.js), kept under its old name for callers. */
export const toUnits = usdcUnits;

/**
 * Dry run of a USDC send: recipient checks, then the same build + simulation a
 * real send runs. Nothing is reserved or sent (the transaction is signed in
 * memory only so the RPC can simulate it, then discarded).
 */
export async function dryRunSendUsdc({ to, amount }, r = rpc()) {
  const units = toUnits(amount);
  await assertWalletRecipient(to, r);
  const { value: blockhash } = await withTimeout(r.getLatestBlockhash({ commitment: "confirmed" }).send());
  // Unsigned: a dry run never lets a signed transaction leave the machine.
  const wire = await unsignedUsdcTransferWire({ owner: loadWallet().solana.address, to, units, blockhash });
  const sim = await withTimeout(r.simulateTransaction(wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }).send());
  if (sim.value.err) throw new Error(`simulation failed: ${JSON.stringify(sim.value.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  return { dry_run: true, chain: "solana", usd: unitsToUsd(units), to, simulated: true };
}

/** Send USDC on Solana. Throws Refused when the limits say no; nothing is signed then. */
export async function sendUsdc({ to, amount, checkout }, r = rpc()) {
  const units = toUnits(amount);
  const usd = unitsToUsd(units);
  await assertWalletRecipient(to, r);
  // A deposit-address checkout is recorded as kind "checkout" (subtype in `checkout`), not as a send.
  const entry = await reserve(loadPolicy(), { kind: checkout ? "checkout" : "send", ...(checkout ? { checkout } : {}), chain: "solana", asset: "USDC", usd, to });

  let built;
  try {
    const { value: blockhash } = await withTimeout(r.getLatestBlockhash({ commitment: "confirmed" }).send());
    built = await buildUsdcTransfer({ secret: solanaSecret(), to, units, blockhash });
    const sim = await withTimeout(r.simulateTransaction(built.wire, { encoding: "base64", commitment: "confirmed" }).send());
    if (sim.value.err) throw new Error(`simulation failed: ${JSON.stringify(sim.value.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  } catch (err) {
    release(entry, "failed before broadcast; nothing sent", { error: String(err.message) });
    throw err;
  }

  await broadcastAndConfirm(entry, built, r);
  return { tx: built.signature, explorer: explorer(built.signature), usd, to };
}

/**
 * The tail every Solana spend shares, once a transaction is reserved and signed: record the signature, broadcast,
 * poll. A preflight refusal releases the reservation (it never went out); anything unclear stays counted (Pending,
 * exit 4: do NOT retry). Returns { tx, explorer } once confirmed.
 */
export async function broadcastAndConfirm(entry, { wire, signature, expires_by_height = null, payer_signature = null, agent_pays_fee = null }, r = rpc(), { sleep = (ms) => new Promise((res) => setTimeout(res, ms)), pollMs = 1500, maxPolls = 40 } = {}) {
  // The last two, for a transaction someone else built (signWithAgent, src/purchase-solana.js): `reconcile` needs them.
  record({ id: entry.id, status: "signed", tx: signature, ...(expires_by_height ? { expires_by_height } : {}), ...(payer_signature ? { payer_signature } : {}), ...(typeof agent_pays_fee === "boolean" ? { agent_pays_fee } : {}) });
  try {
    await withTimeout(r.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send());
  } catch (err) {
    // The RPC's own preflight refusing it means it was never forwarded: release.
    // Anything else (a timeout, a dropped connection) may have gone out: Pending.
    const msg = `${err.message} ${JSON.stringify(err.context ?? {}, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`;
    if (/PREFLIGHT_FAILURE|preflight|-32002|Blockhash not found|insufficient (funds|lamports)/i.test(msg)) {
      release(entry, "rejected by the RPC preflight; never sent", { tx: signature, error: String(err.message) });
      throw new Rejected(`the RPC refused ${signature}: ${err.message}`);
    }
    throw new Pending(`broadcast of ${signature} reported an error (${err.message}).`, { tx: signature, explorer: explorer(signature) });
  }
  for (let i = 0; i < maxPolls; i++) {
    await sleep(pollMs);
    let s;
    try {
      s = (await withTimeout(r.getSignatureStatuses([signature]).send())).value[0];
    } catch {
      continue; // a flaky status read is not a failed transaction
    }
    if (s?.err) {
      release(entry, "transaction failed onchain", { tx: signature });
      throw new Error(`transaction failed onchain: ${explorer(signature)}`);
    }
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) {
      record({ id: entry.id, status: "confirmed", tx: signature });
      return { tx: signature, explorer: explorer(signature) };
    }
  }
  throw new Pending(`${signature} was sent but not confirmed within ${Math.round((maxPolls * pollMs) / 1000)} s.`, { tx: signature, explorer: explorer(signature) });
}
