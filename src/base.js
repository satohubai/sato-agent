// EVM chains (Base today; the registry in src/chains.js decides which): balances, stablecoin
// sends under the limits, and ERC-8004 self-registration. The file keeps its v0.3 name because
// Base was the only EVM chain; every function takes the chain KEY (default "base") and reads
// its facts from the registry.
//
// A send is reserved against the limits first, simulated, then signed HERE and
// its hash recorded before it is broadcast. If the broadcast is refused or
// fails, or the receipt wait does, the spend stays counted and the command
// says "do not retry" (Pending): the node was handed the signed bytes. Only
// proof takes it back out of the total (`sendFailed`, `revertFailed`).

import { randomUUID } from "node:crypto";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  isAddress,
  keccak256,
  parseEventLogs,
} from "viem";
import { usdcUnits, unitsToUsd } from "./amount.js";
import { DEFAULT_EVM_CHAIN, defaultStable, evmChain, explorerTx, lockName, stableBySymbol } from "./chains.js";
import { assertEstimateUnderCap, assertPreparedUnderCap, gasEstimate } from "./gas.js";
import { chainTransport, repeatSend } from "./rpc.js";
import { CHAINS_USAGE, allowedChains, evmChainFor, loadPolicy } from "./policy.js";
import { entries, record, release, reserve } from "./ledger.js";
import { requestIdFor } from "./jobs.js";
import { outbidOwnApproval, queueFields } from "./outbid.js";
import { Pending, PlainError, Refused, afterSigning, unknownOutcome } from "./errors.js";
import { SignerAwaiting, SignerUnknown, clientAccount, holdOpen, signAccountTyped, signEvmTx } from "./signers/sign.js";
import { requireModules } from "./grants.js";
import { passportNotes, passportUrl, resolveForRegister, savePassport, savedPassport, undecidedPassport, withPassportService } from "./passport.js";
import { AGENT_WALLET_DEADLINE_S, PASSPORT_METADATA_KEY, agentWalletTypedData, builderCodeFromEnv, passportMetadata, registryPassportAbi, setAgentWalletData, withBuilderSuffix } from "./passport-onchain.js";
import { assertNotStoppedBeforeSending, stopRefusals } from "./stop.js";
import { withLock } from "./store.js";
import { clean, shellWord } from "./text.js";
import { activeAddress } from "./wallet.js";

// Kept under their v0.3 names for callers and tests pinned to Base; the values live in src/chains.js.
export const USDC_BASE = evmChain("base").stables.USDC.address;
export const IDENTITY_REGISTRY = evmChain("base").erc8004Registry;
// (Where the code says "no chain given", it means DEFAULT_EVM_CHAIN: Base, as in every v0.3 command.)

export const identityRegistryAbi = [
  { type: "function", name: "register", stateMutability: "nonpayable", inputs: [{ name: "agentURI", type: "string" }], outputs: [{ name: "agentId", type: "uint256" }] },
  { type: "function", name: "setAgentURI", stateMutability: "nonpayable", inputs: [{ name: "agentId", type: "uint256" }, { name: "newURI", type: "string" }], outputs: [] },
  { type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ name: "", type: "address" }] },
  { type: "event", name: "Registered", inputs: [{ name: "agentId", type: "uint256", indexed: true }, { name: "agentURI", type: "string", indexed: false }, { name: "owner", type: "address", indexed: true }] },
  // register(string, (string,bytes)[]), getAgentWallet, getMetadata, setAgentWallet: the Sato Passport tag and the payment wallet (src/passport-onchain.js).
  ...registryPassportAbi,
];

const explorer = (chain, hash) => explorerTx(chain, hash);

// The chain's endpoints, in order, moving on when one turns a call away (src/rpc.js): the owner's own, else the registry's list.
const transport = (chain, opts) => chainTransport(chain, opts);

/**
 * Viem clients for an EVM chain. `chainKey` rides on the object so the helpers below know which chain they are on. The account here
 * is the wallet's address: it signs nothing by itself (clientAccount). `signAndSend` signs through the signer adapter.
 */
/** `identity`: the kit's own key whichever wallet is chosen, for what proves the kit's identity (ERC-8004). */
export function clients(account, chain = DEFAULT_EVM_CHAIN, { identity = false } = {}) {
  const t = transport(chain);
  const viem = evmChain(chain).viem;
  const own = clientAccount(account, { own: identity });
  return {
    account: own,
    chainKey: chain,
    pub: createPublicClient({ chain: viem, transport: t }),
    wallet: createWalletClient({ account: own, chain: viem, transport: t }),
    repeat: (serializedTransaction) => repeatSend(chain, serializedTransaction),
  };
}

/** A client that can only read a chain. It has no account, so making it opens no wallet (`clients` loads the agent's key). `opts`: src/rpc.js. */
export const reader = (chain = DEFAULT_EVM_CHAIN, opts) => ({ account: null, chainKey: chain, pub: createPublicClient({ chain: evmChain(chain).viem, transport: transport(chain, opts) }) });

/**
 * The wallet's balances on a chain: { address, <native symbol lower case>: "…", <stable symbol lower case>: "…" … }.
 * On Base that is { address, eth, usdc }, the shape v0.3 printed.
 */
export async function balances(addr = activeAddress("evm"), chain = DEFAULT_EVM_CHAIN) {
  const c = evmChain(chain);
  const pub = createPublicClient({ chain: c.viem, transport: transport(chain) });
  const stables = Object.values(c.stables);
  const [native, ...tokens] = await Promise.all([
    pub.getBalance({ address: addr }),
    ...stables.map((s) => pub.readContract({ address: s.address, abi: erc20Abi, functionName: "balanceOf", args: [addr] })),
  ]);
  return {
    address: addr,
    [c.native.symbol.toLowerCase()]: formatUnits(native, c.native.decimals),
    ...Object.fromEntries(stables.map((s, i) => [s.symbol.toLowerCase(), formatUnits(tokens[i], s.decimals)])),
  };
}

/**
 * Before anything is signed: does the wallet hold the most this transaction can cost (its value and its whole gas limit at its highest
 * fee)? A node refuses it otherwise, after it was handed the signed bytes. A balance that cannot be read stops nothing. On a rollup the
 * fee for its data comes on top and is not in this sum (the owner's fee cap does count it: src/gas.js).
 */
async function assertFeeCovered(c, { gas, maxFeePerGas, gasPrice, value = 0n }, chain) {
  const price = maxFeePerGas ?? gasPrice;
  if (typeof gas !== "bigint" || typeof price !== "bigint") return;
  const most = BigInt(value) + gas * price;
  let has;
  try {
    has = await c.pub.getBalance({ address: c.account.address });
  } catch {
    return;
  }
  if (typeof has !== "bigint" || has >= most) return;
  const { native, label } = evmChain(chain);
  throw new Error(`not enough ${native.symbol} on ${label}: this transaction can cost up to ${formatUnits(most, native.decimals)} ${native.symbol} with its network fee, and the wallet has ${formatUnits(has, native.decimals)}; nothing was signed`);
}

