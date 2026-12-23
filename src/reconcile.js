// What became of the spends that never got an answer.
//
// A spend is reserved in the ledger before it is sent. When a run is cut off, or the network drops, its row stays unfinished: nobody
// knows whether the money moved, and it stays counted in the 24-hour total. `reconcile` asks the chain (or the venue) what happened
// and writes the answer down.
//
// It reads chains and venues, and writes ledger lines. It never signs, sends, approves, retries or cancels anything, and it needs no
// key: it uses only the wallet ADDRESSES the folder was sealed with.
//
// THE ONE DANGEROUS WRITE. A `failed` line takes a spend back out of the 24-hour total (src/ledger.js totals()). It is written here
// only when the chain itself shows the spend can never move money:
//   EVM transaction        it was mined and reverted, in a finalized block; or another transaction of this wallet with the same nonce is
//                          in a finalized block, and ours has no receipt;
//   Solana transaction     it landed with an error, finalized, and every RPC asked says so; or two different RPCs, both with history that
//                          reaches back far enough, are past the last height it could land at (finalized) and know no such signature;
//   x402 on an EVM chain   the token contract says the authorization is unused, and a finalized block is already past its validBefore;
//   perps                  Hyperliquid's own order status (perps are not in the total at all).
// The commands that send ask the same judgement about their own spend right after a refusal or a revert (`proveNow`); there is no second
// copy of it.
// Everything else leaves the row as it is: no answer, an error, a missing hash, one provider's "not found", an RPC of another chain or
// one without history, two answers that disagree. A row left as it is gets no line, so running this twice changes nothing.
//
// AN ID SOMEONE ELSE CAN CHANGE IS NEVER PROOF BY ABSENCE, for any kind of spend. An EVM transaction's hash and an x402 authorization's
// nonce are fixed by this wallet's own signature. A Solana transaction's id is its fee payer's signature: when that is not this wallet,
// the other side can sign the same message again and land the payment under another id. Then only this wallet's own signature, looked for
// in its own transactions, can show that the payment is not there; found under the recorded id, it still counts as found.

import { AsyncLocalStorage } from "node:async_hooks";
import { address, signature } from "@solana/kit";
import { createPublicClient, getAddress, isAddress } from "viem";
import { DEFAULT_EVM_CHAIN, evmChain, getChain, isEvm, isKnownChain, labelOf, stableByAddress } from "./chains.js";
import { COLLECT_HINT, PlainError, Refused } from "./errors.js";
import { collectable, dropKept, tidyKept, x402Facts, x402FactsText } from "./x402-unfinished.js";
import { snapshot, withLedgerLock } from "./integrity.js";
import { PERP_KIND, PERP_OUTCOMES, PERP_UNRESOLVED, VALUE_KINDS, perpOrders, read, record, recordPerp, release } from "./ledger.js";
import { hlClient } from "./perps/hl.js";
import { hyperliquidTime, readOrderStatus } from "./perps/run.js";
import { chainTransport } from "./rpc.js";
import { lookupSigner } from "./signers/sign.js";
import { MAX_BLOCKHASH_LIFETIME_BLOCKS, PUBLIC_SOLANA_RPC, heightOf, rpc as solanaRpc } from "./solana.js";
import { LockTimeout, paths, withLock } from "./store.js";
import { clean, openApprovalNote, settledAllowance } from "./text.js";

// ---------------------------------------------------------------- the one table of statuses

const row = (finished, unfinished) => Object.freeze({ finished: Object.freeze(finished), unfinished: Object.freeze(unfinished) });

/**
 * For each kind of spend: the ledger statuses after which nothing is left to find out, and those that leave the outcome open.
 * `failed` is the one status that takes a spend back out of the 24-hour total. A status in neither list is unfinished, and is never
 * settled here. For a bridge this is its SOURCE leg only (the money leaving this wallet); bridgeFacts() in src/bridge/run.js has the
 * other legs. A gift card's delivery rows and the gas-only register rows are not spends and are not here: the one of them that is looked
 * up, a registration file, has its own table below.
 */
export const SPEND_STATUS = Object.freeze({
  send: row(["confirmed", "failed"], ["submitted", "signed"]),
  checkout: row(["confirmed", "failed"], ["submitted", "signed"]),
  order: row(["confirmed", "failed"], ["submitted", "signed"]),
  swap: row(["confirmed", "failed"], ["submitted", "approval_signed", "approved", "signed"]),
  bridge: row(["sent", "filled", "cancelled", "failed"], ["submitted", "approval_signed", "approved", "signed", "pending"]),
  x402: row(["confirmed", "failed"], ["submitted", "signed", "signed_unsettled", "signed_unconfirmed", "signed_not_sent"]),
  [PERP_KIND]: row([...PERP_OUTCOMES], [...PERP_UNRESOLVED]),
});

/**
 * The transaction that writes an agent's registration file (step two of `register`, or a --resume). It moves no money and was never in
 * the 24-hour total, so it is no spend: it is counted, and said, apart. Its row starts at `signed`. v0.6.7 and older wrote one line for
 * it, `confirmed`, so their ledgers have none that is open.
 */
const FILE_KIND = "register_uri";
const FILE_STATUS = row(["confirmed", "failed"], ["signed"]);
const statusOf = (kind) => (kind === FILE_KIND ? FILE_STATUS : SPEND_STATUS[kind]);

const DAY_MS = 24 * 60 * 60 * 1000;
const lc = (s) => String(s).toLowerCase();
const isHash = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
const micro = (v) => Math.round((Number(v) || 0) * 1e6);

/**
 * Every spend whose outcome is open, oldest first: { id, kind, status, chain, usd, unpriced, first_ts, lines, row }. `lines` are its own
 * ledger lines in order, `row` those lines merged.
 */
export const unfinishedSpends = (ledger = read()) => openRows(ledger, (r) => r.status === "submitted" && VALUE_KINDS.includes(r.kind));

/** The same for the registration files whose transaction was signed and has no known outcome. */
export const unfinishedFiles = (ledger = read()) => openRows(ledger, (r) => r.status === "signed" && r.kind === FILE_KIND);

/** The rows whose first line `starts` accepts and whose outcome is open. */
function openRows(ledger, starts) {
  const byId = new Map();
  for (const r of ledger.rows) {
    if (typeof r?.id !== "string") continue;
    if (byId.has(r.id)) byId.get(r.id).push(r);
    else if (starts(r)) byId.set(r.id, [r]);
  }
  const out = [];
  for (const [id, lines] of byId) {
    if (lines.some((l) => l.status === "failed")) continue; // already out of the total
    const merged = Object.assign({}, ...lines.map((l) => Object.fromEntries(Object.entries(l).filter(([, v]) => v !== null && v !== undefined))));
    const { kind } = lines[0];
    if (statusOf(kind).finished.includes(merged.status)) continue;
    const unpriced = lines[0].unpriced === true;
    out.push({ id, kind, status: merged.status, chain: merged.chain ?? null, usd: unpriced ? null : Number(lines[0].usd) || 0, unpriced, first_ts: lines[0].ts, lines, row: merged });
  }
  return out;
}

