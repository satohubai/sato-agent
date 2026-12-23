// The part every signer adapter shares. An adapter gives its raw operations (tx, send, typed, message); this wraps each one so that
// every call ends in exactly one outcome (src/signers/types.js) and none of them throws:
//
//   - a missing operation is refused by name, never passed to another signer;
//   - the request is copied first, and what comes back is compared with the copy (src/signers/verify.js);
//   - the signer is called once. An error from a signer that may have broadcast is `dispatch_unknown`, never a refusal;
//   - a signer's own error text is never repeated (it can quote what it was given, a key included).
//
// An operation must look for the owner's stop (assertNotStopped, src/stop.js) as its last step before the signature. The thrown
// Refused becomes { status: "refused", by: "policy" } here. No spending limit is counted here: the caller reserves first
// (src/ledger.js), then asks for the signature.

import { getBase58Decoder } from "@solana/kit";
import { DamagedFile, PlainError, Refused } from "../errors.js";
import { clean } from "../text.js";
import { purposeRefusal } from "./purposes.js";
import { Rejection, takeRequest, verifyResult } from "./verify.js";

/** The interface's signing methods, by the name each raw operation has. */
export const METHODS = Object.freeze({ tx: "signTx", send: "sendTx", typed: "signTypedData", message: "signMessage" });
const CANNOT = Object.freeze({ tx: "sign a transaction", send: "sign and send a transaction", typed: "sign typed data", message: "sign a message" });
const STATES = ["ready", "needs-auth", "revoked", "unavailable"];
const OUTCOMES = ["signed", "sent", "awaiting_approval", "refused", "dispatch_unknown"];
const REFUSERS = ["policy", "person", "adapter"];
export const ENFORCERS = ["chain", "provider", "kit", "person"];
export const LIMIT_KINDS = ["per-tx", "window", "recipient", "contract", "chain", "expiry"];

/** How long a signer that is not on this machine may take to answer. A person may be approving on a phone. */
export const DEFAULT_TIMEOUT_MS = 120_000;

export const refused = (reason, by = "adapter") => ({ status: "refused", by, reason });
const unknown = (ref) => ({ status: "dispatch_unknown", ...(ref ? { ref } : {}) });

/** A third party's sentence, on one line, with anything long enough to be a key taken out. */
export const scrub = (text) =>
  clean(typeof text === "string" ? text : "", 2000)
    .replace(/[0-9a-fA-F]{64,}|[A-Za-z0-9+/=_-]{60,}|(?:\d{1,3}\s*,\s*){15,}\d{1,3}/g, "[removed]")
    .slice(0, 200);

/** A provider's reference (a hash, a request id), or null. */
const safeRef = (ref) => (typeof ref === "string" && /^[A-Za-z0-9_.:\-/]{1,200}$/.test(ref) ? ref : null);
const isOutcome = (v) => v !== null && typeof v === "object" && OUTCOMES.includes(v.status);
const validCtx = (ctx) => typeof ctx?.requestId === "string" && ctx.requestId !== "" && typeof ctx?.intentDigest === "string" && ctx.intentDigest !== "";

class TimedOut extends Error {}
/** Names of the errors that leave open what an outside wallet did (src/signers/providers/). */
const SAYS_NOTHING = ["TimeoutError", "CommandFailed", "BadAnswer"];

/** `run`'s answer, or TimedOut after `ms`. `ms` null: no limit (a key on this machine). */
function within(run, ms) {
  const answer = Promise.resolve().then(run);
  if (ms === null) return answer;
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut()), ms);
  });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

/** The error and what it wraps (viem keeps the wallet's own error under `cause`). */
function causes(err) {
  const out = [];
  for (let e = err; e && out.length < 8; e = e.cause) out.push(e);
  return out;
}

/**
 * The outcome with the error it came from, kept where no listing or comparison of the outcome sees it, so a command can end with
 * the very error it would have thrown itself (src/signers/sign.js). Only the kit's own errors, or anything from the kit's own
 * wallet (`ownErrors`): a third party's error can quote what it was given and is never passed on.
 */
const withCause = (outcome, err) => Object.defineProperty(outcome, "cause", { value: err });

function fromError(err, kind, timeoutMs, ownErrors) {
  const outcome = fromSigner(err, kind, timeoutMs, ownErrors);
  const mine = ownErrors || err instanceof Refused || err instanceof PlainError || err instanceof DamagedFile;
  return mine && outcome.status === "refused" ? withCause(outcome, err) : outcome;
}

