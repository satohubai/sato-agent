// `sell resolve`: for a sale whose settlement is unknown, look on the chain for the buyer's payment to the payee. It reads only:
// nothing is signed, sent or asked of a facilitator (x402 has no call that asks how a settlement went, and asking it to settle
// again would ask it to move money). "not_settled" is said only when the payment can no longer happen; every doubt stays unknown.

import { address, createSolanaRpc, signature } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda } from "@solana-program/token";
import { createPublicClient, getAddress, parseAbiItem, parseEventLogs } from "viem";
import { evmChain, isEvm, labelOf } from "../chains.js";
import { chainTransport } from "../rpc.js";
import { clean } from "../text.js";
import { userAgent } from "../version.js";
import { solanaKey, solanaMessage } from "./payment.js";

const RPC_TIMEOUT_MS = 20_000;
/** How long after the sale a transaction is looked for, in blocks and in chunks small enough for a public endpoint. */
const LOG_CHUNK = 1_000n;
const MAX_CHUNKS = 60;
/** Solana mainnet's genesis hash and its public endpoint (src/solana.js holds the same, and can also sign, so is not loaded here). */
const SOLANA_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const PUBLIC_SOLANA_RPC = "https://api.mainnet-beta.solana.com";
const HISTORY_PAGE = 1000;
const MAX_PAGES = 5;
const MAX_OPENED = 100;
/** A blockhash lives about a minute and a half; well past that, "not valid" cannot mean "not yet known". */
const BLOCKHASH_AGE_MS = 180_000;

const events = [
  parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"),
  parseAbiItem("event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)"),
  parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)"),
];
const AUTHORIZATION_STATE = [{ type: "function", name: "authorizationState", stateMutability: "view", inputs: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }], outputs: [{ name: "", type: "bool" }] }];

const settled = (tx, reason) => ({ outcome: "settled", tx, reason });
const notSettled = (reason) => ({ outcome: "not_settled", tx: null, reason });
const unknown = (reason) => ({ outcome: "unknown", tx: null, reason });

const lc = (v) => String(v).toLowerCase();
const isHash = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);

// ---- EVM --------------------------------------------------------------------------------------------------------------------------

/**
 * What one transaction did for this sale: "paid" (the token used this authorization and transferred the price to the payee right
 * after, as USDC does), "cancelled", "other" (this authorization was used and paid something else), or null (nothing of it).
 */
function judgeReceipt(receipt, sale) {
  if (receipt?.status !== "success") return null;
  const logs = parseEventLogs({ abi: events, logs: receipt.logs.filter((l) => lc(l.address) === lc(sale.token)) });
  const ours = (l) => lc(l.args.authorizer) === lc(sale.payer) && lc(l.args.nonce) === lc(sale.nonce);
  if (logs.some((l) => l.eventName === "AuthorizationCanceled" && ours(l))) return "cancelled";
  const used = logs.find((l) => l.eventName === "AuthorizationUsed" && ours(l));
  if (!used) return null;
  const pays = (l) => l.eventName === "Transfer" && lc(l.args.from) === lc(sale.payer) && lc(l.args.to) === lc(sale.pay_to) && l.args.value === BigInt(sale.amount_atomic);
  if (logs.some((l) => l.logIndex === used.logIndex + 1 && pays(l))) return "paid";
  return logs.some(pays) ? null : "other";
}

/** The first block at or after `time` (seconds), by bisection; the newest block when none is. */
async function blockAt(client, time, latest) {
  let low = 0n;
  let high = latest.number;
  while (low < high) {
    const mid = (low + high) / 2n;
    const b = await client.getBlock({ blockNumber: mid });
    if (b.timestamp < time) low = mid + 1n;
    else high = mid;
  }
  return low;
}

async function findUse(client, sale, latest) {
  const from = await blockAt(client, BigInt(Math.floor(Date.parse(sale.ts) / 1000) - 60), latest);
  const to = await blockAt(client, BigInt(sale.valid_before), latest);
  for (let i = 0n, start = from; i < BigInt(MAX_CHUNKS) && start <= to; i++, start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n < to ? start + LOG_CHUNK - 1n : to;
    for (const event of events.slice(0, 2)) {
      const [log] = await client.getLogs({ address: getAddress(sale.token), event, args: { authorizer: getAddress(sale.payer), nonce: sale.nonce }, fromBlock: start, toBlock: end });
      if (log) return log.transactionHash;
    }
  }
  return null;
}