/** What `status` says about them. `counted_24h_usd` is the part that is still inside the rolling 24-hour total. */
export function unfinishedSummary(ledger = read(), now = Date.now()) {
  const open = unfinishedSpends(ledger);
  const sum = (list) => list.reduce((s, o) => s + micro(o.usd), 0) / 1e6;
  const perps = perpOrders(ledger).filter((o) => PERP_UNRESOLVED.includes(o.status)).length;
  const files = unfinishedFiles(ledger).length;
  return {
    count: open.length,
    usd: sum(open),
    counted_24h_usd: sum(open.filter((o) => now - Date.parse(o.first_ts) < DAY_MS)),
    unpriced: open.filter((o) => o.unpriced).length,
    perps,
    registration_files: files,
    run: open.length + perps + files ? ["reconcile"] : null,
    spends: open.map(({ id, kind, status, chain, usd, first_ts }) => ({ id, kind, status, chain, usd, first_ts })),
  };
}

const spends = (n) => `${n} unfinished spend${n === 1 ? "" : "s"}`;
const filesOf = (n) => `${n} registration file${n === 1 ? "" : "s"}`;

/** The line `status` prints, or null when nothing is open. */
export function unfinishedLine(u) {
  const open = u.count + u.perps + u.registration_files;
  if (!open) return null;
  const parts = [];
  if (u.count) parts.push(`${spends(u.count)}, $${money(u.usd)} in all ($${money(u.counted_24h_usd)} of it in the 24-hour total)${u.unpriced ? `, ${u.unpriced} with no price` : ""}`);
  if (u.perps) parts.push(`${u.perps} perp order${u.perps === 1 ? "" : "s"} with an unknown outcome`);
  if (u.registration_files) parts.push(`${filesOf(u.registration_files)} with an unknown outcome`);
  return `not finished: ${parts.join("; ")}. ${open === 1 ? "Its" : "Their"} outcome is not known: run \`sato-agent reconcile\` to look it up (it signs and sends nothing)`;
}

const money = (n) => String(Math.round(n * 1e6) / 1e6);

/** The next step of `status` in JSON mode when something is open. No `args`: those are only ever a command that reads, and this one writes the ledger. */
export const RECONCILE_NEXT = Object.freeze({ by: "agent", action: "reconcile", args: null, message: "Something this wallet signed has no known outcome. Run `sato-agent reconcile`: it looks up what happened and records it in the ledger; it signs and sends nothing. Do not send any of them again." });

const RESOLVE_AT_SIGNER = "resolve_at_signer";
const SECOND_SOLANA_RPC = "second_solana_rpc";
/** How many the time limit kept the run from (those of a silent chain are apart: `skipped`). */
const outOfTime = (res) => res.spends.filter((s) => !s.looked_at && !s.skipped).length;

/** The next step after `reconcile`, only when it can really move something forward: null otherwise, and each spend's `reason` says why. */
export function reconcileNext(res) {
  // Only when this run got somewhere: otherwise an agent could go round for nothing. A chain that did not answer is no reason to run
  // again.
  if (outOfTime(res) && res.resolved) return { by: "agent", action: "reconcile", args: null, message: "The run stopped at its time limit. Run `sato-agent reconcile` again for the spends it did not look at; it signs and sends nothing. Do not send any of them again." };
  if (res.spends.some((s) => s.needs === RESOLVE_AT_SIGNER)) return { by: "owner", action: RESOLVE_AT_SIGNER, args: null, message: "A request is still open at an outside signer. Ask the owner to approve or decline it there; then `sato-agent reconcile` records the answer, where that signer can be asked. Do not send it again." };
  if (res.spends.some((s) => s.needs === SECOND_SOLANA_RPC)) return { by: "owner", action: "set_second_solana_rpc", args: null, message: "One Solana RPC's \"not found\" is not proof. Ask the owner to set SATO_AGENT_SOLANA_RPC to a second provider's RPC; then `sato-agent reconcile` can settle it." };
  return null;
}

/**
 * For an x402 payment, what this run learned about the MONEY says nothing about the answer (src/x402-unfinished.js). When an answer is
 * still due and its signed payment is kept, or the chain proves that nothing was ever paid, the next command is another one: said here.
 */
const x402After = (r) => (r.status === "failed" && r.reconciled === true ? "This request can be paid for again: that is a new payment, with the usual checks." : collectable(r) ? COLLECT_HINT : null);

// ---------------------------------------------------------------- verdicts

/** Leave the row as it is, and say why. `soon`: the proof may be there within seconds (only `proveNow` reads it). */
const hold = (reason, needs = null, soon = false) => ({ status: null, reason, needs, soon });
/** The money moved (or, for a bridge, left this wallet). It keeps counting. */
const landed = (o, reason, proof) => ({ status: o.kind === "bridge" ? "sent" : "confirmed", reason, proof });
/** Proven never to move money. The ONLY verdict that takes a spend out of the total. */
const noEffect = (reason, proof) => ({ status: "failed", reason, proof });
/** Not asked about at all: `where` left an earlier question of this run unanswered. */
const skipped = (where) => ({ ...hold(`${where} left a question unanswered earlier in this run, so it was not asked again`), skipped: where });
const solanaRpcName = (name) => `solana:${name}`;

const CALL_MS = 20_000;
/** One whole run, in milliseconds (stated in the help). A spend not decided by then stays as it is. */
export const RUN_MS = 120_000;
/** One spend, in milliseconds: a slow one never takes the time of all the others. */
export const SPEND_MS = 20_000;
/** An RPC that left a question unanswered this long is not asked again in the same run. */
const HUNG_MS = 5_000;
/** One EVM endpoint, in milliseconds: with several, a silent one leaves time for the next within the same spend. */
const ENDPOINT_MS = 6_000;
const OUT_OF_TIME = "the run's time limit came before it was looked up";
const TOO_SLOW = `looking it up took more than ${SPEND_MS / 1000} s, so it was given up to leave time for the others`;
/**
 * What the code below runs in. The run: { until, hung, spendMs, clock }: when it stops, and who left a question unanswered. Inside one
 * spend also { signal, who }: `signal` breaks off whatever is still being asked once the spend is done with, and `who` is being asked.
 */
const run = new AsyncLocalStorage();
/** The clock the time limits above are read from and counted on. Only a test gives a run another one (`deps.clock`). */
const REAL_CLOCK = Object.freeze({ now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) });
const clock = () => run.getStore()?.clock ?? REAL_CLOCK;
const timeLeft = () => (run.getStore()?.until ?? Infinity) - clock().now();
const asking = (who, fn) => run.run({ ...run.getStore(), who }, fn);
const isHung = (who) => run.getStore()?.hung?.has(who) ?? false;
/**
 * One question to an RPC or a venue: `ask(signal)` is not started once the time is up, and is given up after `CALL_MS`. One that went
 * unanswered for HUNG_MS (given up here, or by the client itself) marks who was asked; a slow ANSWER does not, and "there is no such
 * transaction" is one, although the client throws it.
 */
const SAYS_NONE = /^(TransactionReceipt|Transaction|Block)NotFoundError$/;
const bounded = (ask) =>
  new Promise((resolve, reject) => {
    const { hung, who, spendMs = SPEND_MS } = run.getStore() ?? {};
    const ms = Math.min(CALL_MS, timeLeft());
    if (ms <= 0) return reject(new Error("the time limit was reached"));
    const time = clock();
    const from = time.now();
    const unanswered = (err) => {
      if (who && time.now() - from >= Math.min(HUNG_MS, spendMs / 4) && !SAYS_NONE.test(err?.name ?? "")) hung?.add(who);
      reject(err);
    };
    const stop = new AbortController();
    const t = time.setTimeout(() => (unanswered(new Error(`no answer in ${Math.ceil(ms / 1000)} s`)), stop.abort()), ms);
    new Promise((res) => res(ask(stop.signal))).then(resolve, unanswered).finally(() => time.clearTimeout(t));
  });