/**
 * A spend whose signAndSend threw `err`: the error the command ends with. Not Pending = the signed bytes never left this process, so the
 * spend is given back. After a refusal, or with another transaction in its place, the chain may already hold the proof that it can never
 * land: `reconcile`'s own judgement (src/reconcile.js) is asked, for a few seconds at most. Without that proof it stays `signed` and Pending.
 * The chain can also answer that it went through after all: then there is no error, and the receipt is returned for the caller to go on with
 * as with any other. So: throws, or returns the receipt of a transaction that succeeded.
 */
export async function sendFailed(entry, err, c) {
  if (holdOpen(entry, err)) throw err; // still open at an outside signer: it stays counted
  if (!(err instanceof Pending)) {
    release(entry, "failed before broadcast", { error: String(err.shortMessage || err.message) });
    throw err;
  }
  const { refused, replaced_by, tx_nonce } = err.details;
  if (replaced_by) {
    try {
      record({ id: entry.id, replaced_by, tx_nonce });
    } catch {
      throw err; // the ledger could not be written; that is no proof about the transaction, so the outcome stays unknown (Pending)
    }
  }
  if (!refused && !replaced_by) throw err;
  const v = await proofNow(entry, c);
  if (v.receipt) return v.receipt;
  throw v.status === "failed" ? new Error(v.reason) : err;
}

/** The same for a receipt that says "reverted": proof only once its block is final, because a reorganised chain can still land it. */
export async function revertFailed(entry, receipt, c, { chain, what = "transaction" }) {
  const url = explorer(chain, receipt.transactionHash);
  const v = await proofNow(entry, c);
  if (v.receipt) return v.receipt;
  if (v.status === "failed") throw new Error(`${what} reverted: ${url}`);
  throw new Pending(`${what} reverted (${url}), but that is not final yet as far as the RPC says, so it could still change.`, { tx: receipt.transactionHash, explorer: url, reverted: true });
}

/**
 * What is left of an approval once the spend that used it is in `block`. `read(block)` reads the allowance as of that block: a public RPC
 * can still answer from a node that has not seen it, and "the latest" there is the amount from before the spend (most likely why a reset
 * went out for nothing after a real sale on Optimism). Asked for the block by number, such a node says that it does not have it, so any
 * answer is the right one and an error is asked again, for about 8 s. The last try takes the latest, for an RPC that will not read by
 * number. `onWait` is called once, before the first wait. Throws when nothing answered.
 */
export async function allowanceLeft(read, c, { block, onWait } = {}) {
  const pause = c.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (let i = 1; ; i++) {
    try {
      return BigInt(await read(i < 5 ? block : undefined));
    } catch (err) {
      if (i === 5) throw err;
      if (i === 1) onWait?.();
      await pause(2_000);
    }
  }
}

/** `reconcile`'s verdict on this one spend, asked again for about 12 s only while its block is seconds from final. */
async function proofNow(entry, c) {
  const { proveNow } = await import("./reconcile.js"); // here, not at the top: it imports this file's users
  return proveNow(entry.id, { evm: () => c.pub, polls: 6, pollMs: 2_000, ...(c.sleep ? { sleep: c.sleep } : {}) });
}

// A node's words for "I will not take this transaction". They are NOT proof that it can never land: the node was handed the signed bytes,
// "nonce too low" is also the answer when this very transaction has landed, and an underpriced one can be taken by another node later.
const REFUSAL = /insufficient funds|nonce too low|nonce has already been used|replacement transaction underpriced|intrinsic gas too low|exceeds block gas limit|invalid sender|already known/i;

/** How long an accepted transaction may be in no block before it is handed to the chain's other nodes as well. */
const REPEAT_AFTER_MS = 20_000;

/** What the node said, for the owner: viem labels most refusals "Missing or invalid parameters" and keeps the node's own words apart. */
function nodeWords(err) {
  const said = typeof err?.code === "number" && typeof err.details === "string" ? clean(err.details.split("\n")[0], 160) : "";
  return said || clean(err?.shortMessage || err?.message, 400);
}

/**
 * The client must be for the chain the transaction is for. A client carries its chain's key (`clients(account, chain)`); one with
 * none is Base's, as in v0.3. A mismatch is a programming error that would sign for one chain and broadcast on another, so it stops
 * before anything is signed.
 */
export function assertClientChain(c, chain, doing = "use") {
  const has = c?.chainKey ?? DEFAULT_EVM_CHAIN;
  if (has !== chain) throw new Error(`refusing to ${doing} for ${chain} with a client for ${has}: nothing was signed`);
}

/**
 * Sign locally, record the hash, broadcast, wait. Returns the receipt.
 * Nonce assignment through broadcast is serialized by a lock, so two commands
 * never sign with the same nonce. Once the signed bytes were handed to an RPC, every failure is Pending
 * (kept counted), a refusal and a replaced nonce too: `details.refused` or `details.replaced_by` says so, and the
 * caller's `sendFailed` looks for proof. Any other error means they never left this process.
 * `needs`: the modules this signature needs (src/modules.js), asked for again right before it, for a caller that reserves nothing.
 * `gasFloor`: with no `gas` given, the node still estimates the transaction (one that would revert is not signed), and the limit signed
 * is the larger of the two. A node's estimate is only just enough at that moment: a swap that needs a little more a block later runs out
 * of gas and reverts (seen live, in a sale of ETH on Optimism).
 */