async function resolveEvm(sale, client) {
  if (!sale.nonce || !sale.payer || !sale.pay_to || !sale.token || !Number.isSafeInteger(sale.valid_before)) return unknown("the ledger does not hold what is needed to find this payment on the chain");
  const receiptOf = (hash) => client.getTransactionReceipt({ hash }).catch(() => null);
  const where = labelOf(sale.chain);
  const found = (tx, verdict) => {
    if (verdict === "paid") return settled(tx, `the chain shows the payment to the payee on ${where}`);
    if (verdict === "cancelled") return notSettled("the buyer cancelled the authorization, so this payment can no longer happen");
    if (verdict === "other") return notSettled("the authorization was used by a transaction that did not make this payment, so this payment can no longer happen");
    return null;
  };

  // The transaction the facilitator named, if it named one, before any search.
  if (isHash(sale.tx)) {
    const named = found(sale.tx, judgeReceipt(await receiptOf(sale.tx), sale));
    if (named) return named;
  }
  const finalized = await client.getBlock({ blockTag: "finalized" });
  const latest = await client.getBlock({ blockTag: "latest" });
  if (latest.number < finalized.number) return unknown("the RPC's latest block is older than its finalized one; run this again");
  const used = await client.readContract({ address: getAddress(sale.token), abi: AUTHORIZATION_STATE, functionName: "authorizationState", args: [getAddress(sale.payer), sale.nonce], blockNumber: latest.number });
  if (used === false) {
    if (finalized.timestamp >= BigInt(sale.valid_before)) return notSettled(`the authorization was never used and has expired (${where}'s finalized block time is past it)`);
    return unknown(`the authorization has not been used, but it can still be until ${new Date(sale.valid_before * 1000).toISOString()}; run this again later`);
  }
  if (used !== true) return unknown("the token contract did not say whether the authorization was used");
  const tx = await findUse(client, sale, latest);
  const verdict = tx ? found(tx, judgeReceipt(await receiptOf(tx), sale)) : null;
  return verdict ?? unknown(`the token contract shows the authorization was used, but the transaction that paid was not found in the blocks searched. Look at ${sale.payer}'s transfers on ${where}`);
}

// ---- Solana -----------------------------------------------------------------------------------------------------------------------

/** "paid" or "failed" when this transaction carries the sale's own message, else null. */
function judgeTransaction(got, sale) {
  const read = got ? solanaMessage(got.transaction[0]) : null;
  if (!read || solanaKey(sale.network, read.bytes) !== sale.key) return null;
  return got.meta && got.meta.err === null ? "paid" : "failed";
}

async function resolveSolana(sale, rpc, now) {
  if (!sale.key || !sale.pay_to || !sale.token) return unknown("the ledger does not hold what is needed to find this payment on the chain");
  if ((await rpc.getGenesisHash().send()) !== SOLANA_GENESIS) return unknown("the Solana RPC is not on mainnet; check SATO_AGENT_SOLANA_RPC");
  const open = (sig) => rpc.getTransaction(signature(sig), { encoding: "base64", commitment: "finalized", maxSupportedTransactionVersion: 0 }).send();
  const found = (sig, verdict) => {
    if (verdict === "paid") return settled(sig, "the chain shows the payment to the payee on Solana");
    return notSettled("the payment's transaction is on the chain and failed, so no money moved and it cannot run again");
  };

  if (sale.tx && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(sale.tx)) {
    const verdict = judgeTransaction(await open(sale.tx), sale);
    if (verdict) return found(sale.tx, verdict);
  }
  // Read before the history: once a blockhash is past at "finalized", every transaction that used it and landed is in the history.
  const expired = sale.blockhash && now - Date.parse(sale.ts) > BLOCKHASH_AGE_MS && !(await rpc.isBlockhashValid(sale.blockhash, { commitment: "finalized" }).send()).value;
  const [account] = await findAssociatedTokenPda({ owner: address(sale.pay_to), mint: address(sale.token), tokenProgram: TOKEN_PROGRAM_ADDRESS });
  const since = Math.floor(Date.parse(sale.ts) / 1000) - 120;
  const candidates = [];
  let before;
  let whole = false; // the history was read back to before the sale
  for (let page = 0; page < MAX_PAGES && !whole; page++) {
    const rows = await rpc.getSignaturesForAddress(account, { limit: HISTORY_PAGE, commitment: "finalized", ...(before ? { before } : {}) }).send();
    for (const row of rows) {
      const at = Number(row.blockTime ?? 0);
      if (at && at < since) whole = true;
      else if (!at || at <= since + 900) candidates.push(row.signature);
    }
    if (rows.length < HISTORY_PAGE) whole = true;
    else before = rows.at(-1).signature;
  }
  for (const sig of candidates.slice(-MAX_OPENED)) {
    const got = await open(sig);
    if (!got) whole = false;
    const verdict = judgeTransaction(got, sale);
    if (verdict) return found(sig, verdict);
  }
  if (!expired) return unknown("the payment was not found in the payee's token account, and it may still be able to land; run this again in a few minutes");
  if (!whole || candidates.length > MAX_OPENED) return unknown("the payee's token account has more history than was read, so the payment could not be ruled out");
  return notSettled("the payment's blockhash has expired and no transaction of it is in the payee's token account history, so it can no longer happen");
}

// -----------------------------------------------------------------------------------------------------------------------------------

/** { outcome: "settled" | "not_settled" | "unknown", tx, reason }. An RPC that cannot be read is "unknown". */
export async function lookOnChain(sale, { now = Date.now(), evmClient, solanaRpc, env = process.env } = {}) {
  try {
    if (isEvm(sale.chain)) {
      const client = evmClient ?? createPublicClient({ transport: chainTransport(sale.chain) });
      const id = await client.getChainId();
      if (id !== evmChain(sale.chain).chainId) return unknown(`the RPC for ${labelOf(sale.chain)} is on another network`);
      return await resolveEvm(sale, client);
    }
    const rpc = solanaRpc ?? createSolanaRpc(env.SATO_AGENT_SOLANA_RPC || PUBLIC_SOLANA_RPC, { headers: { "user-agent": userAgent() } });
    const timed = new Proxy(rpc, { get: (target, name) => (...args) => ({ send: () => target[name](...args).send({ abortSignal: AbortSignal.timeout(RPC_TIMEOUT_MS) }) }) });
    return await resolveSolana(sale, timed, now);
  } catch (err) {
    return unknown(`the chain could not be read (${clean(err?.shortMessage ?? err?.message, 200)})`);
  }
}