/** Look one spend up within its own share of the run. Nothing it asked is left running afterwards: that would keep the process alive. */
async function oneSpend(fn) {
  const at = run.getStore();
  const spendMs = at.spendMs ?? SPEND_MS;
  const stop = new AbortController();
  const mine = { ...at, until: Math.min(at.until, clock().now() + spendMs), signal: stop.signal };
  try {
    const v = await run.run(mine, fn);
    return { v, cut: clock().now() >= mine.until };
  } finally {
    stop.abort();
  }
}
/** The same for a @solana/kit request, which can be broken off. */
const askRpc = (request) => bounded((abortSignal) => request().send({ abortSignal }));
const said = (err) => clean(err?.shortMessage || err?.message || "no answer", 160);

// ---------------------------------------------------------------- EVM

/** No request of this client outlives the spend it is for: the time left bounds each one, and the spend's end breaks them all off. */
const defaultEvm = (chain) => createPublicClient({ chain: evmChain(chain).viem, transport: chainTransport(chain, { timeout: Math.max(1, Math.min(ENDPOINT_MS, timeLeft())), signal: run.getStore()?.signal }) });

/** The receipt for a hash, or null ONLY when the node says it has none. Every other failure throws. */
async function receiptOf(c, hash) {
  try {
    const r = await bounded(() => c.getTransactionReceipt({ hash }));
    if (lc(r?.transactionHash) !== lc(hash)) throw new Error("the RPC answered with the receipt of another transaction");
    return r;
  } catch (err) {
    if (err?.name === "TransactionReceiptNotFoundError") return null;
    throw err;
  }
}

/** Is this receipt's block final, and is it the block the chain has at that height? */
async function isFinal(c, receipt, finalized) {
  if (typeof receipt.blockNumber !== "bigint" || receipt.blockNumber > finalized.number) return false;
  const block = await bounded(() => c.getBlock({ blockNumber: receipt.blockNumber }));
  return isHash(block?.hash) && lc(block.hash) === lc(receipt.blockHash);
}

async function finalizedBlock(c) {
  const b = await bounded(() => c.getBlock({ blockTag: "finalized" }));
  if (typeof b?.number !== "bigint" || typeof b.timestamp !== "bigint") throw new Error("the RPC did not give a finalized block");
  return b;
}

/** A client for the chain, once its chain id is the right one. */
async function evmClient(chain, deps) {
  const c = await (deps.evm ?? defaultEvm)(chain);
  const id = await bounded(() => c.getChainId());
  if (id !== evmChain(chain).chainId) throw new Error(`the RPC for ${labelOf(chain)} is on another network (chain id ${clean(id, 20)})`);
  return c;
}

const isApproval = (l) => l.step === "approve" || (typeof l.approve_tx === "string" && typeof l.tx === "string" && lc(l.approve_tx) === lc(l.tx));

/** At most this many of the ledger's other transactions are looked up to find the one that took a nonce. */
const MAX_CANDIDATES = 25;

/** Every other transaction hash the ledger has on `chain`, those recorded with `nonce` first, then the newest. */
function otherHashes(ledger, chain, own, nonce) {
  const chainOf = new Map();
  const paid = new Set(); // x402: its transaction is the server's, never this wallet's
  const found = new Map();
  for (const r of ledger.rows) {
    if (r?.kind === "x402") paid.add(r.id);
    if (paid.has(r?.id)) continue;
    if (r?.chain && !chainOf.has(r.id)) chainOf.set(r.id, r.chain);
    if ((r?.chain ?? chainOf.get(r?.id) ?? DEFAULT_EVM_CHAIN) !== chain) continue;
    // `replaced_by`: what the send itself saw in its transaction's place (src/base.js), at that transaction's nonce.
    for (const h of [r.tx, r.approve_tx, r.allowance_tx, r.replaced_by].flat()) {
      if (!isHash(h) || lc(h) === lc(own)) continue;
      const n = (r.tx === h || r.replaced_by === h) && Number.isSafeInteger(r.tx_nonce) ? r.tx_nonce : (found.get(lc(h)) ?? null);
      found.set(lc(h), n);
    }
  }
  const list = [...found].reverse().filter(([, n]) => n === null || n === nonce);
  return [...list.filter(([, n]) => n === nonce), ...list.filter(([, n]) => n === null)].slice(0, MAX_CANDIDATES).map(([h]) => h);
}

/**
 * Another transaction of this wallet that used `nonce`: { hash, block, final }, a finalized one when there is one (only that is proof);
 * null when the ledger knows none.
 */
async function nonceTakenBy(c, { ledger, chain, own, nonce, wallet, finalized }) {
  let early = null;
  for (const hash of otherHashes(ledger, chain, own, nonce)) {
    try {
      const receipt = await receiptOf(c, hash);
      if (!receipt || lc(receipt.from) !== lc(wallet)) continue;
      const tx = await bounded(() => c.getTransaction({ hash }));
      if (lc(tx?.hash) !== lc(hash) || lc(tx.from) !== lc(wallet) || tx.nonce !== nonce) continue;
      if (await isFinal(c, receipt, finalized)) return { hash, block: receipt.blockNumber, final: true };
      early ??= { hash, block: receipt.blockNumber, final: false };
    } catch {
      // This one could not be read: it proves nothing either way. Look at the next.
    }
  }
  return early;
}

/** Is `block` close enough to final that waiting a few seconds can help? A guess by this computer's clock, used only to decide whether to wait. */
const FRESH_S = 20;
const finalSoon = (block, finalized) => typeof block === "bigint" && block > finalized.number && Date.now() / 1000 - Number(finalized.timestamp) <= FRESH_S;