export async function signAndSend(c, { to, data, value = 0n, gas, gasFloor, nonce }, onSigned, { counted = true, chain: chainOpt, needs = [], purpose, expect, requestId, signer } = {}) {
  const chain = chainOpt ?? c.chainKey ?? DEFAULT_EVM_CHAIN;
  assertClientChain(c, chain, "sign");
  const viem = evmChain(chain).viem;
  const { hash, sentNonce, refused, bytes } = await withLock(
    async () => {
      // `nonce` (and `gas`) can be given when the caller already knows them: right after
      // a transaction lands, a public RPC can still answer from a node that has not seen it.
      const prepared = await c.wallet.prepareTransactionRequest({
        account: c.account,
        to,
        data,
        value: BigInt(value),
        ...(gas ? { gas: BigInt(gas) } : {}),
        ...(nonce !== undefined ? { nonce: Number(nonce) } : {}),
        chain: viem,
      });
      if (!gas && gasFloor && !(prepared.gas >= BigInt(gasFloor))) prepared.gas = BigInt(gasFloor);
      // An approval of ours that never got into a block can still hold this nonce at a node: bid above it (src/outbid.js).
      outbidOwnApproval(prepared, entries(), { chain, wallet: c.account.address });
      await assertFeeCovered(c, prepared, chain);
      // The owner's optional cap on one transaction's network fee (src/gas.js): refused here, before anything is signed.
      await assertPreparedUnderCap({ chain, prepared, c, purpose, expect, requestId });
      await requireModules(needs);
      // `purpose` and `expect` say what this transaction is for; the signer refuses one that does anything else, or that names no
      // purpose, and looks at the owner's stop itself just before it signs.
      const signedTx = await signEvmTx(c, prepared, { signer, chainId: viem.id, purpose, expect: { chain, ...expect }, requestId, counted });
      const h = keccak256(signedTx);
      // The nonce goes on the ledger line next to the hash: `reconcile` needs it to prove that another transaction took its place. The
      // fees go with it: if this one is never put in a block, the next transaction with its nonce has to bid higher.
      onSigned?.(h, queueFields(prepared));
      assertNotStoppedBeforeSending(`transaction ${h}`, { tx: h, explorer: explorer(chain, h), counted });
      let words = null;
      try {
        await c.pub.sendRawTransaction({ serializedTransaction: signedTx });
      } catch (err) {
        const msg = `${err.shortMessage || ""} ${err.details || ""} ${err.message || ""}`;
        words = nodeWords(err);
        if (!REFUSAL.test(msg)) throw new Pending(`broadcast of ${h} reported an error (${words}).`, { tx: h, explorer: explorer(chain, h), counted });
      }
      return { hash: h, sentNonce: prepared.nonce, refused: words, bytes: signedTx };
    },
    { name: lockName(chain, "nonce"), waitMs: 60_000 },
  );
  const unknown = (message, more = {}) => new Pending(message, { tx: hash, explorer: explorer(chain, hash), counted, ...more });
  const same = (r) => typeof r?.transactionHash === "string" && r.transactionHash.toLowerCase() === hash.toLowerCase();
  // Wait up to two minutes in all. viem gives up on the first receipt lookup that errors, and on public endpoints a whole round can
  // fail at once (rate limits, an endpoint calling a lookup "Invalid parameters": Polygon, 2026-10-15), so an RPC error is waited out
  // and asked again until the deadline. A timeout, or anything that is not an RPC error, ends the wait as Pending. Reading never signs.
  let receipt = null;
  const deadline = Date.now() + 120_000;
  const pause = c.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  // Refused: it may have landed all the same (that is what "nonce too low" says of a transaction that is already in a block). Look for
  // its own receipt for about 6 s; found, it is an ordinary transaction from here on.
  for (let i = 0; refused !== null && !receipt; i++) {
    if (i === 3) throw unknown(`the node refused ${hash} (${refused}), but it was handed the signed transaction, so that is not proof that it can never land.`, { refused: true });
    await pause(2_000);
    try {
      const r = await c.pub.getTransactionReceipt({ hash });
      if (same(r)) receipt = r;
    } catch {
      // no receipt, or no answer
    }
  }
  // Accepted and still in no block after a while: the node may be keeping it to itself, so the same signed bytes go to the chain's
  // other nodes too, once (`repeatSend`). It is the same transaction, and it can only land once.
  let repeatAt = refused === null && c.repeat ? Date.now() + REPEAT_AFTER_MS : null;
  while (!receipt) {
    if (repeatAt !== null && Date.now() >= repeatAt) {
      repeatAt = null;
      if (!stopRefusals().length) await c.repeat(bytes).catch(() => {}); // a stop that came in meanwhile holds: nothing more is sent
    }
    try {
      receipt = await c.pub.waitForTransactionReceipt({ hash, timeout: Math.max(1_000, (repeatAt ?? deadline) - Date.now()) });
      if (!receipt) throw new Error("the RPC's answer could not be read");
    } catch (err) {
      const timedOut = err?.name === "WaitForTransactionReceiptTimeoutError";
      if (timedOut && repeatAt !== null) {
        repeatAt = Date.now(); // the short wait is over, not the whole one
        continue;
      }
      const rpcError = typeof (err?.code ?? err?.cause?.code) === "number" || /Rpc|Http|BlockNotFound|TransactionNotFound|^TimeoutError$/.test(err?.name ?? "");
      if (timedOut || !rpcError || Date.now() > deadline - 3_000) {
        throw new Pending(`no receipt for ${hash} yet (${err.shortMessage || err.message}).`, { tx: hash, explorer: explorer(chain, hash), counted });
      }
      await pause(3_000);
    }
  }
  if (!same(receipt)) {
    const other = receipt.transactionHash;
    if (!/^0x[0-9a-fA-F]{64}$/.test(other ?? "")) throw unknown(`the RPC's receipt for ${hash} could not be read.`);
    throw unknown(`${hash} was replaced by ${other} (its nonce was used by another transaction), but that one is not final yet as far as the RPC says, so ${hash} is not ruled out.`, { replaced_by: other, tx_nonce: sentNonce });
  }
  // The nonce this transaction used, so a follow-up can take the next one without asking the RPC.
  return Object.assign(receipt, { sentNonce });
}

/** The stable a send names (by symbol), or the chain's default. */
function stableFor(chain, symbol) {
  const s = symbol === undefined ? defaultStable(chain) : stableBySymbol(chain, symbol);
  if (!s) throw new Error(`${symbol} is not a stablecoin this kit sends on ${evmChain(chain).label}`);
  return s;
}

/**
 * Send a stablecoin (the chain's default stable unless `symbol` names another) on an EVM chain.
 * Throws Refused when the limits say no; nothing is signed then.
 */
export async function sendStable({ to, amount, checkout, chain = DEFAULT_EVM_CHAIN, symbol, signer }, c = clients(undefined, chain)) {
  const label = evmChain(chain).label;
  const stable = stableFor(chain, symbol);
  if (!isAddress(to)) throw new Error(`not a ${label} address: ${to}`);
  const units = usdcUnits(amount, stable.decimals, stable.symbol); // never rounded: more decimals than the token has is refused
  const usd = unitsToUsd(units, stable.decimals);
  // A checkout (a payment link or a deposit address) is the same transfer, recorded as what it is: kind "checkout" with
  // its subtype, so `status` and `history` show a purchase, not a send. It counts against the limits the same way.
  const entry = await reserve(loadPolicy(), { kind: checkout ? "checkout" : "send", ...(checkout ? { checkout } : {}), chain, asset: stable.symbol, usd, to });

  const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, units] });
  try {
    await c.pub.simulateContract({ account: c.account, address: stable.address, abi: erc20Abi, functionName: "transfer", args: [to, units] });
  } catch (err) {
    release(entry, "simulation failed; nothing signed", { error: String(err.shortMessage || err.message) });
    throw err;
  }
  let receipt;
  try {
    receipt = await signAndSend(c, { to: stable.address, data }, (hash, at) => record({ id: entry.id, status: "signed", tx: hash, ...at }), { chain, signer, requestId: requestIdFor(entry), purpose: "evm_transfer", expect: { asset: stable.address, amountUnits: units, recipient: to } });
  } catch (err) {
    receipt = await sendFailed(entry, err, c);
  }
  if (receipt.status !== "success") receipt = await revertFailed(entry, receipt, c, { chain });
  record({ id: entry.id, status: "confirmed", tx: receipt.transactionHash });
  return { tx: receipt.transactionHash, explorer: explorer(chain, receipt.transactionHash), usd, to };
}