function fromSigner(err, kind, timeoutMs, ownWallet) {
  if (err instanceof Refused) return refused(err.refusals?.[0]?.message ?? "refused", "policy");
  if (err instanceof Rejection) return refused(err.message);
  const chain = causes(err);
  if (chain.some((e) => e.code === 4001 || e.name === "UserRejectedRequestError")) return refused("the request was declined in the wallet", "person");
  if (chain.some((e) => e.name === "ChainMismatchError")) return refused("the wallet is on a different chain; nothing was sent");
  if (kind === "send") return unknown();
  // A wallet outside the kit that was asked only to sign a transaction may still broadcast it itself: no answer in time, a
  // signer command that failed or an answer that cannot be read says nothing about what went out, so it is held and never
  // asked again. A refusal the signer states is an answer, not an error, and stays one. (A typed or text signature is nothing
  // a wallet can send.)
  if (kind === "tx" && !ownWallet && (err instanceof TimedOut || chain.some((e) => SAYS_NOTHING.includes(e.name)))) return unknown();
  if (err instanceof TimedOut) return refused(`the wallet did not answer within ${Math.round(timeoutMs / 1000)} s; the kit sent nothing`);
  // The kit's own errors are written for the owner and never hold a key. Anyone else's: the error's name only.
  if (err instanceof PlainError || err instanceof DamagedFile) return refused(err.message);
  const name = /^[A-Za-z]{1,60}$/.test(err?.name ?? "") ? err.name : "Error";
  return refused(`the wallet did not ${CANNOT[kind]} (${name})`);
}

/** The reference of a broadcast, from a signer's raw answer. */
function sentRef(family, answer) {
  const a = Array.isArray(answer) ? answer[0] : answer;
  if (family === "evm") {
    const hash = typeof a === "string" ? a : (a?.transactionHash ?? a?.hash);
    return typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash) ? hash : null;
  }
  const signature = typeof a === "string" ? a : a?.signature;
  if (signature instanceof Uint8Array) return signature.length === 64 ? getBase58Decoder().decode(signature) : null;
  return typeof signature === "string" && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature) ? signature : null;
}

/** The signed bytes or signature, from a signer's raw answer. */
function unwrap(family, kind, answer) {
  if (family === "evm") return answer;
  const a = Array.isArray(answer) ? answer[0] : answer;
  if (a instanceof Uint8Array) return a;
  return kind === "tx" ? a?.signedTransaction : a?.signature;
}

async function settle({ family, kind, request, address }, answer) {
  if (isOutcome(answer)) {
    const ref = safeRef(answer.ref);
    if (answer.status === "refused") return refused(scrub(answer.reason) || "the wallet refused", REFUSERS.includes(answer.by) ? answer.by : "adapter");
    if (answer.status === "dispatch_unknown") return unknown(ref);
    if (answer.status === "awaiting_approval") {
      if (ref) return { status: "awaiting_approval", ref };
      return kind === "send" ? unknown() : refused("the wallet says it is waiting for approval but gave no reference to ask by");
    }
    // Asked to sign only and it says it sent, or asked to send and it says it only signed: the kit cannot tell what went out.
    if (answer.status === "sent") return kind === "send" && ref ? { status: "sent", ref } : unknown(ref);
    if (kind === "send") return unknown(ref);
    answer = answer.payload;
  } else if (kind === "send") {
    const ref = sentRef(family, answer);
    return ref ? { status: "sent", ref } : unknown();
  }
  const signed = unwrap(family, kind, answer);
  const verdict = await verifyResult({ family, kind, request, address, signed });
  return verdict.ok ? { status: "signed", payload: signed } : verdict;
}

/** Only the four fields of a limit, and only ones of a known shape. */
export function limitReports(limits) {
  return (Array.isArray(limits) ? limits : [])
    .filter((l) => ENFORCERS.includes(l?.enforcedBy) && LIMIT_KINDS.includes(l?.kind))
    .map((l) => ({
      enforcedBy: l.enforcedBy,
      kind: l.kind,
      ...(typeof l.value === "string" ? { value: clean(l.value, 500) } : {}),
      ...(typeof l.readAt === "string" ? { readAt: clean(l.readAt, 40) } : {}),
    }));
}

/**
 * Make a SignerAdapter from raw operations.
 *
 *   id, family       "local", "external-evm", …; "evm" or "svm"
 *   address()        the account this adapter signs with
 *   current()        optional: the account the wallet shows now; another one than address() is refused before anything is asked
 *   chains           CAIP-2 ids
 *   custody, approval, limits()
 *   status()         optional; "ready" when absent
 *   facts            optional: who holds the key, who changes the rules, how to query, cancel and revoke (for describeSigner)
 *   ops              { tx?, send?, typed?, message?, lookup? }: each is called with a copy of the request, at most once
 *   timeoutMs        for each operation and lookup; null: none
 *   ownErrors        the kit's own wallet: its errors are the kit's own (see fromError)
 *   purposes         optional: the only purposes this key signs
 *
 * Each operation is called as op(request, { requestId, intentDigest, exempt }). `exempt` is set only when the request's purpose
 * allows it (src/signers/purposes.js): the operation then signs although the owner's stop is on.
 */