async function judgeEvm(o, ledger, wallet, deps) {
  const chain = o.chain ?? DEFAULT_EVM_CHAIN;
  const withTx = o.lines.filter((l) => typeof l.tx === "string");
  const main = withTx.filter((l) => !isApproval(l));
  if (!main.length && o.status !== "approval_signed" && o.status !== "pending") {
    return hold(o.status === "approved" ? "the token approval went through, and no transaction was recorded after it; that is not proof that none was sent" : "no transaction was recorded, so there is nothing to look up; that is not proof that nothing was sent");
  }
  const lines = main.length ? main : withTx;
  const hashes = [...new Set(lines.map((l) => lc(l.tx)))];
  if (hashes.length !== 1 || !isHash(hashes[0])) return hold(hashes.length ? "the ledger names more than one transaction for it (or one that is not a transaction hash)" : "no transaction was recorded, so there is nothing to look up");
  const [hash] = hashes;
  const nonces = [...new Set(lines.filter((l) => l.tx_nonce !== undefined && l.tx_nonce !== null).map((l) => l.tx_nonce))];
  const what = main.length ? "the transaction" : "the token approval";

  const c = await evmClient(chain, deps);
  const receipt = await receiptOf(c, hash);
  if (receipt) {
    if (lc(receipt.from) !== lc(wallet)) return hold("the recorded transaction was sent by another wallet");
    if (receipt.status === "success") {
      if (!main.length) return hold("the token approval went through, and no transaction was recorded after it; that is not proof that none was sent");
      // `receipt`: for the command that sent it (src/base.js), which goes on with it; never written down.
      return { ...landed(o, `confirmed on ${labelOf(chain)}`, { proof: "receipt_success", tx: hash, block: Number(receipt.blockNumber) }), receipt };
    }
    if (receipt.status !== "reverted") return hold("the RPC's receipt does not say whether the transaction went through");
    const final = await finalizedBlock(c);
    if (!(await isFinal(c, receipt, final))) return hold(`${what} reverted, but its block is not final yet; run this again in a while`, null, finalSoon(receipt.blockNumber, final));
    return noEffect(`${what} reverted on ${labelOf(chain)}; ${o.kind === FILE_KIND ? "the registration file was not changed" : "the payment did not move"}; the network fee was still paid`, { proof: "receipt_reverted", tx: hash, block: Number(receipt.blockNumber) });
  }
  if (nonces.length !== 1 || !Number.isSafeInteger(nonces[0]) || nonces[0] < 0) return hold(`${labelOf(chain)}'s RPC has no receipt for ${what}, and that alone is not proof; its nonce was not recorded, so it cannot be ruled out`);
  const [nonce] = nonces;
  const finalized = await finalizedBlock(c);
  const other = await nonceTakenBy(c, { ledger, chain, own: hash, nonce, wallet, finalized });
  if (!other) return hold(`${labelOf(chain)}'s RPC has no receipt for ${what}, and no other finalized transaction in this ledger used its nonce (${nonce}); it may still land`);
  if (!other.final) return hold(`${labelOf(chain)}'s RPC has no receipt for ${what}; ${other.hash} used its nonce (${nonce}), and no finalized block has it yet; run this again in a while`, null, finalSoon(other.block, finalized));
  if (await receiptOf(c, hash)) return hold(`${what} has a receipt now; run this again`);
  return noEffect(`${what} can never land: ${other.hash} used its nonce (${nonce}) and is final`, { proof: "nonce_used_by_another", tx: hash, tx_nonce: nonce, replaced_by: other.hash, block: Number(other.block) });
}

// ---------------------------------------------------------------- x402 on an EVM chain

const AUTHORIZATION_STATE = [{ type: "function", name: "authorizationState", stateMutability: "view", inputs: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }], outputs: [{ name: "", type: "bool" }] }];

async function judgeAuthorization(o, wallet, deps) {
  const chain = o.chain ?? DEFAULT_EVM_CHAIN;
  const signed = o.lines.filter((l) => l.auth_nonce);
  if (!signed.length) return hold(o.status === "submitted" ? "no signed authorization was recorded, so there is nothing to look up; that is not proof that nothing was sent" : "the authorization's nonce was not recorded (an older version of this kit signed it), so the chain cannot be asked about it");
  const { auth_from, auth_nonce, auth_valid_before: before, auth_asset } = signed[0];
  if (signed.some((l) => lc(l.auth_nonce) !== lc(auth_nonce) || l.auth_valid_before !== before || lc(l.auth_asset) !== lc(auth_asset))) return hold("the ledger names more than one signed authorization for it");
  if (!isHash(auth_nonce) || !Number.isSafeInteger(before) || !isAddress(auth_from ?? "") || !isAddress(auth_asset ?? "")) return hold("the recorded authorization is incomplete, so the chain cannot be asked about it");
  if (lc(auth_from) !== lc(wallet)) return hold("the recorded authorization was signed by another wallet");
  if (!stableByAddress(chain, auth_asset)) return hold("the recorded authorization is for a token this kit does not know");

  const c = await evmClient(chain, deps);
  // Finalized first, then a block at or after it: "unused" at the later block covers every block up to the finalized one, and no later
  // block can use an authorization whose validBefore a finalized block has already passed.
  const finalized = await finalizedBlock(c);
  const latest = await bounded(() => c.getBlock({ blockTag: "latest" }));
  if (typeof latest?.number !== "bigint" || latest.number < finalized.number) return hold("the RPC's latest block is older than its finalized one; run this again");
  const used = await bounded(() => c.readContract({ address: getAddress(auth_asset), abi: AUTHORIZATION_STATE, functionName: "authorizationState", args: [getAddress(auth_from), auth_nonce], blockNumber: latest.number }));
  if (used === true) return landed(o, `the payment was settled on ${labelOf(chain)}: the token contract shows the authorization was used`, { proof: "authorization_used", block: Number(latest.number) });
  if (used !== false) return hold("the token contract did not say whether the authorization was used");
  if (finalized.timestamp < BigInt(before)) return hold(`the authorization has not been used, but it can still be until ${new Date(before * 1000).toISOString()} by ${labelOf(chain)}'s finalized block time; run this again later`);
  return noEffect(`the authorization was never used and expired at ${new Date(before * 1000).toISOString()} (${labelOf(chain)}'s finalized block time is past it); the payment did not move`, { proof: "authorization_expired_unused", valid_before: before, block: Number(finalized.number) });
}

// ---------------------------------------------------------------- Solana

/** The genesis hash of Solana mainnet: how an RPC shows which network it is on. */
export const SOLANA_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
/** Extra blocks on both ends of a transaction's life: the RPC a height was read from can lag behind the network. */
const HEIGHT_MARGIN = 300;
const HISTORY_PAGE = 1000;
const MAX_PAGES = 5;
/** At most this many transactions of the wallet, in the blocks where the payment could have landed, are opened. */
const MAX_OPENED = 100;

/** The RPCs to ask, by host: the owner's own, and the public one. One host twice is one provider; two names of one provider count as two. */
export function defaultSolana() {
  const urls = [process.env.SATO_AGENT_SOLANA_RPC, PUBLIC_SOLANA_RPC].filter(Boolean);
  const byHost = new Map(urls.map((u) => [new URL(u).host, u]));
  return [...byHost].map(([name, url]) => ({ name, r: solanaRpc(url) }));
}

const heightAt = async (r, slot) => {
  const b = await askRpc(() => r.getBlock(BigInt(slot), { commitment: "finalized", encoding: "json", transactionDetails: "none", rewards: false, maxSupportedTransactionVersion: 0 }));
  const h = heightOf(b?.blockHeight);
  if (h === null) throw new Error("the RPC did not give a block's height");
  return h;
};

/** Does this RPC's history reach back to block height `from`? (A pruned RPC answers "not found" for what it threw away.) */
async function reachesBack(r, from) {
  const answer = await askRpc(() => r.getFirstAvailableBlock());
  // Number(null) is 0, which would read as "all of history": only a real number counts.
  if (typeof answer !== "bigint" && typeof answer !== "number") return false;
  const slot = Number(answer);
  if (!Number.isSafeInteger(slot) || slot < 0) return false;
  return slot <= from || (await heightAt(r, slot)) <= from; // a block's height is never above its slot
}

const jsonErr = (e) => clean(JSON.stringify(e, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), 120);

/** One transaction's status, by its signature. `seen`: the network knows it and it is not final (or not without doubt). */
async function lookUpSignature(r, sig) {
  const { value } = await askRpc(() => r.getSignatureStatuses([signature(sig)], { searchTransactionHistory: true }));
  if (!Array.isArray(value) || value.length !== 1) throw new Error("the RPC did not answer about the transaction");
  const s = value[0];
  if (s === null) return { state: "none" };
  if (!s || typeof s !== "object") throw new Error("the RPC did not answer about the transaction");
  const final = s.confirmationStatus === "finalized";
  if (s.err) return final ? { state: "failed", why: jsonErr(s.err) } : { state: "seen" };
  return final || s.confirmationStatus === "confirmed" ? { state: "landed" } : { state: "seen" };
}