/** Send USDC on Base (the v0.3 entry point; `chain` / `symbol` select another stable or chain). */
export const sendUsdc = (args, c) => sendStable({ symbol: "USDC", ...args }, c ?? clients(undefined, args.chain ?? DEFAULT_EVM_CHAIN));

/**
 * Dry run of a stablecoin send: the same simulation a real send runs, nothing
 * reserved, signed or sent. Throws with the simulation's reason if it would fail.
 */
export async function dryRunSendStable({ to, amount, chain = DEFAULT_EVM_CHAIN, symbol }, c = clients(undefined, chain)) {
  const stable = stableFor(chain, symbol);
  if (!isAddress(to)) throw new Error(`not a ${evmChain(chain).label} address: ${to}`);
  const units = usdcUnits(amount, stable.decimals, stable.symbol);
  await c.pub.simulateContract({ account: c.account, address: stable.address, abi: erc20Abi, functionName: "transfer", args: [to, units] });
  // What the transfer's network fee can come to; unknown when it cannot be read. Over the owner's cap, the dry run refuses like the send.
  let gas;
  let maxFeePerGas;
  try {
    gas = await c.pub.estimateContractGas({ account: c.account, address: stable.address, abi: erc20Abi, functionName: "transfer", args: [to, units] });
    const fees = await c.pub.estimateFeesPerGas();
    maxFeePerGas = fees.maxFeePerGas ?? fees.gasPrice;
  } catch {
    // unknown
  }
  const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, units] });
  const gas_estimate = await gasEstimate({ chain, gas, maxFeePerGas, c, tx: { to: stable.address, data, value: 0n } });
  assertEstimateUnderCap(gas_estimate, chain);
  return { dry_run: true, chain, usd: unitsToUsd(units, stable.decimals), to, simulated: true, gas_estimate };
}

export const dryRunSendUsdc = (args, c) => dryRunSendStable({ symbol: "USDC", ...args }, c ?? clients(undefined, args.chain ?? DEFAULT_EVM_CHAIN));

/**
 * The ERC-8004 registration file, as a data: URI stored fully onchain.
 * `passport` (a Sato Passport id, sato:agt:...) adds one entry to `services` that links this registration to that passport:
 * the agent's own declaration, never checked against Sato Hub here. An invalid id throws before anything is built; with no
 * passport the file is exactly what it was before the option existed.
 */
export function registrationUri({ agentId, name, description, image = "", services = [], x402Support = false, chain = DEFAULT_EVM_CHAIN, passport }) {
  const c = evmChain(chain);
  const card = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name,
    description,
    image,
    services: withPassportService(services, passport),
    // In ERC-8004 this advertises that the agent ACCEPTS x402 for its services.
    // An agent that only pays must not claim it.
    x402Support: Boolean(x402Support),
    active: true,
    registrations: agentId === undefined ? [] : [{ agentId: Number(agentId), agentRegistry: `${c.caip2}:${c.erc8004Registry}` }],
  };
  return `data:application/json;base64,${Buffer.from(JSON.stringify(card)).toString("base64")}`;
}

/** Agent ids this wallet already registered on `chain`, and registrations sent but never confirmed, from the ledger. */
export function registeredIds(chain = DEFAULT_EVM_CHAIN) {
  // A row with no chain is one of v0.1's: written before there was a second EVM chain.
  const rows = entries().filter((e) => (e.chain ?? DEFAULT_EVM_CHAIN) === chain);
  const done = rows.filter((e) => e.kind === "register" && e.agent_id).map((e) => e.agent_id);
  const doneTx = new Set(rows.filter((e) => e.kind === "register").map((e) => e.tx));
  const pending = rows.filter((e) => e.kind === "register_sent" && !doneTx.has(e.tx)).map((e) => e.tx);
  return { done, pending };
}

/**
 * Whether the saved Sato Passport is this agent's: it belongs to the wallet's first agent on the chain. From what was typed and the
 * ledger alone; nothing is read from a chain. `saved` is the saved id, or null.
 *   { kind: "first" }     a first registration (no --resume), or the agent `id` that the ledger shows to be that one
 *   { kind: "another" }   known to be another agent. `why`: "again" (--again was typed), "marked" (its rows say so), "later" (the ledger lists
 *                         agent `first` as registered before it, or its registration as sent before this one's)
 *   { kind: "unknown" }   the ledger does not show it. `linkedTo`: the agent whose file, written here, links to the saved passport. `others`:
 *                         the ledger holds another agent, or an unconfirmed registration of one
 * A `register` row says when an agent was REGISTERED only when this computer sent that registration. A --resume of an agent the ledger did
 * not know adds a row too, right after its `register_uri` row, whatever its age. And the `register_sent` rows of v0.6.7 and older do not
 * say that --again was typed: an agent registered after one that was never settled can be the first or another, so it is not known.
 * A `register_uri` row counts as a file that was written by the LAST status of its id: `signed` is one whose outcome is open, `failed` one
 * that was never written. v0.6.7 and older wrote one line for it, `confirmed`.
 */
export function agentStanding(resume, { again = false, chain = DEFAULT_EVM_CHAIN, saved = null } = {}) {
  const id = /^\d+$/.test(String(resume)) ? BigInt(resume).toString() : null;
  if (again) return { kind: "another", why: "again", id };
  if (id === null) return { kind: "first", id };
  const rows = entries().filter((e) => (e.chain ?? DEFAULT_EVM_CHAIN) === chain);
  const registered = (e) => e.kind === "register" && e.agent_id;
  const sentBy = (row) => (row?.tx ? rows.findIndex((e) => e.kind === "register_sent" && e.tx === row.tx) : -1);
  const at = rows.findIndex((e) => registered(e) && String(e.agent_id) === id);
  const own = rows.filter((e) => registered(e) && String(e.agent_id) === id);
  if (own.some((e) => e.another_agent === true || rows[sentBy(e)]?.another_agent === true)) return { kind: "another", why: "marked", id };

  const settled = new Set(rows.filter(registered).map((e) => e.tx));
  const open = (e) => e.kind === "register_sent" && !settled.has(e.tx);
  const others = rows.some((e) => (registered(e) && String(e.agent_id) !== id) || (open(e) && e.another_agent === true));
  // The last file this computer wrote that links to the saved passport as that agent's own.
  const statusOf = lastStatus();
  const links = (e) => saved && e.kind === "register_uri" && e.passport === saved && e.passport_only_here !== true;
  const linked = rows.findLast((e) => links(e) && written(statusOf(e)));
  // One of another agent, sent after that one, whose outcome is open: if it went through, the saved passport is that agent's.
  const openOther = rows.slice(linked ? rows.indexOf(linked) : 0).some((e) => links(e) && statusOf(e) === "signed" && String(e.agent_id) !== id);
  const ownLink = linked && String(linked.agent_id) === id;
  if (ownLink && !openOther) return { kind: "first", id };
  const unknown = { kind: "unknown", id, others, linkedTo: linked && !ownLink ? String(linked.agent_id) : null };
  if (at < 0) return unknown;

  const sent = sentBy(rows[at]);
  const resumed = rows.slice(0, at).some((e) => e.kind === "register_uri" && String(e.agent_id) === id);
  if (sent < 0 && resumed) return unknown;
  const before = rows.slice(0, sent < 0 ? at : sent);
  // A transaction sent before this agent's counts from there, also when a --resume found out only later which agent it registered.
  const registeredBy = (e) => (registered(e) ? e : e.kind === "register_sent" && e.tx ? rows.find((r) => registered(r) && r.tx === e.tx) : undefined);
  const first = before.map(registeredBy).find((r) => r && String(r.agent_id) !== id);
  if (first) return { kind: "another", why: "later", id, first: String(first.agent_id) };
  return linked || openOther || before.some(open) ? unknown : { kind: "first", id };
}