export function createAdapter({ id, family, address, current, chains, custody, approval, limits = () => [], status = () => "ready", facts, ops, timeoutMs = DEFAULT_TIMEOUT_MS, ownErrors = false, keyStore, purposes }) {
  /** Everything that must hold before a signer is asked: the account, the request, the chain. */
  async function prepare(kind, payload) {
    const mine = await address();
    // An EVM address is the same in either letter case; a Solana address is not.
    const fold = (a) => (family === "evm" ? String(a).toLowerCase() : String(a));
    if (current && fold(await current()) !== fold(mine)) throw new Rejection("the wallet now shows a different account than the one this signer was set up with");
    const request = takeRequest(family, kind, payload, mine);
    if (family === "evm" && (kind === "tx" || kind === "send") && !chains.includes(`eip155:${request.chainId}`)) throw new Rejection(`this wallet is not set up for chain ${request.chainId}`);
    return { family, kind, request, address: mine };
  }

  async function run(kind, payload, ctx) {
    let asked;
    try {
      if (!validCtx(ctx)) return refused("the request needs a requestId and an intentDigest");
      if (!ops[kind]) return refused(`this wallet cannot ${CANNOT[kind]}`);
      if (purposes && !purposes.includes(ctx.purpose)) return refused(`this key signs ${purposes.join(", ")} requests only`);
      asked = await prepare(kind, payload);
    } catch (err) {
      if (err instanceof PlainError || err instanceof DamagedFile || (ownErrors && !(err instanceof Rejection))) return withCause(refused(err.message), err);
      if (err instanceof Rejection) return refused(err.message);
      return refused("the request could not be checked, so the wallet was not asked");
    }
    // The shape is checked on the adapter's own copy, the one that is signed.
    const wrong = await purposeRefusal({ family, kind, request: asked.request, address: asked.address, ctx });
    if (wrong) return refused(wrong);
    const exempt = ctx.exempt;
    let answer;
    try {
      answer = await within(() => ops[kind](structuredClone(asked.request), { requestId: ctx.requestId, intentDigest: ctx.intentDigest, exempt }), timeoutMs);
    } catch (err) {
      return fromError(err, kind, timeoutMs, ownErrors);
    }
    try {
      return await settle(asked, answer);
    } catch {
      return kind === "send" || (kind === "tx" && !ownErrors) ? unknown() : refused("what came back could not be read; the kit sent nothing");
    }
  }

  /**
   * Ask what became of a pending or unknown request. A signature is only handed on when `asked` ({ op, payload, ctx }) says what
   * was requested and for what, and passes the same purpose check as a signature asked for now.
   */
  async function lookup(ref, asked) {
    const known = safeRef(ref);
    if (!ops.lookup) return refused("this wallet cannot look up a pending request");
    if (!known) return refused("that is not a reference this wallet gave");
    let answer;
    try {
      answer = await within(() => ops.lookup(known), timeoutMs);
    } catch {
      return unknown(known);
    }
    if (!isOutcome(answer)) return unknown(known);
    try {
      if (answer.status !== "signed") return await settle({ family, kind: "send" }, answer);
      const kind = Object.keys(METHODS).find((k) => METHODS[k] === asked?.op);
      if (!kind || kind === "send") return { ...refused("the wallet has a signature, but it cannot be checked without what was asked for ({ op, payload }); it was not used"), signed: true };
      const about = asked.ctx ?? {};
      if (purposes && !purposes.includes(about.purpose)) return { ...refused(`this key signs ${purposes.join(", ")} requests only`), signed: true };
      const prepared = await prepare(kind, asked.payload);
      const wrong = await purposeRefusal({ family, kind, request: prepared.request, address: prepared.address, ctx: about });
      if (wrong) return { ...refused(wrong), signed: true };
      return await settle(prepared, answer);
    } catch (err) {
      return err instanceof Rejection ? refused(err.message) : unknown(known);
    }
  }

  const adapter = {
    id,
    family,
    address: async () => address(),
    capabilities: async () => ({
      chains: [...chains],
      ...Object.fromEntries(Object.entries(METHODS).map(([kind, name]) => [name, Boolean(ops[kind])])),
      custody,
      approval: typeof approval === "function" ? await approval() : approval,
      limits: limitReports(await limits()),
    }),
    status: async () => {
      try {
        const s = await within(status, timeoutMs);
        return STATES.includes(s) ? s : "unavailable";
      } catch {
        return "unavailable";
      }
    },
    lookup,
    // False: the wallet cannot be asked what became of a request, and `lookup` says only that.
    canLookup: Boolean(ops.lookup),
    // Where the kit keeps the key, for a signer whose key the kit keeps.
    ...(keyStore ? { keyStore: async () => keyStore() } : {}),
    ...(facts ? { facts: Object.freeze({ ...facts }) } : {}),
  };
  for (const [kind, name] of Object.entries(METHODS)) adapter[name] = (payload, ctx) => run(kind, payload, ctx);
  return Object.freeze(adapter);
}