/**
 * The same for a transaction whose fee someone else pays (an x402 payment, an Amazon order). Its id is that party's signature, which this
 * kit never saw or which can change; ours is one of its other signatures. So the wallet's own transactions are read, in the blocks where
 * this one could have landed.
 */
async function lookUpPayment(r, wallet, payerSignature, from, to) {
  const list = [];
  const known = new Set();
  // A page can be cut short (an RPC's own cap, a node missing part of its index), so its length says nothing. Older ones are asked for
  // until one entry is from before the time asked about: only then is "it is not in the list" about all of that time.
  let reached = false;
  for (let page = 0; page < MAX_PAGES && !reached; page++) {
    const before = list.at(-1)?.signature;
    const got = await askRpc(() => r.getSignaturesForAddress(address(wallet), { limit: HISTORY_PAGE, commitment: "finalized", ...(before ? { before } : {}) }));
    if (!Array.isArray(got)) throw new Error("the RPC did not list the wallet's transactions");
    if (!got.length) break;
    for (const e of got) {
      if (known.has(e.signature)) throw new Error("the RPC listed the same transaction twice");
      if (list.length && BigInt(e.slot) > BigInt(list.at(-1).slot)) throw new Error("the RPC's list of the wallet's transactions is out of order");
      known.add(e.signature);
      list.push(e);
    }
    const { slot } = list.at(-1);
    reached = Number(slot) < from || (await heightAt(r, slot)) < from; // a block's height is never above its slot
  }
  /** How many entries, newest first, are above height `h`. */
  const above = async (h) => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((await heightAt(r, list[mid].slot)) > h) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const end = await above(from - 1);
  const windowed = list.slice(to === null ? 0 : await above(to), end);
  if (windowed.length > MAX_OPENED) return { state: "weak", why: "the wallet has too many transactions in that time to open each one" };
  for (const e of windowed) {
    const tx = await askRpc(() => r.getTransaction(e.signature, { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 0 }));
    if (!Array.isArray(tx?.transaction?.signatures)) throw new Error("the RPC did not give one of the wallet's transactions");
    if (!tx.transaction.signatures.includes(payerSignature)) continue;
    return tx.meta?.err ? { state: "failed", why: jsonErr(tx.meta.err), tx: e.signature } : tx.meta ? { state: "landed", tx: e.signature } : { state: "seen" };
  }
  if (reached) return { state: "none" };
  return { state: "weak", why: list.length >= HISTORY_PAGE * MAX_PAGES ? "the wallet has too many transactions since then to read them all" : "its list of the wallet's transactions does not reach back past the time asked about, so the payment could be missing from it" };
}

/** What one RPC says: landed | failed | seen | none (a "none" that can count as proof) | weak (one that cannot). */
async function askSolana(r, look, expires) {
  if ((await askRpc(() => r.getGenesisHash())) !== SOLANA_GENESIS) return { state: "weak", why: "it is not on Solana mainnet" };
  // The height first, the lookup after it: then "not found" covers everything up to that height.
  const height = expires === null ? null : heightOf(await askRpc(() => r.getBlockHeight({ commitment: "finalized" })));
  const seen = await look(r);
  if (seen.state !== "none") return seen;
  if (expires === null) return { state: "weak", why: "it has no such transaction, and the height at which it expires was not recorded" };
  if (height === null || height <= expires + HEIGHT_MARGIN) return { state: "weak", why: "it has no such transaction, but the transaction may still land" };
  if (!(await reachesBack(r, expires - MAX_BLOCKHASH_LIFETIME_BLOCKS - HEIGHT_MARGIN))) return { state: "weak", why: "it has no such transaction, but its history does not reach back that far" };
  return { state: "none", height };
}

/** The kinds whose fee this wallet always pays: the kit builds the transaction so, or refuses it. For the others the ledger has to say so. */
const PAYS_ITS_OWN_FEE = ["send", "checkout", "swap"];
/** Is the recorded id this wallet's own signature, which nobody else can change? */
const idIsOurs = (o) => {
  const recorded = o.lines.map((l) => l.agent_pays_fee).filter((v) => v !== undefined && v !== null);
  return recorded.length ? recorded.every((v) => v === true) : PAYS_ITS_OWN_FEE.includes(o.kind);
};
const OTHER_ID = "it has no such transaction under the recorded id, but someone else pays its fee (or an older version of this kit did not record who does) and can land the same payment under another id";

async function judgeSolana(o, wallet, deps) {
  const x402 = o.kind === "x402";
  const ours = !x402 && idIsOurs(o);
  const field = x402 ? "payer_signature" : "tx";
  const lines = o.lines.filter((l) => typeof l[field] === "string");
  const sigs = [...new Set(lines.map((l) => l[field]))];
  if (!sigs.length) return hold("no signature was recorded, so there is nothing to look up; that is not proof that nothing was sent");
  const own = [...new Set(o.lines.map((l) => l.payer_signature).filter((s) => typeof s === "string"))]; // this wallet's signature on it
  if (sigs.length > 1 || own.length > 1) return hold("the ledger names more than one transaction for it");
  const [sig] = sigs;
  const heights = [...new Set(lines.map((l) => heightOf(l.expires_by_height)).filter(Boolean))];
  const expires = heights.length ? Math.max(...heights) : null;
  if (x402 && expires === null) return hold("the height at which the payment expires was not recorded (an older version of this kit signed it), so the wallet's transactions cannot be searched for it");
  const byOwnSignature = (r) => lookUpPayment(r, wallet, own[0], expires - MAX_BLOCKHASH_LIFETIME_BLOCKS - HEIGHT_MARGIN, expires + HEIGHT_MARGIN);
  const look = async (r) => {
    if (x402) return byOwnSignature(r);
    const byId = await lookUpSignature(r, sig);
    if (ours || byId.state === "landed" || byId.state === "seen") return byId;
    return own.length && expires !== null ? byOwnSignature(r) : { state: "weak", why: OTHER_ID };
  };

  // All at once: a silent one must not take the time the other needs.
  const rpcs = (deps.solana ?? defaultSolana)();
  if (rpcs.length && rpcs.every(({ name }) => isHung(solanaRpcName(name)))) return skipped("Solana");
  const answers = await Promise.all(
    rpcs.map(async ({ name, r }) => {
      const who = solanaRpcName(name);
      if (isHung(who)) return { name, state: "weak", why: "it left a question unanswered earlier in this run, so it was not asked again" };
      try {
        return { name, ...(await asking(who, () => askSolana(r, look, expires))) };
      } catch (err) {
        return { name, state: "weak", why: `it gave no usable answer (${said(err)})` };
      }
    }),
  );
  const of = (state) => answers.filter((a) => a.state === state);
  if (of("landed").length && of("failed").length) return hold("two Solana RPCs disagree about whether the transaction went through");
  if (of("landed").length) return landed(o, "confirmed on Solana", { proof: "signature_confirmed", tx: of("landed")[0].tx ?? sig });
  if (of("seen").length) return hold("Solana knows the transaction, but it is not final yet; run this again in a minute", null, true);
  if (of("failed").length) {
    const [f] = of("failed");
    const others = answers.filter((a) => a.state !== "failed");
    if (others.length) return hold(`${f.name} says the transaction failed, and ${others.map((a) => `${a.name} does not confirm it (${a.why ?? "it has no record of it"})`).join(", ")}`, null, true);
    return noEffect(`the transaction failed on Solana (${f.why}); the payment did not move${ours ? "; the network fee was still paid" : ", and this wallet paid no network fee"}`, { proof: "signature_failed", tx: f.tx ?? sig });
  }
  if (of("weak").length || !answers.length) return hold(of("weak").map((a) => `${a.name}: ${a.why}`).join("; ") || "no Solana RPC to ask");
  if (new Set(answers.map((a) => a.name)).size < 2) return hold(`${answers[0].name} has no such transaction and it can no longer land, but one RPC's "not found" is not proof; set SATO_AGENT_SOLANA_RPC to a second provider's RPC and run this again`, SECOND_SOLANA_RPC);
  return noEffect(`the transaction never landed and no longer can (${answers.map((a) => a.name).join(" and ")} both have no record of it, past its last valid block)`, { proof: "expired_not_found", ...(x402 ? {} : { tx: sig }), expires_by_height: expires, block: Math.min(...answers.map((a) => a.height)) });
}