/** For a ledger row, the last status its id has. `reconcile`'s own line names only the id, so it is looked for on every chain's lines. */
function lastStatus() {
  const last = new Map(entries().filter((e) => e.id && e.status).map((e) => [e.id, e.status]));
  return (e) => last.get(e.id) ?? e.status;
}

/** Was the registration file of a `register_uri` row with this last status written? */
const written = (status) => status !== "signed" && status !== "failed";

/** After a `registerAgent` that wrote passport `r.passport`: does a plain --resume of the same agent write it again? From the ledger as it is now. */
export function keepsPassport(r, chain = DEFAULT_EVM_CHAIN) {
  try {
    const saved = savedPassport();
    return Boolean(r.passport) && r.passport === saved && agentStanding(r.agent_id, { chain, saved }).kind === "first";
  } catch {
    return false; // the registration is done: a ledger that cannot be read now never turns that into an error
  }
}

/** The Sato Passport in the last registration file this computer wrote for agent `id` on `chain`, or null (none, or not recorded). */
function lastPassportOf(id, chain) {
  const statusOf = lastStatus();
  const row = entries().findLast((e) => e.kind === "register_uri" && written(statusOf(e)) && (e.chain ?? DEFAULT_EVM_CHAIN) === chain && String(e.agent_id) === id);
  return typeof row?.passport === "string" ? row.passport : null;
}

/** `--chain`, when `register` would not take this chain without it. */
function chainFlag(chain) {
  try {
    if (evmChainFor(undefined, "register") === chain) return [];
  } catch {
    // the owner chose more than one: say which
  }
  return ["--chain", chain];
}

/** The arguments of a `register --resume` as typed, with this --passport: what the owner runs after `passport_undecided`. */
function resumeArgs({ id, passport, name, description, image, services, x402Support, chain, json }) {
  // A value that starts with a dash is read as a flag unless it is joined to its own.
  const opt = (flag, value) => (String(value).startsWith("-") ? [`--${flag}=${value}`] : [`--${flag}`, String(value)]);
  return [
    "register", "--resume", id, "--passport", passport, ...opt("name", name), ...opt("description", description),
    ...(image === undefined || image === null ? [] : opt("image", image)),
    ...services.flatMap((s) => opt("service", `${s.name}=${s.endpoint}`)),
    ...(x402Support ? ["--x402-support"] : []),
    ...chainFlag(chain),
    ...(json ? ["--json"] : []),
  ];
}

/** How many times step two of a fresh registration is tried while the RPC catches up (2 s apart; nothing signed is retried). */
const REGISTER_STEP2_TRIES = 6;
/** Registering reserves nothing in the ledger, so each signature asks for the owner's choice itself (src/grants.js). */
const REGISTERS = [{ name: "register", module: "identity" }];
/** What a registry transaction tells the signer: the registry and no other contract. `deps.signer`: an adapter handed in by code. */
const registryStep = (deps, registry) => ({ signer: deps.signer, purpose: "erc8004_register", expect: { recipient: registry } });

/**
 * Register this agent in the ERC-8004 IdentityRegistry on an EVM chain. Two transactions:
 * register (the id is only known after it), then setAgentURI with the full
 * registration file naming that id. Gas only, not counted against the USD limits.
 * `resume` finishes step two for an id whose first step already landed.
 *
 * `deps.authorize(plan)` is called once everything that needs no chain has passed, before a chain is read, anything is saved or signed; it
 * throws to stop. plan: { passport: the id the file will carry or null, leftOut: the saved id it will not carry or null, notes: the lines
 * the owner should read first }. `json`: the commands in a refusal end with --json, as this one did.
 */