// ---------------------------------------------------------------- waiting at an outside signer

/** A request a signer has not answered (src/signers/sign.js holdOpen), with no signature of it recorded: the chain has nothing to say. */
const atSigner = (o) => typeof o.row.signer_state === "string" && !o.lines.some((l) => !isApproval(l) && (typeof l.tx === "string" || typeof l.payer_signature === "string" || l.auth_nonce));

/** The unfinished spends that are waiting on an outside signer, as `sign pending` lists them. */
export const signerPending = (ledger = read()) =>
  unfinishedSpends(ledger)
    .filter(atSigner)
    .map(({ id, kind, chain, usd, first_ts, row }) => ({ id, kind, chain: chain ?? DEFAULT_EVM_CHAIN, usd, first_ts, signer: row.signer, state: row.signer_state, ref: row.signer_ref ?? null }));

/** The one waiting request `given` names (its id, or at least 8 characters of its start), or null. */
export function findAtSigner(given, ledger = read()) {
  const list = signerPending(ledger);
  const some = list.filter((p) => p.id === given || (given.length >= 8 && p.id.startsWith(given)));
  return some.length === 1 ? some[0] : null;
}

/**
 * `sign release`, after the owner's approval: stop counting one request still open at an outside signer. It is NOT proof that
 * nothing was signed, and the line says so. Written under the ledger lock, only for a request that is still waiting.
 */
export function releaseAtSigner(id) {
  return withLedgerLock(() => {
    const o = unfinishedSpends(trusted().ledger).find((x) => x.id === id && atSigner(x));
    if (!o) throw new PlainError("that request is no longer waiting on an outside signer; nothing was changed");
    release({ id }, "released by the owner with `sign release`; it is not proof that the signer did not sign or send it", { released_by: "owner" });
    return { id, job_id: o.row.job_id ?? null };
  });
}

/**
 * The adapter a waiting request was made with: the signer named on the ledger row, holding the address recorded there, whatever
 * is chosen today. null when it cannot be opened or shows another account. `deps.signer(family, chain)`: one handed in by code.
 */
async function signerOf(o, deps) {
  const chain = o.chain ?? DEFAULT_EVM_CHAIN;
  const family = isEvm(chain) ? "evm" : "svm";
  try {
    const adapter = deps.signer ? await deps.signer(family, chain) : await lookupSigner({ family, chain, signer: o.row.signer });
    if (adapter?.id !== o.row.signer) return null;
    const approved = o.row.signer_address;
    if (approved && adapter.address) {
      const shown = await adapter.address();
      const same = family === "evm" ? String(shown).toLowerCase() === String(approved).toLowerCase() : shown === approved;
      if (!same) return null;
    }
    return adapter;
  } catch {
    return null;
  }
}

/** What the signer says became of it. Only its own "refused" (declined, expired, turned down) gives the reservation back. */
async function judgeSigner(o, deps) {
  const who = `the ${clean(o.row.signer, 30)} signer`;
  const byHand = (why) => hold(`it was asked of ${who}, and ${why}: the owner has to approve or decline it there. It stays counted`, RESOLVE_AT_SIGNER);
  const ref = o.row.signer_ref;
  if (!ref) return byHand("it gave no reference to ask by");
  const adapter = await signerOf(o, deps);
  if (!adapter) return byHand("this command has no connection to that signer");
  if (!adapter.canLookup) return byHand("it cannot be asked what became of a request");
  const answer = await bounded(() => adapter.lookup(ref)).catch(() => ({ status: "dispatch_unknown" }));
  if (answer.signed) return hold(`${who} has signed it since, and this kit did not send it. The signature exists, so it stays counted`, RESOLVE_AT_SIGNER);
  if (answer.status === "refused") return noEffect(`${who} did not sign it (${answer.by}: ${clean(answer.reason, 200)}); this kit sent nothing`, { proof: "signer_refused" });
  if (answer.status === "awaiting_approval") return hold(`${who} is still waiting for approval`, RESOLVE_AT_SIGNER);
  if (answer.status === "sent") return hold(`${who} says it sent it (reference ${clean(answer.ref, 200)}); it stays counted`);
  return hold(`${who} cannot say what became of it; it stays counted`);
}

// ---------------------------------------------------------------- one spend

/**
 * The address a row's money left from, as recorded when it was reserved: never the wallet chosen today, which may be another.
 * null (held) for an outside wallet's row with no address. A row from before signers were recorded is the folder's own.
 */
const spentFrom = (o, own) => o.row.signer_address ?? (o.row.signer && o.row.signer !== "local" ? null : (own ?? null));

async function judge(o, ledger, wallet, deps) {
  if (!statusOf(o.kind).unfinished.includes(o.status)) return hold(`its status "${clean(o.status, 40)}" is not one this version knows`);
  // The status its row starts with: `submitted` for a spend, `signed` for a registration file.
  if (o.lines.filter((l) => l.status === o.lines[0].status).length !== 1) return hold("the ledger reserves it more than once");
  if (atSigner(o)) return judgeSigner(o, deps);
  if (!wallet) return hold("this folder has no sealed wallet, so there is no address to compare with");
  const chain = o.chain ?? DEFAULT_EVM_CHAIN;
  if (!isKnownChain(chain)) return hold(`the ledger names a chain this version does not know (${clean(chain, 30)})`);
  const from = spentFrom(o, isEvm(chain) ? wallet.evm : wallet.solana);
  if (!from) return hold("it was asked of another wallet and the ledger records no address for it, so nothing can be proven from a chain; it stays counted");
  try {
    if (!isEvm(chain)) return await judgeSolana(o, from, deps);
    if (isHung(chain)) return skipped(labelOf(chain));
    return await asking(chain, () => (o.kind === "x402" ? judgeAuthorization(o, from, deps) : judgeEvm(o, ledger, from, deps)));
  } catch (err) {
    return hold(`${getChain(chain).label} could not be asked (${said(err)})`);
  }
}

/** The folder as it is, or Refused: on a ledger that does not match its seal, or has a line nobody can read, nothing is written. */
function trusted() {
  const s = snapshot();
  if (s.problems.length) throw new Refused(s.problems);
  const ledger = read();
  if (ledger.bad.length) throw new Refused([{ rule: "ledger_unreadable", limit: null, observed: ledger.bad, message: `the spend ledger has unreadable line(s) ${ledger.bad.join(", ")}; nothing is reconciled until the owner looks at ${paths.ledger()}` }]);
  return { ledger, wallet: s.wallet };
}

/** Write a verdict, under the ledger lock and only if the spend's lines are still the ones it was reached on. */
function settle(o, v) {
  return withLedgerLock(() => {
    const now = trusted().ledger.rows.filter((r) => r?.id === o.id);
    if (now.length !== o.lines.length) return hold("its ledger row changed while it was being looked up; run this again");
    const more = { ...v.proof, ...settledAllowance(o.row, v.status), reconciled: true };
    if (v.status === "failed") {
      release({ id: o.id }, v.reason, more);
      if (o.kind === "x402") dropKept(o.id); // the signed payment kept for its answer can never be used now
    } else record({ id: o.id, status: v.status, ...more });
    return v;
  });
}

/**
 * The same judgement for ONE spend, asked by the command that just signed it (src/base.js, src/solana.js) when a refusal, an error or a
 * replacement came back: is there already proof that it can never move money? Asks again every `pollMs`, at most `polls` more times and
 * only while the proof may be seconds away. Proof is written down (`failed`), and nothing else is: a payment that landed is returned for
 * the command to record. Never throws. Returns the verdict ({ status, reason, … }; status null = the row stays as it is).
 */
export async function proveNow(id, { polls = 0, pollMs = 2_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), ...deps } = {}) {
  const once = async () => {
    const { ledger, wallet } = trusted();
    const o = [...unfinishedSpends(ledger), ...unfinishedFiles(ledger)].find((x) => x.id === id);
    if (!o) return hold("the ledger has no unfinished spend with that id");
    const v = await judge(o, ledger, wallet, deps);
    return v.status === "failed" ? settle(o, v) : v;
  };
  try {
    return (
      await run.run({ until: Date.now() + polls * pollMs + CALL_MS, spendMs: polls * pollMs + CALL_MS }, () =>
        oneSpend(async () => {
          let v = await once();
          for (let i = 0; i < polls && !v.status && v.soon && timeLeft() > 0; i++) {
            await sleep(pollMs);
            v = await once();
          }
          return v;
        }),
      )
    ).v;
  } catch (err) {
    return hold(`it could not be looked up (${said(err)})`);
  }
}

/** `list` from a place chosen anew each time, and round to it again. `inOrder` puts one result for each of them back in the list's order. */
function goRound(list, { start = (n) => Math.floor(Math.random() * n) }) {
  const from = list.length ? start(list.length) : 0;
  const cut = list.length - from;
  return { round: [...list.slice(from), ...list.slice(0, from)], inOrder: (out) => [...out.slice(cut), ...out.slice(0, cut)] };
}

// ---------------------------------------------------------------- perps

async function settlePerps(open, wallet, deps) {
  const out = [];
  const entry = (o, v, looked_at = true) => ({ id: o.id, kind: PERP_KIND, chain: null, network: o.network ?? null, usd: null, notional_usd: Number(o.notional_usd) || 0, was: o.status, status: v.status, reason: v.reason, proof: v.status ? "order_status" : null, looked_at, ...(v.skipped ? { skipped: v.skipped } : {}) });
  const say = (o, v) => out.push(entry(o, v));
  if (!open.length) return out;
  if (timeLeft() <= 0) return open.map((o) => entry(o, hold(OUT_OF_TIME), false));
  try {
    await withLock(
      async () => {
        // Read again under the perps lock: the command that placed one may have finished it meanwhile.
        const { round, inOrder } = goRound(perpOrders(trusted().ledger).filter((x) => PERP_UNRESOLVED.includes(x.status)), deps);
        for (const o of round) {
          if (o.status === "reserved") say(o, hold("no signed order was recorded; the next perps command settles it"));
          else if (o.network !== "mainnet" && o.network !== "testnet") say(o, hold("the ledger does not say which Hyperliquid network it was for"));
          else if (!(o.account ?? wallet?.evm)) say(o, hold("this folder has no sealed wallet, so there is no account to ask about"));
          else if (timeLeft() <= 0) out.push(entry(o, hold(OUT_OF_TIME), false));
          else {
            const who = `Hyperliquid ${o.network}`;
            if (isHung(who)) {
              out.push(entry(o, skipped(who), false));
              continue;
            }
            const hl = (deps.hl ?? ((network) => hlClient({ network })))(o.network);
            // The account the order was placed for (an older row has none: it was the folder's own).
            const account = o.account ?? wallet.evm;
            // "Hyperliquid has no such order" is final only once ITS clock, not this computer's, is past the order's expiry.
            const { v: r } = await oneSpend(() =>
              asking(who, async () => {
                const venueNow = await bounded(() => hyperliquidTime(hl, account)).catch(() => -Infinity);
                return bounded(() => readOrderStatus(hl, account, o, venueNow)).catch(() => null);
              }),
            );
            if (!r && timeLeft() <= 0) out.push(entry(o, hold(OUT_OF_TIME), false));
            else if (!r) say(o, hold("Hyperliquid's order status does not say what became of it yet"));
            else {
              trusted(); // never a line on a folder that stopped matching its seal
              recordPerp({ id: o.id, ...r, checked_by: "orderStatus", reconciled: true });
              say(o, { status: r.status, reason: `Hyperliquid's order status: ${r.status.replaceAll("_", " ")}` });
            }
          }
        }
        out.splice(0, out.length, ...inOrder(out));
      },
      { name: "perps", waitMs: deps.perpsWaitMs ?? 5_000 },
    );
  } catch (err) {
    if (!(err instanceof LockTimeout)) throw err;
    return open.map((o) => entry(o, hold("another perps command is running; run this again when it has finished")));
  }
  return out;
}

// ---------------------------------------------------------------- the command

/**
 * Look up every unfinished spend and record what is proven, each as soon as it is known: first those still inside the 24-hour total,
 * then the older ones and the registration files, which are in no total, then the perp orders. One spend gets SPEND_MS, a chain whose RPC
 * left a question unanswered is not asked again, and the whole run stops after RUN_MS.
 * Slow spends that do answer cannot keep the same others waiting on every run: a sixth of the time is kept for the older ones and a
 * sixth for the perps, when there are any, and each run starts at another spend of a group and goes round (`start`). It asks nothing twice.
 * Returns { checked, resolved, settled, not_looked_at, unfinished, spends }: `resolved` spends got an outcome, `settled` are the payments
 * among them that went through, `not_looked_at` ran out of time or were skipped (`skipped` names the chain that did not answer).
 * `spends` has one entry per spend, the oldest first in each group, with `status` (what was written, or null when it is still open) and a
 * plain `reason`; `unfinished` is unfinishedSummary() after.
 * deps (tests): evm(chain) a public client, solana() a list of { name, r }, hl(network), perpsWaitMs, runMs, spendMs, start(n) the place
 * of the spend to start at, of n, clock { now, setTimeout, clearTimeout } what runMs and spendMs are counted on.
 */
export const reconcile = (deps = {}) => {
  const time = deps.clock ?? REAL_CLOCK;
  return run.run({ until: time.now() + (deps.runMs ?? RUN_MS), hung: new Set(), spendMs: deps.spendMs ?? SPEND_MS, clock: time }, () => lookAll(deps));
};