export async function registerAgent({ name, description, image, services = [], x402Support = false, passport, again = false, resume, chain = DEFAULT_EVM_CHAIN, json = false }, c, deps = {}) {
  if (!name || !description) throw new Error("--name and --description are required");
  if (resume !== undefined && !/^\d+$/.test(String(resume))) throw new Error("--resume takes the agent id");
  // The Sato Passport link (see src/passport.js): checked first, so a bad id stops here with nothing read from a chain or sent. `passport`
  // undefined = the one saved on this computer, an id = that one, null = none. No call to Sato Hub is made. Which agent the saved one
  // belongs to is `agentStanding`'s to say, and what follows from it `resolveForRegister`'s: another agent never takes it, and when the
  // ledger does not show whose it is the owner says so first.
  const prior = registeredIds(chain);
  const saved = savedPassport();
  const standing = agentStanding(resume, { again, chain, saved });
  const pp = resolveForRegister(passport, standing);
  const mark = pp.another ? { another_agent: true } : {}; // on its registration rows, so that a later plain --resume knows it too
  const keepPassport = () => {
    if (pp.save) savePassport(pp.passport); // only once every check below has passed, and before anything is signed, so a --resume keeps it
  };
  // The registry's metadata entry ("satohub.passport", the id) goes with the registration itself, so only a fresh registration (step one) can
  // carry it; a --resume writes the file only. The Base Builder Code (SATO_BUILDER_CODE, Base only) goes on every registry transaction sent
  // here. Both are checked now, before anything is read from a chain or signed: a bad env value stops the command.
  const passportMeta = pp.passport ? passportMetadata(pp.passport) : null;
  const builderCode = chain === DEFAULT_EVM_CHAIN ? builderCodeFromEnv() : null;
  const sfx = (data) => withBuilderSuffix(chain, data);
  const ch = evmChain(chain);
  const registry = ch.erc8004Registry;
  const registryId = `${ch.caip2}:${registry}`;
  const policy = loadPolicy();
  if (policy && !Array.isArray(policy.chains)) throw new Error("choose which chain(s) this agent works on first: `sato-agent policy set --chains <" + CHAINS_USAGE + ">`");
  if (policy && !allowedChains(policy).includes(chain)) throw new Error(`this agent is set to work on ${allowedChains(policy).join(" and ")} only; ERC-8004 registration is on ${ch.label}`);
  /**
   * The command that writes the registration file of an agent whose first step landed, with everything this one had. `--again`: the ledger
   * may not know that it is another agent. `--passport`: it may not show whose the saved passport is either, so the choice made here is in it.
   */
  const finishWith = (id) => {
    const passportFlag = pp.passport ? ` --passport ${pp.passport}` : !pp.another && savedPassport() ? " --passport none" : "";
    const extra = `${image ? " --image ..." : ""}${services.map((s) => ` --service ${shellWord(s.name)}=...`).join("")}${x402Support ? " --x402-support" : ""}`;
    return `sato-agent register --resume ${id}${pp.another ? " --again" : ""} --name ... --description ...${extra}${passportFlag}${chainFlag(chain).map((w) => ` ${w}`).join("")}`;
  };
  if (resume === undefined && !again) {
    if (prior.done.length) throw new Error(`this wallet already registered agent id ${prior.done.join(", ")}; add --again to register another`);
    if (prior.pending.length) throw new Error(`a registration was sent but never confirmed (${prior.pending.map((h) => explorer(chain, h)).join(", ")}); check it, then use --resume <agent id> or --again`);
  }
  if (pp.undecided) throw undecidedPassport(pp.undecided, standing, (id) => resumeArgs({ id: standing.id, passport: id, name, description, image, services, x402Support, chain, json }));
  await deps.authorize?.({
    passport: pp.passport,
    leftOut: saved !== null && pp.passport !== saved ? saved : null,
    notes: passportNotes(pp, standing, { given: passport !== undefined, last: standing.id === null ? null : lastPassportOf(standing.id, chain) }),
  });
  c ??= clients(undefined, chain, { identity: true });
  let agentId;
  let r1; // step one's receipt (a fresh registration only)
  if (resume !== undefined) {
    agentId = BigInt(resume);
    // Only this wallet's own agent: setAgentURI also lets an approved address through, and a resume records the id as this
    // wallet's registration. Read before anything is signed.
    const owner = await c.pub.readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [agentId] });
    if (String(owner).toLowerCase() !== c.account.address.toLowerCase()) {
      throw new Error(`agent ${agentId} on ${ch.label} belongs to ${owner}, not this wallet (${c.account.address}); nothing was signed`);
    }
    keepPassport();
  } else {
    const first = registrationUri({ name, description, image, services, x402Support, chain, passport: pp.passport });
    const registerArgs = passportMeta ? [first, passportMeta] : [first];
    const registerData = sfx(encodeFunctionData({ abi: identityRegistryAbi, functionName: "register", args: registerArgs }));
    // With a Builder Code the simulation runs on the exact calldata that will be signed (the suffix included).
    if (builderCode) await c.pub.call({ account: c.account, to: registry, data: registerData });
    else await c.pub.simulateContract({ account: c.account, address: registry, abi: identityRegistryAbi, functionName: "register", args: registerArgs });
    keepPassport();
    r1 = await signAndSend(
      c,
      { to: registry, data: registerData },
      (hash, at) => {
        try {
          record({ kind: "register_sent", status: "signed", chain, usd: 0, tx: hash, ...at, ...mark });
        } catch (err) {
          throw new Error(`the registration was not sent: it could not be recorded in this computer's ledger first (${err.shortMessage || err.message}). Nothing was sent, so no agent was registered and no gas was spent.`);
        }
      },
      { counted: false, chain, needs: REGISTERS, ...registryStep(deps, registry) },
    ).catch((err) => {
      // Signed and not confirmed: the new id is not known here, so say now how it is finished if it did land, when a plain --resume would not do.
      if (err instanceof Pending && (pp.another || savedPassport())) err.message += `\nIf it did go through, that link shows the new agent id. Then finish with: ${finishWith("<agent id>")}`;
      throw err;
    });
    const landed = explorer(chain, r1.transactionHash);
    if (r1.status !== "success") throw new Error(`register reverted: ${landed}`);
    // From here on the registration is paid for and onchain, so whatever fails says that, and never leads to a second one.
    const confirmed = (message) => afterSigning(new Error(message), { step: "the registration transaction", rest: "It is confirmed onchain.", verify: ["history", "--since", "24h"], confirmed: [r1.transactionHash] });
    const notAgain = "Do not run a plain `register` again: it could register a second agent and cost gas again.";
    let ev;
    try {
      ev = parseEventLogs({ abi: identityRegistryAbi, logs: r1.logs, eventName: "Registered" }).find((l) => l.address.toLowerCase() === registry.toLowerCase());
    } catch {
      // logs that cannot be read: the same as no event
    }
    if (!ev) throw confirmed(`the registration transaction is confirmed onchain (${landed}), but the new agent id could not be read from it (no Registered event), so its registration file was not written. ${notAgain} Look up the agent id at that link; if it shows none, stop and do not register again until you know why. With the id, finish with: ${finishWith("<agent id>")}`);
    agentId = ev.args.agentId;
    try {
      record({ kind: "register", status: "registered", chain, usd: 0, agent_id: agentId.toString(), tx: r1.transactionHash, ...mark });
    } catch (err) {
      // Stop here: step two would sign one more transaction, and that could not be recorded either.
      throw confirmed(`registered as agent ${agentId}, and that is confirmed onchain (${landed}), but it could not be recorded in this computer's ledger (${err.shortMessage || err.message}), so its registration file was not written. ${notAgain} Once the ledger can be written, finish with: ${finishWith(agentId)}`);
    }
  }

  const full = registrationUri({ agentId, name, description, image, services, x402Support, chain, passport: pp.passport });
  const data = sfx(encodeFunctionData({ abi: identityRegistryAbi, functionName: "setAgentURI", args: [agentId, full] }));
  // Right after step one, a load-balanced public RPC can answer from a node that has not seen the
  // new agent yet, so the check and the gas estimate revert (seen live 2026-10-09; a --resume a
  // minute later worked). Step two then takes the next nonce, and a revert BEFORE anything is
  // signed is retried a few times while the node catches up. Nothing signed is ever retried.
  const fresh = resume === undefined && Number.isInteger(r1?.sentNonce);
  const sleep = c.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  // Its ledger row. The passport in the file goes on it: `agentStanding` reads whose the saved one is from it. For another agent it is that
  // file's only. It counts nothing towards the limits (`usd: 0`, and never `submitted`): gas only, as before.
  const uri = { id: randomUUID(), kind: "register_uri", chain, usd: 0, agent_id: agentId.toString(), ...(pp.passport ? { passport: pp.passport } : {}), ...(pp.passport && pp.another ? { passport_only_here: true } : {}) };
  const closeRow = (reason) => {
    try {
      release(uri, reason, { tx: signed2 });
    } catch {
      // the error this run ends with says what became of it; the row stays `signed`, and `reconcile` can still look it up
    }
  };
  let filed = null; // step two's transaction, once its receipt says success: what fails after that is only the record of it
  let signed2 = null; // step two's transaction from the moment it is signed: from there on a failure without a receipt has no known outcome
  let unrecorded = null; // why its signed line could not be written: then it was not sent
  let reverted = false; // step two's receipt says that it reverted
  let never = false; // the chain already shows that it never went through and cannot any more
  try {
    let r2;
    for (let attempt = 1; ; attempt++) {
      try {
        await c.pub.call({ account: c.account, to: registry, data });
        r2 = await signAndSend(
          c,
          { to: registry, data, ...(fresh ? { nonce: r1.sentNonce + 1 } : {}) },
          (hash, at) => {
            signed2 = hash;
            try {
              record({ ...uri, status: "signed", tx: hash, ...at });
            } catch (err) {
              unrecorded = clean(err.shortMessage || err.message, 300);
              throw err;
            }
          },
          { counted: false, chain, needs: REGISTERS, requestId: uri.id, ...registryStep(deps, registry) },
        );
        break;
      } catch (err) {
        // Waiting or unknown at an outside signer: there is no transaction to look up, and it is not asked again.
        if (err instanceof SignerAwaiting || err instanceof SignerUnknown) throw err;
        // Sent, and refused or replaced: the chain may already say what became of it. A receipt that says success goes on like any other.
        if (err instanceof Pending && err.details.sent !== false) {
          r2 = await sendFailed(uri, err, c).catch((e) => {
            never = !(e instanceof Pending);
            throw e;
          });
          break;
        }
        if (!fresh || signed2 || err instanceof Pending || err instanceof Refused || attempt >= REGISTER_STEP2_TRIES) throw err;
        await sleep(2_000);
      }
    }
    reverted = r2.status !== "success";
    if (reverted) {
      closeRow("the transaction reverted; the registration file was not changed; the network fee was still paid");
      throw new Error(`setAgentURI reverted: ${explorer(chain, r2.transactionHash)}`);
    }
    filed = r2.transactionHash;
    record({ ...uri, status: "confirmed", tx: r2.transactionHash });
    // A resume that finished step two also records the registration itself, so `proof` and a later `register` see it (the id was
    // checked above to be this wallet's own). It names step one's transaction only when that transaction registered this very id.
    if (resume !== undefined && !prior.done.includes(agentId.toString())) {
      let tx;
      for (const h of prior.pending) {
        try {
          const rc = await c.pub.getTransactionReceipt({ hash: h });
          const ev = parseEventLogs({ abi: identityRegistryAbi, logs: rc.logs ?? [], eventName: "Registered" }).find((l) => l.address.toLowerCase() === registry.toLowerCase());
          if (ev && ev.args.agentId === agentId) tx = h;
        } catch {
          /* unreadable: recorded without it */
        }
      }
      record({ kind: "register", status: "registered", chain, usd: 0, agent_id: agentId.toString(), ...(tx ? { tx } : {}), ...mark });
    }
    return {
      agent_id: agentId.toString(),
      registry: registryId,
      tx: r2.transactionHash,
      explorer: explorer(chain, r2.transactionHash),
      ...(pp.passport ? { passport: pp.passport, passport_url: passportUrl(pp.passport) } : {}),
      ...(pp.skippedSaved ? { passport_skipped: pp.skippedSaved } : {}),
      // What this call wrote besides the file: the registry tag (a fresh registration only) and the Base Builder Code.
      ...(passportMeta && resume === undefined ? { passport_metadata: PASSPORT_METADATA_KEY } : {}),
      ...(builderCode ? { builder_code: builderCode } : {}),
    };
  } catch (err) {
    // The transactions of this run whose outcome is known by the time one of the errors below is thrown with them.
    const known = [r1?.transactionHash, signed2].filter(Boolean);
    if (filed) {
      const e = new Error(`registered as agent ${agentId}, and its registration file is confirmed onchain (${explorer(chain, filed)}), but that could not be fully recorded in this computer's ledger (${err.shortMessage || err.message}), so \`history\` and \`proof\` may not show it. Nothing is left to finish: do not register again and do not resume.`);
      throw afterSigning(e, { step: "the transaction that writes the registration file", rest: "It is confirmed onchain.", verify: ["history", "--since", "24h"], confirmed: known });
    }
    const finish = finishWith(agentId);
    // The outside signer still has step two: the kit sent nothing, and cannot say that the signer will not.
    if (err instanceof SignerAwaiting || err instanceof SignerUnknown) {
      err.message = `registered as agent ${agentId}; the transaction that writes its registration file is still with the signer: ${err.message}\nOnly once the signer shows that it did not sign or send it, finish with: ${finish}`;
      throw err;
    }
    // The owner took identity away after step one. Stopping loses nothing: the agent is onchain and in the ledger, and a --resume writes its file.
    if (err instanceof Refused) {
      if (!r1) throw err; // a --resume that signed nothing
      const e = new Refused(err.refusals.map((r) => ({ ...r, message: r.message.replace(/(Nothing was|This step was not) signed or sent\./, "Its registration file was not signed or sent.") })));
      throw afterSigning(e, {
        step: "the registration transaction",
        rest: `Agent ${agentId} is registered and confirmed onchain (${explorer(chain, r1.transactionHash)}); its registration file was not sent.`,
        note: `Once the owner has settled that, \`${finish}\` finishes it.`,
        verify: ["history", "--since", "24h"],
        confirmed: [r1.transactionHash],
        look: "Do not run the same command again: it could register a second agent.",
      });
    }
    // Signed, and never sent: the kit was stopped in between, or its signed line could not be written. The agent exists, so the error still
    // names what finishes it.
    if (unrecorded !== null || (err instanceof Pending && err.details.sent === false)) {
      if (unrecorded === null) closeRow("signed and not sent: the kit was stopped first");
      const why = unrecorded === null ? ` (${err.message}). Once the owner has ended the stop` : `, because it could not be recorded in this computer's ledger first (${unrecorded}). Once the ledger can be written`;
      throw afterSigning(new Error(`registered as agent ${agentId}; the transaction that writes its registration file was signed and not sent${why}, finish with: ${finish}`), {
        step: r1 ? "the registration transaction and the transaction that writes the registration file" : "the transaction that writes the registration file",
        rest: `${r1 ? `The registration is confirmed onchain (${explorer(chain, r1.transactionHash)}); the one that writes the file` : "It"} was not sent, so the file was not changed.`,
        verify: ["history", "--since", "24h"],
        confirmed: known,
        look: r1 ? "Do not run the same command again: it could register a second agent. The command above finishes this one." : "The command above writes the file.",
      });
    }
    // Signed and handed to an RPC: it can still land, and its row stays `signed` until `reconcile` finds out.
    const open = `registered as agent ${agentId}; the transaction that writes its registration file was signed and is not confirmed: ${err.message}\n\`sato-agent reconcile\` looks up what became of it (it signs and sends nothing).${r1 ? " Do not run a plain `register` again: it could register a second agent." : ""} Only if it did not go through, finish with: ${finish}`;
    if (err instanceof Pending) {
      err.message = open;
      throw err;
    }
    if (signed2 && !reverted && !never) throw unknownOutcome(new Error(open));
    // Here nothing this run signed is open: step one, when this run sent it, has a receipt that says success, and step two was not sent,
    // reverted, or can never land.
    const e = new Error(`registered as agent ${agentId}, but writing its registration file failed (${clean(err.shortMessage || err.message, 300)}). Finish with: ${finish}`);
    if (!r1 && !signed2) throw e; // a --resume that sent nothing
    const one = "the registration transaction";
    const two = "the transaction that writes the registration file";
    throw afterSigning(e, {
      step: r1 && signed2 ? `${one} and ${two}` : r1 ? one : two,
      rest: [r1 ? `The registration is confirmed onchain (${explorer(chain, r1.transactionHash)})` : "", signed2 ? `${r1 ? "the one that writes the file" : "it"} ${reverted ? "reverted" : "did not go through"}, so the file was not changed` : "its registration file was not sent"].filter(Boolean).join("; ").replace(/^./, (l) => l.toUpperCase()) + ".",
      verify: ["history", "--since", "24h"],
      confirmed: known,
      look: r1 ? "Do not run the same command again: it could register a second agent. The command above finishes this one." : "The command above writes the file again.",
    });
  }
}