/** The part of a run kept for the older spends, and as much for the perps: 20 s of the 2 minutes each, one slow spend. */
const KEPT = 1 / 6;

/**
 * For a swap or bridge just proven failed: its token approval, when one was signed for it and not seen set back to 0. "May": the kit does
 * not read it here. The command itself does not say this (`proveNow`): it sets the approval back right after.
 */
function approvalNote(o, v) {
  if (v.status !== "failed" || (o.row.approve_tx && lc(v.proof.tx) === lc(o.row.approve_tx))) return ""; // the second: the approval itself is what failed
  return openApprovalNote({ ...o.row, kind: o.kind });
}

async function lookAll(deps) {
  const { ledger, wallet } = trusted();
  tidyKept(ledger);
  const { until: end } = run.getStore();
  const kept = (end - clock().now()) * KEPT;
  const counts = (o) => Date.now() - Date.parse(o.first_ts) < DAY_MS;
  const open_ = unfinishedSpends(ledger);
  const [recent, older] = [open_.filter(counts), [...open_.filter((x) => !counts(x)), ...unfinishedFiles(ledger)]];
  const openPerps = perpOrders(ledger).filter((x) => PERP_UNRESOLVED.includes(x.status));
  const forPerps = openPerps.length ? kept : 0;
  const forOlder = older.length ? kept : 0;
  const group = async (list, until) => {
    const { round, inOrder } = goRound(list, deps);
    return inOrder(await run.run({ ...run.getStore(), until }, () => lookThrough(round, { ledger, wallet }, deps)));
  };
  const spendsOut = [...(await group(recent, end - forPerps - forOlder)), ...(await group(older, end - forPerps)), ...(await settlePerps(openPerps, wallet, deps))];
  const resolved = spendsOut.filter((s) => s.status);
  return {
    checked: spendsOut.filter((s) => s.looked_at).length,
    resolved: resolved.length,
    settled: resolved.filter((s) => ![PERP_KIND, FILE_KIND].includes(s.kind) && s.status !== "failed").length,
    not_looked_at: spendsOut.filter((s) => !s.looked_at).length,
    unfinished: unfinishedSummary(),
    spends: spendsOut,
  };
}

/** Look up each of `list` in its order, until the time is up, and write down what is proven. */
async function lookThrough(list, { ledger, wallet }, deps) {
  const spendsOut = [];
  for (const o of list) {
    let v = hold(OUT_OF_TIME);
    let looked_at = false;
    if (timeLeft() > 0) {
      const one = await oneSpend(() => judge(o, ledger, wallet, deps));
      ({ v } = one);
      // Cut short by a time limit: what it says is about the clock, not about the spend.
      if (!v.status && timeLeft() <= 0) v = hold(OUT_OF_TIME);
      else if (!v.skipped) {
        looked_at = true;
        if (!v.status && one.cut) v = hold(TOO_SLOW);
      }
    }
    if (v.status) v = settle(o, { ...v, reason: `${v.reason}${approvalNote(o, v)}` });
    const after = { ...o.row, ...(v.status ? { status: v.status, reconciled: true } : {}) };
    spendsOut.push({
      id: o.id,
      kind: o.kind,
      chain: o.chain,
      usd: o.usd,
      was: o.status,
      status: v.status,
      reason: v.reason,
      proof: v.status ? v.proof.proof : null,
      looked_at,
      ...(v.skipped ? { skipped: v.skipped } : {}),
      ...(v.needs ? { needs: v.needs } : {}),
      ...(o.kind === "x402" ? { ...x402Facts(after), facts: x402FactsText(after), what_next: x402After(after) } : {}),
      ...(o.kind === FILE_KIND ? { agent_id: o.row.agent_id ?? null } : {}),
    });
  }
  return spendsOut;
}

const OUTCOME = { failed: "resolved, did not go through", confirmed: "settled", sent: "settled, the money left this wallet" };

/** The lines `reconcile` prints. "Settled" is only ever a payment that went through. */
export function reconcileLines(res) {
  if (!res.checked && !res.not_looked_at) return ["Nothing is unfinished: every spend in the ledger has a known outcome. Nothing was signed or sent."];
  const lines = [];
  for (const s of res.spends.filter((x) => x.looked_at)) {
    const amount = s.kind === PERP_KIND ? `$${money(s.notional_usd)} order` : s.kind === FILE_KIND ? `agent ${clean(s.agent_id ?? "not recorded", 80)}` : s.usd === null ? "no price" : `$${money(s.usd)}`;
    const where = s.kind === PERP_KIND ? `Hyperliquid${s.network ? ` ${clean(s.network, 10)}` : ""}` : isKnownChain(s.chain) ? labelOf(s.chain) : s.chain ? clean(s.chain, 20) : "";
    const outcome = !s.status ? "still unfinished" : s.kind === PERP_KIND ? `resolved, ${s.status.replaceAll("_", " ")}` : s.kind === FILE_KIND && s.status === "confirmed" ? "resolved, the registration file is written" : OUTCOME[s.status];
    lines.push(`${clean(s.id.slice(0, 8), 8)}  ${s.kind}  ${amount}${where ? `  ${where}` : ""}: ${outcome}. ${s.reason}`);
    if (s.kind === "x402") lines.push(`    ${s.facts}`, ...(s.what_next ? [`    ${s.what_next}`] : []));
    if (s.kind === "bridge" && s.status === "sent") lines.push("    this is the source leg only; `sato-agent bridge status` shows whether it arrived");
  }
  const back = res.spends.filter((s) => s.status === "failed").length;
  const u = res.unfinished;
  const left = [u.count ? `${spends(u.count)} ($${money(u.usd)}${u.unpriced ? `, ${u.unpriced} with no price` : ""})` : null, u.perps ? `${u.perps} perp order${u.perps === 1 ? "" : "s"}` : null, u.registration_files ? filesOf(u.registration_files) : null].filter(Boolean).join(" and ");
  const files = res.spends.filter((s) => s.kind === FILE_KIND && s.status === "confirmed").length;
  const perps = res.resolved - res.settled - back - files;
  const parts = [res.settled ? `${res.settled} settled` : null, back ? `${back} did not go through (not in the 24-hour total)` : null, perps ? `${perps} perp order${perps === 1 ? "" : "s"}` : null, files ? `${filesOf(files)} written` : null].filter(Boolean).join(", ");
  lines.push(`${res.resolved} resolved${parts ? `: ${parts}` : ""}; ${left || "none"} left. Nothing was signed or sent.`);
  const silent = [...new Set(res.spends.map((s) => s.skipped).filter(Boolean))];
  const were = (n) => `${n} ${n === 1 ? "was" : "were"} not looked at`;
  for (const where of silent) lines.push(`${were(res.spends.filter((s) => s.skipped === where).length)}: ${where} did not answer. Running this again does not help while it does not; try later${where.startsWith("Hyperliquid") ? "" : ", or the owner can set another RPC for it"}.`);
  const late = outOfTime(res);
  if (late) lines.push(`${were(late)}: the run stopped at its time limit. ${res.resolved ? "Run `sato-agent reconcile` again." : "It settled nothing, so running it again at once can end the same way; try later."} Each run starts at another spend, so a later one can reach the rest.`);
  if (left) lines.push("What is left changes nothing in the 24-hour total. Do not send any of it again.");
  return lines;
}