/**
 * Point an ERC-8004 agent's payment wallet at THIS bot's own wallet: setAgentWallet(agentId, wallet, deadline, signature). The registry
 * empties an agent's wallet whenever the agent is transferred, so after Sato Hub hands a sponsored registration to the bot's wallet, the
 * agent has no payment wallet until its new owner sets one. The bot is both the owner and the new wallet here, so one key signs the EIP-712
 * message AgentWalletSet and sends the transaction (gas only, not counted against the USD limits).
 *
 * Read-only checks first, and nothing signed until they pass: the agent is this wallet's (ownerOf), its payment wallet is not already this
 * wallet (then nothing is sent), and the wallet holds some of the chain's coin for gas. Then `deps.authorize()` (the owner's approval, when
 * the owner chose "ask"; it throws to stop), then the signature, a simulation of the exact calldata, and the transaction.
 * `dryRun` stops after the checks. deps: authorize, expectedWallet (the address derived from the key, refused if the client signs as another), deadline (seconds, for the tests), env, signer (an adapter from code, for both signatures).
 * Returns { already: true, ... } when nothing needed doing, { dry_run: true, ... } for a dry run, else { tx, explorer, ... }.
 */
export async function setAgentWallet({ agentId, chain = DEFAULT_EVM_CHAIN, dryRun = false }, c = clients(undefined, chain, { identity: true }), deps = {}) {
  if (!/^\d+$/.test(String(agentId))) throw new PlainError("--agent-id takes the ERC-8004 agent id (a whole number)");
  const env = deps.env ?? process.env;
  if (chain === DEFAULT_EVM_CHAIN) builderCodeFromEnv(env); // a bad SATO_BUILDER_CODE stops it now, before anything is read or signed
  const ch = evmChain(chain);
  const registry = ch.erc8004Registry;
  const policy = loadPolicy();
  if (policy && !Array.isArray(policy.chains)) throw new Error("choose which chain(s) this agent works on first: `sato-agent policy set --chains <" + CHAINS_USAGE + ">`");
  if (policy && !allowedChains(policy).includes(chain)) throw new PlainError(`this agent is set to work on ${allowedChains(policy).join(" and ")} only; the ERC-8004 registry meant here is on ${ch.label}. Nothing was signed.`);
  const id = BigInt(agentId);
  const wallet = c.account.address;
  // The wallet the caller approved (derived from the key) is the one this client signs as; any difference is refused before a read.
  if (deps.expectedWallet && String(deps.expectedWallet).toLowerCase() !== wallet.toLowerCase()) {
    throw new PlainError(`the wallet this was approved for (${deps.expectedWallet}) is not the wallet this client signs as (${wallet}); nothing was signed.`);
  }
  const owner = await c.pub.readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [id] });
  if (String(owner).toLowerCase() !== wallet.toLowerCase()) {
    throw new PlainError(`agent ${id} on ${ch.label} belongs to ${owner}, not this wallet (${wallet}); nothing was signed. Only the wallet that owns an agent can set its payment wallet: wait until Sato Hub has handed it over.`);
  }
  const current = await c.pub.readContract({ address: registry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [id] });
  const base = { agent_id: id.toString(), wallet, chain, registry: `${ch.caip2}:${registry}` };
  if (String(current).toLowerCase() === wallet.toLowerCase()) return { ...base, already: true };
  const gas = await c.pub.getBalance({ address: wallet });
  if (gas === 0n) {
    throw new PlainError(`this wallet holds no ${ch.native.symbol} on ${ch.label}, so it cannot pay the gas for this. Send a little ${ch.native.symbol} to ${wallet} and run it again; nothing was signed.`);
  }
  if (dryRun) return { ...base, dry_run: true, current_wallet: /^0x0{40}$/i.test(String(current)) ? null : current };
  await deps.authorize?.();

  // The deadline is read from the chain's own clock (4 minutes ahead; the registry allows 5), so a skewed clock on this computer cannot make it expire.
  let nowS;
  try {
    nowS = (await c.pub.getBlock()).timestamp;
  } catch {
    nowS = BigInt(Math.floor(Date.now() / 1000));
  }
  const deadline = deps.deadline !== undefined ? BigInt(deps.deadline) : BigInt(nowS) + BigInt(AGENT_WALLET_DEADLINE_S);
  const needs = [{ name: "passport set-wallet", module: "identity" }];
  await requireModules(needs);
  // The signer looks at the owner's stop itself just before it signs.
  const proof = agentWalletTypedData({ chain, agentId: id, newWallet: wallet, owner: wallet, deadline });
  const signature = await signAccountTyped({ signer: deps.signer, account: c.account }, proof, { purpose: "erc8004_agent_wallet", expect: { chain, agentId: id } });
  const data = setAgentWalletData({ chain, agentId: id, newWallet: wallet, deadline, signature }, env);
  try {
    await c.pub.call({ account: c.account, to: registry, data });
  } catch (err) {
    throw new PlainError(`the registry would refuse this (${err.shortMessage || err.message}). The signed message was shown to the RPC node for this simulation; no transaction was signed or sent.`);
  }
  const ledgerId = randomUUID();
  const receipt = await signAndSend(c, { to: registry, data }, (hash, at) => record({ id: ledgerId, kind: "set_agent_wallet", status: "signed", chain, usd: 0, agent_id: id.toString(), tx: hash, ...at }), { counted: false, chain, needs, requestId: ledgerId, ...registryStep(deps, registry) }).catch((err) => {
    if (!(err instanceof Refused)) throw err;
    // Stopped, or identity taken away, between the two signatures. The RPC node has seen the message (the simulation above); it runs out by itself.
    throw afterSigning(err, { step: "the message that names this wallet as the agent's payment wallet", rest: "No transaction was signed.", note: `That message was shown to the RPC node for a simulation; no transaction was sent. The registry takes that message for at most ${Math.round(AGENT_WALLET_DEADLINE_S / 60)} minutes.` });
  });
  if (receipt.status !== "success") throw new Error(`setAgentWallet reverted: ${explorer(chain, receipt.transactionHash)}`);
  record({ id: ledgerId, kind: "set_agent_wallet", status: "confirmed", tx: receipt.transactionHash });
  return { ...base, tx: receipt.transactionHash, explorer: explorer(chain, receipt.transactionHash) };
}
