// `reconcile`: what became of the spends that never got an answer. Every chain and venue here is a stub; a network request fails the test.
//
// The one write that can loosen a limit is `failed` (src/ledger.js totals()). So most of this file is answers that must NOT produce it:
// each `holds` case asserts that the ledger file is byte for byte the same and the 24-hour total has not moved.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getBase58Decoder } from "@solana/kit";
import { freshHome, ownFields } from "./helpers.js";

freshHome();
const { initWallet, addresses } = await import("../src/wallet.js");
const { Refused } = await import("../src/errors.js");
const { VALUE_KINDS, entries, perpOrders, read, record, recordPerp, release, spentLast24h } = await import("../src/ledger.js");
const { inspect } = await import("../src/integrity.js");
const { defaultStable, evmChain } = await import("../src/chains.js");
const { expiryCeiling } = await import("../src/solana.js");
const { paths, withLock } = await import("../src/store.js");
const { bridgeFacts, bridgeStatus, bridgeStatusLines } = await import("../src/bridge/run.js");
const { RECONCILE_NEXT, RUN_MS, SOLANA_GENESIS, SPEND_STATUS, defaultSolana, reconcile, reconcileLines, reconcileNext, unfinishedLine, unfinishedSpends, unfinishedSummary } = await import("../src/reconcile.js");
const { x402Facts } = await import("../src/x402-unfinished.js");

globalThis.fetch = async (url) => assert.fail(`a network request: ${url}`);
initWallet();
const ME = addresses().base;
const MY_SOL = addresses().solana;
const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");

let n = 0;
const hash = () => `0x${(++n).toString(16).padStart(64, "0")}`;
const sig = () => getBase58Decoder().decode(Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? 9 : (n * 31 + i * 7 + (i === 5 ? ++n : 0)) % 256)));
const ledgerText = () => readFileSync(paths.ledger(), "utf8");
const spent = () => spentLast24h().usd;

/** A spend left unfinished: its reservation, then the given lines. Returns its id. */
function open(kind, lines = [], first = {}) {
  const { id } = record({ kind, status: "submitted", chain: "base", asset: "USDC", usd: 3, to: "0xabc", ...first });
  for (const l of lines) record({ id, ...l });
  return id;
}
/** Close whatever a test left open, so tests do not see each other's rows. */
const closeAll = () => {
  for (const o of unfinishedSpends()) record({ id: o.id, status: SPEND_STATUS[o.kind].finished[0], test: "closed" });
};
const only = (res, id) => res.spends.find((s) => s.id === id);

/** reconcile() leaves the row alone: nothing written, the total the same, a reason given. */
async function holds(id, deps, reason, label = "") {
  const text = ledgerText();
  const total = spent();
  const r = only(await reconcile(deps), id);
  assert.equal(r.status, null, `${label} must stay unfinished: ${r.reason}`);
  assert.equal(r.proof, null);
  assert.match(r.reason, reason, label);
  assert.equal(ledgerText(), text, `${label}: nothing is written`);
  assert.equal(spent(), total, `${label}: the 24-hour total is unchanged`);
  return r;
}
/** reconcile() settles the row, moves the total by `delta`, and a second run changes nothing. */
async function settles(id, deps, status, proof, delta) {
  const total = spent();
  const r = only(await reconcile(deps), id);
  assert.equal(r.status, status, r.reason);
  assert.equal(r.proof, proof);
  assert.equal(Math.round((spent() - total) * 1e6) / 1e6, delta);
  const line = entries().filter((e) => e.id === id).at(-1);
  assert.equal(line.status, status);
  assert.equal(line.reconciled, true);
  assert.equal(line.proof, proof);
  const text = ledgerText();
  const again = await reconcile(deps);
  assert.equal(only(again, id), undefined, "a settled spend is not looked at again");
  assert.equal(ledgerText(), text, "a second run writes nothing");
  assert.deepEqual(inspect().problems, []);
  return r;
}

// ---------------------------------------------------------------- stubs

const blockHash = (num) => `0x${BigInt(num).toString(16).padStart(63, "0")}b`;
const FINALIZED = 1000n;
const NOW_S = 2_000_000_000n;
const notFound = () => Object.assign(new Error("could not be found"), { name: "TransactionReceiptNotFoundError" });

/** A public client over `txs`: { [hash]: { status, block, nonce, from, blockHash } }. Any other method is a TypeError, so held. */
function evm(txs = {}, over = {}) {
  const chainOf = { base: 8453 };
  return (chain) => ({
    getChainId: async () => chainOf[chain] ?? evmChain(chain).chainId,
    getTransactionReceipt: async ({ hash: h }) => {
      const t = txs[h];
      if (!t || t.status === undefined) throw notFound();
      return { transactionHash: h, from: t.from ?? ME, status: t.status, blockNumber: t.block ?? 900n, blockHash: t.blockHash ?? blockHash(t.block ?? 900n) };
    },
    getTransaction: async ({ hash: h }) => {
      if (!txs[h]) throw new Error("not found");
      return { hash: h, from: txs[h].from ?? ME, nonce: txs[h].nonce };
    },
    getBlock: async ({ blockTag, blockNumber }) => {
      const num = blockTag === "finalized" ? FINALIZED : blockTag === "latest" ? FINALIZED + 50n : blockNumber;
      return { number: num, hash: blockHash(num), timestamp: blockTag === "latest" ? NOW_S + 100n : NOW_S };
    },
    ...over,
  });
}

const EXPIRES = 5_000_000;
const HISTORY_FROM = EXPIRES - 151 - 300;
const send = (v) => ({ send: async () => (v instanceof Error ? Promise.reject(v) : typeof v === "function" ? v() : v) });

const OLD = { signature: "old", slot: 2, others: [] };
/** A Solana RPC. In this chain a block's height is its slot. `history`: the wallet's own transactions, newest first. */
function sol({ status = null, height = EXPIRES + 1000, first = 0, genesis = SOLANA_GENESIS, history = [], ...over } = {}) {
  return {
    getGenesisHash: () => send(genesis),
    getBlockHeight: () => send(height instanceof Error ? height : BigInt(height)),
    getFirstAvailableBlock: () => send(BigInt(first)),
    getBlock: (slot) => send({ blockHeight: slot }),
    getSignatureStatuses: () => send(status instanceof Error ? status : { value: [status] }),
    // Pages of at most `limit`, newest first, from after `before`. The last entry is one from long before any time asked about.
    getSignaturesForAddress: (who, { limit = 1000, before } = {}) => {
      assert.equal(who, MY_SOL);
      const all = [...history, OLD];
      const from = before ? all.findIndex((t) => t.signature === before) + 1 : 0;
      return send(all.slice(from, from + limit).map((t) => ({ signature: t.signature, slot: BigInt(t.slot) })));
    },
    getTransaction: (s) => {
      const t = history.find((x) => x.signature === s);
      return send(t.gone ? null : { transaction: { signatures: [s, ...t.others] }, meta: { err: t.err ?? null } });
    },
    ...over,
  };
}
const two = (a, b = a) => ({ solana: () => [{ name: "one.example", r: sol(a) }, { name: "two.example", r: sol(b) }] });

/**
 * A clock the test moves, for `deps.clock`: a run's and each spend's time limits are counted on it, so which spends were looked at
 * does not depend on how busy this machine is. Nothing else moves it: a stub that answers at once takes no time.
 */
function fakeClock() {
  const start = 1_800_000_000_000;
  let now = start;
  const timers = new Set();
  const earliest = () => [...timers].sort((a, b) => a.at - b.at)[0];
  /** `ms` go by: every time limit that comes up on the way is acted on, at its own time. */
  const pass = (ms) => {
    const to = now + ms;
    for (let next = earliest(); next && next.at <= to; next = earliest()) {
      timers.delete(next);
      now = next.at;
      next.fn();
    }
    now = to;
  };
  /** Nobody will answer: time goes by until the kit gives the question up. A kit that set no limit leaves the test unfinished. */
  const stall = () => void setImmediate(() => earliest() && pass(earliest().at - now));
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const timer = { at: now + ms, fn };
      timers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => void timers.delete(timer),
    pass,
    stall,
    never: () => (stall(), new Promise(() => {})),
    elapsed: () => now - start,
  };
}

// ---------------------------------------------------------------- the table

test("the status table covers every kind of spend, and every status the source writes for one", () => {
  assert.deepEqual(Object.keys(SPEND_STATUS).sort(), [...VALUE_KINDS, "perp"].sort());
  for (const [kind, t] of Object.entries(SPEND_STATUS)) {
    assert.deepEqual(t.finished.filter((s) => t.unfinished.includes(s)), [], `${kind}: a status is in one list only`);
    if (kind !== "perp") {
      assert.ok(t.finished.includes("failed"), kind);
      assert.ok(t.unfinished.includes("submitted"), kind);
    }
  }
  // Every status literal in the files that spend. A new one has to be placed in the table (or named here as not a spend's).
  const notSpends = { "base.js": ["registered", "register_sent"] };
  const files = { send: ["base.js", "solana.js", "send/evm.js", "send/solana.js"], checkout: ["checkout.js"], order: ["commerce.js"], swap: ["swap/evm.js", "swap/solana.js"], bridge: ["bridge/run.js"], x402: ["x402.js", "x402-solana.js"] };
  for (const [kind, list] of Object.entries(files)) {
    const known = [...SPEND_STATUS[kind].finished, ...SPEND_STATUS[kind].unfinished];
    for (const f of list) {
      for (const [call] of src(f).matchAll(/\brecord\(\{[^\n]*/g)) {
        if (/kind: "(register|register_uri|set_agent_wallet)"|step: "revoke"|allowance_/.test(call)) continue;
        for (const [, s] of call.matchAll(/status: (?:[^,"{}]*\? )?"([a-z_]+)"/g)) assert.ok(known.includes(s) || notSpends[f]?.includes(s), `${f} writes "${s}", which the ${kind} row of the table does not have`);
      }
    }
  }
});

test("an unknown status, two reservations or a chain this version does not know: held, never settled", async () => {
  const tx = hash();
  const reverted = { evm: evm({ [tx]: { status: "reverted", nonce: 1 } }) };
  await holds(open("send", [{ status: "from_the_future", tx, tx_nonce: 1 }]), reverted, /not one this version knows/);
  closeAll();
  const id = open("send", [{ status: "signed", tx, tx_nonce: 1 }]);
  record({ id, kind: "send", status: "submitted", chain: "base", usd: 3 });
  record({ id, status: "signed", tx });
  await holds(id, reverted, /more than once/);
  closeAll();
  await holds(open("send", [{ status: "signed", tx }], { chain: "moonchain" }), reverted, /does not know \(moonchain\)/);
  closeAll();
});

// ---------------------------------------------------------------- EVM

test("EVM: a successful receipt settles the spend as confirmed, and it keeps counting", async () => {
  for (const kind of ["send", "checkout", "order", "swap"]) {
    const tx = hash();
    await settles(open(kind, [{ status: "signed", tx, tx_nonce: 1 }]), { evm: evm({ [tx]: { status: "success", nonce: 1 } }) }, "confirmed", "receipt_success", 0);
  }
  const tx = hash();
  const r = await settles(open("bridge", [{ status: "pending", step: "order", tx, tx_nonce: 1 }], { chain_out: "arbitrum" }), { evm: evm({ [tx]: { status: "success", nonce: 1 } }) }, "sent", "receipt_success", 0);
  assert.equal(r.usd, 3);
});

test("EVM: a finalized revert is proof of no effect; the same revert before finality, or in a block the chain no longer has, is not", async () => {
  const tx = hash();
  const id = open("send", [{ status: "signed", tx, tx_nonce: 4 }]);
  await holds(id, { evm: evm({ [tx]: { status: "reverted", block: 1001n, nonce: 4 } }) }, /not final yet/, "above the finalized block");
  await holds(id, { evm: evm({ [tx]: { status: "reverted", blockHash: blockHash(7), nonce: 4 } }) }, /not final yet/, "another block at that height");
  await holds(id, { evm: evm({ [tx]: { status: "reverted", from: "0x000000000000000000000000000000000000dEaD", nonce: 4 } }) }, /another wallet/, "another wallet's");
  await holds(id, { evm: evm({ [tx]: { status: "weird", nonce: 4 } }) }, /does not say/, "no clear status");
  await holds(id, { evm: evm({ [tx]: { status: "reverted" } }, { getChainId: async () => 1 }) }, /another network \(chain id 1\)/, "wrong chain");
  await holds(id, { evm: evm({ [tx]: { status: "reverted" } }, { getBlock: async () => ({}) }) }, /could not be asked/, "no finalized block");
  await settles(id, { evm: evm({ [tx]: { status: "reverted", nonce: 4 } }) }, "failed", "receipt_reverted", -3);
});

test("EVM: 'not found', an error, no hash and a pruned RPC are not proof", async () => {
  const tx = hash();
  const id = open("swap", [{ status: "signed", step: "swap", tx, tx_nonce: 700 }]);
  await holds(id, { evm: evm({}) }, /no other finalized transaction .* used its nonce \(700\); it may still land/, "not found");
  await holds(id, { evm: evm({}, { getTransactionReceipt: async () => { throw new Error("fetch failed"); } }) }, /could not be asked \(fetch failed\)/, "an error");
  await holds(id, { evm: evm({}, { getTransactionReceipt: async () => null }) }, /could not be asked/, "an empty answer");
  await holds(id, { evm: evm({}, { getTransactionReceipt: async () => ({ transactionHash: hash(), from: ME, status: "reverted", blockNumber: 1n, blockHash: blockHash(1) }) }) }, /another transaction/, "the wrong receipt");
  await holds(id, { evm: () => { throw new Error("no RPC"); } }, /could not be asked/, "no client");
  closeAll();
  await holds(open("send"), { evm: evm({}) }, /no transaction was recorded.*not proof/, "no hash");
  closeAll();
  await holds(open("send", [{ status: "signed", tx: hash() }]), { evm: evm({}) }, /its nonce was not recorded/, "an older version's row");
  closeAll();
  await holds(open("send", [{ status: "signed", tx: hash(), tx_nonce: 1 }, { status: "signed", tx: hash(), tx_nonce: 1 }]), { evm: evm({}) }, /more than one transaction/, "two hashes");
  closeAll();
});

test("EVM: a nonce another finalized transaction of this wallet used is proof; anything less is not", async () => {
  const ours = hash();
  const other = hash();
  const otherId = open("send", [{ status: "signed", tx: other, tx_nonce: 41 }]);
  record({ id: otherId, status: "confirmed", tx: other });
  const id = open("send", [{ status: "signed", tx: ours, tx_nonce: 41 }]);
  const taken = { status: "success", nonce: 41 };
  await holds(id, { evm: evm({ [other]: { ...taken, block: 1001n } }) }, /no finalized block has it yet/, "not final");
  await holds(id, { evm: evm({ [other]: { ...taken, blockHash: blockHash(3) } }) }, /no finalized block has it yet/, "not in the chain's block");
  await holds(id, { evm: evm({ [other]: { ...taken, nonce: 40 } }) }, /may still land/, "the ledger is wrong about its nonce");
  await holds(id, { evm: evm({ [other]: { ...taken, from: "0x000000000000000000000000000000000000dEaD" } }) }, /may still land/, "another wallet");
  await holds(id, { evm: evm({ [other]: { nonce: 41 } }) }, /may still land/, "in the mempool only");
  // Our own receipt shows up between the first look and the last.
  let looks = 0;
  const base = evm({ [other]: taken })("base");
  await holds(id, { evm: () => ({ ...base, getTransactionReceipt: async ({ hash: h }) => (h === ours && ++looks > 1 ? { transactionHash: h, from: ME, status: "success", blockNumber: 1n, blockHash: blockHash(1) } : base.getTransactionReceipt({ hash: h })) }) }, /has a receipt now/, "landed meanwhile");
  const r = await settles(id, { evm: evm({ [other]: taken }) }, "failed", "nonce_used_by_another", -3);
  assert.match(r.reason, new RegExp(other));
  // Its own approval is a transaction of this wallet too, at another nonce: it says nothing about the swap's.
  const [approve, swap] = [hash(), hash()];
  const s = open("swap", [{ status: "approval_signed", step: "approve", tx: approve, approve_tx: approve, tx_nonce: 50 }, { status: "approved", step: "approve", approve_tx: approve }, { status: "signed", step: "swap", tx: swap, tx_nonce: 51 }]);
  await holds(s, { evm: evm({ [approve]: { status: "success", nonce: 50 } }) }, /may still land/, "its own approval");
  closeAll();
});

test("EVM: a swap or bridge that stopped at its token approval", async () => {
  for (const kind of ["swap", "bridge"]) {
    const tx = hash();
    const line = { status: "approval_signed", step: "approve", tx, approve_tx: tx, tx_nonce: 3 };
    const id = open(kind, [line], { chain_out: "arbitrum" });
    await holds(id, { evm: evm({ [tx]: { status: "success", nonce: 3 } }) }, /approval went through.*not proof/, "an approval is not the spend");
    await settles(id, { evm: evm({ [tx]: { status: "reverted", nonce: 3 } }) }, "failed", "receipt_reverted", -3);
    await holds(open(kind, [line, { status: "approved", approve_tx: tx }], { chain_out: "arbitrum" }), { evm: evm({}) }, /approval went through.*not proof/, "approved, then cut off");
    closeAll();
  }
});

// ---------------------------------------------------------------- x402

const auth = (over = {}) => ({ status: "signed", auth_from: ME, auth_nonce: hash(), auth_valid_before: Number(NOW_S) - 1, auth_asset: defaultStable("base").address, ...over });
const authState = (v) => ({ evm: evm({}, { readContract: async (q) => (assert.equal(q.functionName, "authorizationState"), assert.equal(q.blockNumber, FINALIZED + 50n), v instanceof Error ? Promise.reject(v) : v) }) });

test("x402 on an EVM chain: used is settled; unused is proof only once a finalized block is past validBefore", async () => {
  for (const last of [[], [{ status: "signed_unconfirmed" }], [{ status: "signed_unsettled", http_status: 402 }], [{ status: "signed_not_sent" }]]) {
    await settles(open("x402", [auth(), ...last]), authState(true), "confirmed", "authorization_used", 0);
    await settles(open("x402", [auth(), ...last]), authState(false), "failed", "authorization_expired_unused", -3);
  }
  // The latest block (NOW_S + 100) is past it, the finalized one (NOW_S) is not.
  const live = open("x402", [auth({ auth_valid_before: Number(NOW_S) + 1 })]);
  await holds(live, authState(false), /can still be until/, "not expired by finalized block time");
  await settles(live, authState(true), "confirmed", "authorization_used", 0);
  await settles(open("x402", [auth({ auth_valid_before: Number(NOW_S) })]), authState(false), "failed", "authorization_expired_unused", -3); // the contract asks for block time < validBefore
});

test("x402 on an EVM chain: weak answers leave it", async () => {
  const cases = [
    [auth(), authState(undefined), /did not say/, "an empty answer"],
    [auth(), authState("0x"), /did not say/, "not a boolean"],
    [auth(), authState(new Error("missing trie node")), /could not be asked/, "an RPC without that state"],
    [auth(), { evm: evm({}, { getChainId: async () => 1, readContract: async () => false }) }, /another network/, "wrong chain"],
    [auth(), { evm: evm({}, { readContract: async () => false, getBlock: async ({ blockTag }) => ({ number: blockTag === "latest" ? 10n : 1000n, timestamp: NOW_S }) }) }, /older than its finalized/, "a lagging latest block"],
    [auth({ auth_from: "0x000000000000000000000000000000000000dEaD" }), authState(false), /another wallet/, "another wallet's"],
    [auth({ auth_asset: "0x000000000000000000000000000000000000dEaD" }), authState(false), /a token this kit does not know/, "a contract the server could name"],
    [auth({ auth_valid_before: null }), authState(false), /incomplete/, "no validBefore"],
    [{ status: "signed" }, authState(false), /older version/, "an older version's row"],
  ];
  for (const [line, deps, reason, label] of cases) {
    await holds(open("x402", [line]), deps, reason, label);
    closeAll();
  }
  await holds(open("x402"), authState(false), /no signed authorization was recorded.*not proof/, "reserved only");
  closeAll();
  await holds(open("x402", [auth(), auth()]), authState(false), /more than one signed/, "two authorizations");
  closeAll();
});

test("x402: paid and delivered are separate facts", () => {
  const f = (r) => (({ payment_settled: a, service_delivered: b }) => [a, b])(x402Facts(r));
  assert.deepEqual(f({ status: "confirmed", http_status: 200 }), [true, true]);
  assert.deepEqual(f({ status: "confirmed", http_status: 500 }), [true, false]);
  assert.deepEqual(f({ status: "signed_unsettled", http_status: 200 }), [null, true]);
  assert.deepEqual(f({ status: "signed_unconfirmed" }), [null, null]);
  assert.deepEqual(f({ status: "failed" }), [false, null]);
  assert.equal(x402Facts({ status: "confirmed" }).payment_basis, "the server's receipt");
  assert.equal(x402Facts({ status: "confirmed", reconciled: true }).payment_basis, "the chain");
});

// ---------------------------------------------------------------- Solana

const S = { chain: "solana" };
const solRow = (kind = "send", over = {}) => open(kind, [{ status: "signed", tx: sig(), expires_by_height: EXPIRES, ...over }], S);

test("Solana: a signature the network knows settles it", async () => {
  for (const kind of ["send", "checkout", "order", "swap"]) await settles(solRow(kind), two({ status: { err: null, confirmationStatus: "finalized" } }), "confirmed", "signature_confirmed", 0);
  await settles(solRow("send", { expires_by_height: undefined }), two({ status: { err: null, confirmationStatus: "confirmed" } }, { status: new Error("down") }), "confirmed", "signature_confirmed", 0);
});

test("Solana: a finalized error settles it only when every configured RPC says so; one RPC alone is enough when it is the only one", async () => {
  const failed = { status: { err: { InstructionError: [0n, "Custom"] }, confirmationStatus: "finalized" } };
  const r = await settles(solRow(), two(failed), "failed", "signature_failed", -3);
  assert.match(r.reason, /the payment did not move; the network fee was still paid/);
  await settles(solRow(), { solana: () => [{ name: "one.example", r: sol(failed) }] }, "failed", "signature_failed", -3);
  const id = solRow();
  for (const [second, why, label] of [
    [{ status: new Error("429") }, /one\.example says the transaction failed, and two\.example does not confirm it \(it gave no usable answer \(429\)\)/, "no answer"],
    [{ genesis: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" }, /not on Solana mainnet/, "another network"],
    [{ height: EXPIRES }, /may still land/, "no such transaction yet"],
    [{}, /it has no record of it/, "no record of it at all"],
  ]) {
    await holds(id, two(failed, second), why, label);
    await holds(id, two(second, failed), /says the transaction failed/, `${label}, the other way round`);
  }
  closeAll();
});

test("Solana: the height is read before the lookup, so a transaction that lands in between is not missed", async () => {
  // The chain passes the transaction's last height while the RPC looks it up. "Not found" then says nothing about what landed after.
  const race = () => {
    let looked = false;
    const none = (v) => ({ send: async () => ((looked = true), v) });
    return sol({ getBlockHeight: () => ({ send: async () => BigInt(looked ? EXPIRES + 1000 : EXPIRES) }), getSignatureStatuses: () => none({ value: [null] }), getSignaturesForAddress: () => none([{ signature: "old", slot: 2n }]) });
  };
  const deps = { solana: () => [{ name: "one.example", r: race() }, { name: "two.example", r: race() }] };
  for (const cut of [solRow, paid, coSigned]) {
    await holds(cut(), deps, /may still land/);
    closeAll();
  }
});

// An id someone else can change is never proof by absence. A Solana transaction's id is its FEE PAYER's signature, and that party can sign
// the same message again and land it under another id.
const coSigned = (over = {}) => solRow("order", { payer_signature: sig(), agent_pays_fee: false, ...over });

test("Solana: an order whose fee someone else pays is looked up by this wallet's own signature, whatever id it landed under", async () => {
  const under = (id, over = {}) => ({ history: [{ signature: sig(), slot: EXPIRES - 20, others: [payerSig(id)], ...over }] });
  let id = coSigned();
  const other = under(id);
  assert.notEqual(other.history[0].signature, entries().find((e) => e.id === id && e.tx).tx);
  await settles(id, two(other), "confirmed", "signature_confirmed", 0);
  assert.equal(entries().filter((e) => e.id === id).at(-1).tx, other.history[0].signature, "the id it landed under is recorded");
  id = coSigned();
  await settles(id, two(under(id), {}), "confirmed", "signature_confirmed", 0); // one RPC that shows it is enough: it keeps counting
  id = coSigned();
  await settles(id, two({ status: { err: null, confirmationStatus: "finalized" } }), "confirmed", "signature_confirmed", 0); // under the recorded id
  id = coSigned();
  const failed = await settles(id, two(under(id, { err: "Custom" })), "failed", "signature_failed", -3);
  assert.match(failed.reason, /the payment did not move, and this wallet paid no network fee/);
  await settles(coSigned(), two({ history: [{ signature: sig(), slot: EXPIRES - 20, others: [sig()] }] }), "failed", "expired_not_found", -3);
  await settles(solRow("order", { payer_signature: sig(), agent_pays_fee: true }), two({}), "failed", "expired_not_found", -3); // the id is ours
});

test("an id someone else can change is never proof by absence, for any kind of spend", async () => {
  const gone = two({});
  for (const kind of ["send", "checkout", "order", "swap", "bridge"]) {
    await holds(solRow(kind, { agent_pays_fee: false }), gone, /under another id/, `${kind}, without this wallet's signature`);
    closeAll();
  }
  // An order from a version that did not record who pays the fee: only a "yes" counts.
  const old = solRow("order");
  await holds(old, gone, /under another id/, "an older version's order");
  await holds(old, two({ status: { err: "Custom", confirmationStatus: "finalized" } }), /under another id/, "an older version's order, and an error");
  await settles(old, two({ status: { err: null, confirmationStatus: "finalized" } }), "confirmed", "signature_confirmed", 0);
  for (const over of [{ expires_by_height: undefined }, { payer_signature: undefined }]) {
    await holds(coSigned(over), gone, /under another id/, JSON.stringify(Object.keys(over)));
    closeAll();
  }
  for (const [deps, why] of [[two({}, { first: HISTORY_FROM + 1 }), /history does not reach back/], [two({}, { getSignaturesForAddress: () => send(null) }), /no usable answer/], [two({}, { height: EXPIRES + 10 }), /may still land/]]) {
    await holds(coSigned(), deps, why);
    closeAll();
  }
  // Two lines that name two signatures of this wallet.
  const id = coSigned();
  record({ id, status: "signed", payer_signature: sig() });
  await holds(id, gone, /more than one transaction/);
  closeAll();
  // The kinds without such a line are the ones whose fee this kit pays itself, or checks that the wallet pays.
  assert.match(src("checkout.js"), /requireAgentFeePayer: true/);
  assert.match(src("swap/solana.js"), /"solana_swap\.fee_payer"/);
});

test("the Solana RPCs asked: the owner's and the public one, and one host twice is one", () => {
  const was = process.env.SATO_AGENT_SOLANA_RPC;
  const names = (url) => {
    if (url === undefined) delete process.env.SATO_AGENT_SOLANA_RPC;
    else process.env.SATO_AGENT_SOLANA_RPC = url;
    return defaultSolana().map((p) => p.name);
  };
  try {
    const [open] = names(undefined);
    assert.equal(names(undefined).length, 1);
    assert.deepEqual(names("https://rpc.example/key"), ["rpc.example", open]);
    assert.deepEqual(names(`https://${open.toUpperCase()}/another/path?key=1`), [open], "the same host under another address");
  } finally {
    if (was === undefined) delete process.env.SATO_AGENT_SOLANA_RPC;
    else process.env.SATO_AGENT_SOLANA_RPC = was;
  }
});

test("Solana: not found, past its last valid block, on two RPCs with history", async () => {
  await settles(solRow(), two({}), "failed", "expired_not_found", -3);
  await settles(solRow("swap"), two({}, { first: HISTORY_FROM }), "failed", "expired_not_found", -3);
});

test("Solana: every weaker 'not found' leaves it", async () => {
  const id = solRow();
  const landed = { status: { err: null, confirmationStatus: "finalized" } };
  const failed = { status: { err: "AccountInUse", confirmationStatus: "finalized" } };
  const cases = [
    [{ solana: () => [{ name: "one.example", r: sol() }] }, /one RPC's "not found" is not proof; set SATO_AGENT_SOLANA_RPC/, "one provider"],
    [{ solana: () => [{ name: "one.example", r: sol() }, { name: "one.example", r: sol() }] }, /one RPC's/, "one provider twice"],
    [{ solana: () => [] }, /no Solana RPC/, "no provider"],
    [two({}, { status: new Error("429") }), /two\.example: it gave no usable answer \(429\)/, "the second errs"],
    [two({}, { getSignatureStatuses: () => send({ value: [] }) }), /no usable answer/, "an empty answer"],
    [two({}, { height: EXPIRES }), /may still land/, "not past it"],
    [two({}, { height: EXPIRES + 300 }), /may still land/, "inside the margin"],
    [two({}, { height: new Error("x") }), /no usable answer/, "no height"],
    [two({}, { first: HISTORY_FROM + 1 }), /history does not reach back/, "a pruned RPC"],
    [two({}, { getFirstAvailableBlock: () => send(null), getBlock: () => send(null) }), /history does not reach back/, "no word on its history"],
    [two({}, { first: HISTORY_FROM + 5, getBlock: () => send(null) }), /no usable answer/, "no height for its oldest block"],
    [two({}, { genesis: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" }), /not on Solana mainnet/, "devnet"],
    [two({}, { status: { err: null, confirmationStatus: "processed" } }), /not final yet/, "processed"],
    [two({}, { status: { err: "x", confirmationStatus: "confirmed" } }), /not final yet/, "an error that is not final"],
    [two(landed, failed), /disagree/, "two answers"],
  ];
  for (const [deps, reason, label] of cases) await holds(id, deps, reason, label);
  closeAll();
  await holds(solRow("send", { expires_by_height: undefined }), two({}), /was not recorded/, "an older version's row");
  closeAll();
  await holds(solRow("send", { expires_by_height: undefined, last_valid_block_height: 10 }), two({}), /was not recorded/, "a height that may be the server's word is not used");
  closeAll();
  await holds(open("send", [], S), two({}), /no signature was recorded.*not proof/, "no signature");
  closeAll();
});

test("the height recorded for a transaction someone else built: our RPC's own height plus 151, or nothing (and never an error)", async () => {
  const at = (v) => expiryCeiling({ getBlockHeight: () => send(v) }, 50);
  assert.equal(await at(1000n), 1151);
  for (const v of [null, undefined, 0n, "x", new Error("429")]) assert.equal(await at(v), null);
  assert.equal(await expiryCeiling({ getBlockHeight: () => ({ send: () => new Promise(() => {}) }) }, 50), null, "an RPC that never answers");
});

const paid = (over = {}) => open("x402", [{ status: "signed", payer_signature: sig(), expires_by_height: EXPIRES, ...over }], S);
const payerSig = (id) => entries().find((e) => e.id === id && e.payer_signature).payer_signature;

test("x402 on Solana: found among the wallet's own transactions by our signature", async () => {
  const near = (id, over = {}) => ({ history: [{ signature: sig(), slot: EXPIRES + 900, others: [sig()] }, { signature: sig(), slot: EXPIRES - 20, others: [payerSig(id)], ...over }, { signature: sig(), slot: 100, others: [sig()] }] });
  let id = paid();
  const r = await settles(id, two(near(id)), "confirmed", "signature_confirmed", 0);
  assert.equal(r.payment_settled, true);
  assert.equal(r.payment_basis, "the chain");
  id = paid();
  await settles(id, two(near(id, { err: "Custom" })), "failed", "signature_failed", -3);
  id = paid();
  await settles(id, two({ history: [{ signature: sig(), slot: EXPIRES - 20, others: [sig()] }] }), "failed", "expired_not_found", -3);
});

test("x402 on Solana: weak answers leave it", async () => {
  const id = paid();
  const many = (from, count, step = 1) => Array.from({ length: count }, (_, i) => ({ signature: `many-${i}`, slot: from - i * step, others: [sig()] }));
  const cases = [
    [two({}, { getSignaturesForAddress: () => send(null) }), /no usable answer/, "no list"],
    [two({}, { history: [{ signature: sig(), slot: EXPIRES - 5, gone: true, others: [] }] }), /no usable answer/, "a transaction it does not give"],
    [two({}, { history: [{ signature: sig(), slot: 5, others: [] }, { signature: sig(), slot: 9, others: [] }] }), /out of order/, "an unordered list"],
    [two({}, { history: many(EXPIRES + 20_000, 5000) }), /too many transactions since/, "five full pages that end too early"],
    [two({}, { getSignaturesForAddress: () => send([]) }), /does not reach back past the time asked about/, "an empty list"],
    [two({}, { history: [{ signature: "new", slot: EXPIRES + 9, others: [] }], getSignaturesForAddress: (_w, { before } = {}) => send(before ? [] : [{ signature: "new", slot: BigInt(EXPIRES + 9) }]) }), /does not reach back past the time asked about/, "a short list with nothing older"],
    [two({}, { getSignaturesForAddress: () => send([{ signature: "new", slot: BigInt(EXPIRES + 9) }]) }), /listed the same transaction twice/, "an RPC that ignores `before`"],
    [two({}, { history: many(EXPIRES - 1, 150) }), /too many transactions in that time/, "too many to open"],
    [two({}, { first: HISTORY_FROM + 1 }), /history does not reach back/, "a pruned RPC"],
    [two({}, { height: EXPIRES + 10 }), /may still land/, "not expired"],
    [{ solana: () => [{ name: "one.example", r: sol() }] }, /one RPC's/, "one provider"],
  ];
  for (const [deps, reason, label] of cases) await holds(id, deps, reason, label);
  closeAll();
  await holds(paid({ expires_by_height: undefined, last_valid_block_height: 10 }), two({}), /expires was not recorded/, "an older version's row");
  closeAll();
});

// ---------------------------------------------------------------- perps

const T0 = 1_900_000_000_000;
const perp = (over = {}) => {
  const { id } = recordPerp({ status: "reserved", network: "mainnet", market: "BTC", notional_usd: 20, cloid: hash().slice(0, 34), ...over });
  return id;
};
const hl = (order, time = T0) => ({ hl: () => ({ clearinghouseState: async () => (time instanceof Error ? Promise.reject(time) : { time }), orderStatus: async () => (order instanceof Error ? Promise.reject(order) : order) }) });

test("perps: Hyperliquid's own order status, by its own clock", async () => {
  const before = spent();
  const id = perp();
  recordPerp({ id, status: "signed", expires_after: T0 - 600_000 });
  const unknown = { status: "unknownOid" };
  const cases = [
    [hl(new Error("down")), "an error"],
    [hl({}), "an empty answer"],
    [hl(unknown, new Error("no clock")), "no venue time: this computer's clock, years past the expiry or not, does not decide"],
    [hl(unknown, T0 - 700_000), "not expired by the venue's clock"],
  ];
  for (const [deps, label] of cases) {
    const text = ledgerText();
    assert.equal(only(await reconcile(deps), id).status, null, label);
    assert.equal(ledgerText(), text, label);
  }
  const r = only(await reconcile(hl(unknown)), id);
  assert.equal(r.status, "never_placed");
  assert.equal(perpOrders().find((o) => o.id === id).status, "never_placed");
  const filled = perp();
  recordPerp({ id: filled, status: "pending", expires_after: T0 });
  assert.equal(only(await reconcile(hl({ status: "order", order: { status: "filled", order: { origSz: "1", sz: "0", limitPx: "20", oid: 7 } } })), filled).status, "filled");
  const text = ledgerText();
  assert.equal((await reconcile(hl(unknown))).checked, 0);
  assert.equal(ledgerText(), text);
  assert.equal(spent(), before, "a perp order is not in the dollar total");
});

test("perps: a reservation with no order, no network, or a running perps command: left alone", async () => {
  const id = perp();
  assert.match(only(await reconcile(hl({ status: "unknownOid" })), id).reason, /no signed order/);
  recordPerp({ id, status: "signed", network: "elsewhere", expires_after: 1 });
  assert.match(only(await reconcile(hl({ status: "unknownOid" })), id).reason, /which Hyperliquid network/);
  recordPerp({ id, network: "mainnet", status: "signed" });
  await withLock(async () => assert.match(only(await reconcile({ ...hl({ status: "unknownOid" }), perpsWaitMs: 50 }), id).reason, /another perps command is running/), { name: "perps" });
  recordPerp({ id, status: "never_placed" });
});

// ---------------------------------------------------------------- the write

test("a row that changed while it was looked up is left alone", async () => {
  const tx = hash();
  const id = open("send", [{ status: "signed", tx, tx_nonce: 2 }]);
  const total = spent();
  const c = evm({ [tx]: { status: "reverted", nonce: 2 } })("base");
  const r = only(await reconcile({ evm: () => ({ ...c, getTransactionReceipt: async (q) => (record({ id, status: "signed", tx, note: "the running command" }), c.getTransactionReceipt(q)) }) }), id);
  assert.equal(r.status, null);
  assert.match(r.reason, /changed while it was being looked up/);
  assert.equal(spent(), total);
  closeAll();
});

test("a run has a time limit: oldest first, what was decided is saved, and the rest is counted as not looked at", async () => {
  closeAll();
  const [a, b, c] = [hash(), hash(), hash()];
  const ids = [a, b, c].map((tx, i) => open("send", [{ status: "signed", tx, tx_nonce: 90 + i }]));
  const done = evm({ [a]: { status: "success" }, [b]: { status: "success" }, [c]: { status: "success" } })("base");
  const asked = [];
  const slow = (clock = fakeClock()) => ({ clock, start: () => 0, evm: () => ({ ...done, getTransactionReceipt: (q) => (asked.push(q.hash), q.hash === b ? clock.never() : done.getTransactionReceipt(q)) }) });
  const clock = fakeClock();
  const res = await reconcile({ ...slow(clock), runMs: 150 });
  assert.equal(clock.elapsed(), 150, "it stops at the limit, not at the RPC's");
  assert.deepEqual(asked, [a, b], "oldest first; the last one is not asked about");
  assert.deepEqual(res.spends.map((s) => [s.id, s.status, s.looked_at]), [[ids[0], "confirmed", true], [ids[1], null, false], [ids[2], null, false]]);
  assert.deepEqual([res.checked, res.resolved, res.settled, res.not_looked_at, res.unfinished.count], [1, 1, 1, 2, 2]);
  assert.match(res.spends[1].reason, /time limit/);
  assert.equal(entries().filter((e) => e.id === ids[0]).at(-1).status, "confirmed", "what was decided is saved");
  assert.ok(reconcileLines(res).includes("2 were not looked at: the run stopped at its time limit. Run `sato-agent reconcile` again. Each run starts at another spend, so a later one can reach the rest."));
  assert.deepEqual([reconcileNext(res).by, reconcileNext(res).action, reconcileNext(res).args], ["agent", "reconcile", null], "running it again gets further");
  // Out of time before the first one was decided: running it again at once could go round in circles, so no step is named.
  const none = await reconcile({ ...slow(), runMs: 0 });
  assert.deepEqual([none.checked, none.resolved, none.not_looked_at], [0, 0, 2]);
  assert.equal(reconcileNext(none), null);
  const rest = await reconcile({ evm: () => done });
  assert.deepEqual([rest.resolved, rest.not_looked_at], [2, 0]);
  // Perps come last, and are counted the same way.
  const order = perp();
  recordPerp({ id: order, status: "signed", expires_after: 1 });
  const late = await reconcile({ hl: () => assert.fail("no time left"), runMs: 0 });
  assert.deepEqual([late.spends.map((s) => s.id), late.not_looked_at, late.checked], [[order], 1, 0]);
  const venue = fakeClock();
  const stuck = await reconcile({ clock: venue, hl: () => ({ clearinghouseState: async () => ({ time: T0 }), orderStatus: () => venue.never() }), runMs: 100 });
  assert.equal(stuck.not_looked_at, 1, "a venue that never answers");
  assert.equal(venue.elapsed(), 100, "given up when the run's time was up");
  assert.ok(RUN_MS >= 60_000 && RUN_MS <= 300_000);
  recordPerp({ id: order, status: "never_placed" });
});

test("a short page of the wallet's transactions is not the whole list: the payment on the next one is found", async () => {
  const id = paid();
  const list = [{ signature: sig(), slot: EXPIRES + 900, others: [sig()] }, { signature: sig(), slot: EXPIRES - 20, others: [payerSig(id)] }];
  const asked = [];
  const r = () => {
    const s = sol({ history: list });
    return { ...s, getSignaturesForAddress: (who, q) => (asked.push(q.before ?? null), s.getSignaturesForAddress(who, { ...q, limit: 1 })) };
  };
  await settles(id, { solana: () => [{ name: "one.example", r: r() }, { name: "two.example", r: r() }] }, "confirmed", "signature_confirmed", 0);
  assert.ok(asked.includes(list[0].signature) && asked.includes(list[1].signature), "asked again from the last one listed");
});

test("one slow spend does not take the time of the others, and a chain that does not answer is asked once", async () => {
  closeAll();
  const clock = fakeClock();
  const never = () => clock.never();
  const line = () => [{ status: "signed", tx: hash(), tx_nonce: 200 + n }];
  const [stuck, second, elsewhere] = [open("send", line()), open("send", line()), open("send", line(), { chain: "polygon" })];
  const asked = [];
  const deps = { clock, spendMs: 120, start: () => 0, evm: (chain) => ({ ...evm({ [entries().find((e) => e.id === elsewhere && e.tx).tx]: { status: "success" } })(chain), ...(chain === "base" ? { getChainId: never, getTransactionReceipt: never } : {}), asked: asked.push(chain) }) };
  const res = await reconcile(deps);
  assert.equal(clock.elapsed(), 120, "one spend's share went on the silent chain, and nothing else waited");
  assert.equal(only(res, elsewhere).status, "confirmed", "another chain is still looked at");
  assert.match(only(res, stuck).reason, /took more than 20 s, so it was given up to leave time for the others/);
  assert.deepEqual([only(res, stuck).looked_at, only(res, second).looked_at, only(res, second).skipped], [true, false, "Base"]);
  assert.match(only(res, second).reason, /Base left a question unanswered earlier in this run, so it was not asked again/);
  assert.equal(asked.filter((c) => c === "base").length, 1);
  assert.deepEqual([res.checked, res.not_looked_at], [2, 1]);
  const text = reconcileLines(res).join("\n");
  assert.match(text, /1 was not looked at: Base did not answer\. Running this again does not help while it does not; try later/);
  assert.doesNotMatch(text, /Run `sato-agent reconcile` again/);
  assert.equal(reconcileNext(res), null, "no step that would not help");
  // An RPC that is slow but answers is not skipped.
  const slow = evm({})("base");
  const answering = fakeClock();
  const late = await reconcile({ clock: answering, spendMs: 400, evm: () => ({ ...slow, getTransactionReceipt: async () => (answering.pass(20), Promise.reject(notFound())) }) });
  assert.deepEqual(late.spends.map((s) => s.looked_at), [true, true]);
  closeAll();
  // Hyperliquid too.
  const orders = [perp(), perp()];
  for (const id of orders) recordPerp({ id, status: "signed", expires_after: 1 });
  const p = await reconcile({ clock, spendMs: 120, start: () => 1, hl: () => ({ clearinghouseState: never, orderStatus: never }) });
  assert.deepEqual(p.spends.map((s) => [s.id, s.looked_at]), [[orders[0], false], [orders[1], true]], "it started at the second one, and lists them in order");
  assert.match(reconcileLines(p).join("\n"), /1 was not looked at: Hyperliquid mainnet did not answer/);
  for (const id of orders) recordPerp({ id, status: "never_placed" });
});

test("spends still in the 24-hour total are looked at first, the oldest first in each group", async () => {
  closeAll();
  const at = (h) => ({ ts: new Date(Date.now() - h * 3_600_000).toISOString() });
  const ids = [40, 30, 5, 1].map((h) => open("send", [{ status: "signed", tx: hash(), tx_nonce: 300 + h }], at(h)));
  const res = await reconcile({ evm: evm({}) });
  assert.deepEqual(res.spends.map((s) => s.id), [ids[2], ids[3], ids[0], ids[1]]);
  // The run stops on the third one: the two that count were looked at. It settled nothing, and says that another run may not either.
  let looked = 0;
  const c = evm({})("base");
  const clock = fakeClock();
  const cut = await reconcile({ clock, runMs: 200, start: () => 0, evm: () => (++looked > 2 ? { ...c, getTransactionReceipt: () => clock.never() } : c) });
  assert.equal(clock.elapsed(), 200);
  assert.deepEqual(cut.spends.map((s) => s.looked_at), [true, true, false, false]);
  assert.ok(reconcileLines(cut).includes("2 were not looked at: the run stopped at its time limit. It settled nothing, so running it again at once can end the same way; try later. Each run starts at another spend, so a later one can reach the rest."));
  assert.equal(reconcileNext(cut), null);
  closeAll();
});

test("a slow \"not found\" is an answer: the chain is not taken for silent, and its other spends are looked at", async () => {
  closeAll();
  const ids = [410, 411].map((nonce) => open("send", [{ status: "signed", tx: hash(), tx_nonce: nonce }]));
  const base = evm({})("base");
  const late = (err, clock = fakeClock()) => ({ clock, spendMs: 1_000, start: () => 0, evm: () => ({ ...base, getTransactionReceipt: async () => (clock.pass(300), Promise.reject(err())) }) }); // silent = 250 ms here
  const res = await reconcile(late(notFound));
  assert.deepEqual(ids.map((id) => only(res, id).looked_at), [true, true]);
  assert.match(only(res, ids[0]).reason, /has no receipt/);
  // An error after as long says nothing: that is still a chain that did not answer.
  const down = await reconcile(late(() => new Error("503")));
  assert.deepEqual(ids.map((id) => only(down, id).skipped ?? null), [null, "Base"]);
  closeAll();
});

test("slow spends that do answer never keep the older ones and the perps from being looked at, and each run starts at another spend", async () => {
  closeAll();
  const old = open("send", [{ status: "signed", tx: hash(), tx_nonce: 420 }], { ts: new Date(Date.now() - 30 * 3_600_000).toISOString() });
  const ids = Array.from({ length: 11 }, (_, i) => open("send", [{ status: "signed", tx: hash(), tx_nonce: 421 + i }]));
  const order = perp();
  recordPerp({ id: order, status: "signed", expires_after: 1 });
  const base = evm({})("base");
  // At least three questions a spend, 100 ms each: the eleven that count need more than the whole run.
  const slow = (clock = fakeClock()) => {
    const after = (fn) => async (q) => (clock.pass(100), fn(q));
    return { clock, spendMs: 1_200, evm: () => ({ ...base, getChainId: after(base.getChainId), getTransactionReceipt: after(base.getTransactionReceipt), getBlock: after(base.getBlock) }) };
  };
  const res = await reconcile({ ...slow(), runMs: 3_000, start: () => 0, hl: () => ({ clearinghouseState: async () => ({ time: T0 }), orderStatus: async () => null }) });
  assert.deepEqual([only(res, old).looked_at, only(res, order).looked_at], [true, true], "each group has a share of the time");
  const seen = ids.map((id) => only(res, id).looked_at);
  assert.ok(seen[0] && !seen.at(-1), "the run did stop before the last one");
  assert.ok(seen.filter(Boolean).length >= 3, `most of the time is still for those that count: ${seen}`);
  assert.deepEqual(res.spends.map((s) => s.id), [...ids, old, order], "listed the oldest first in each group, wherever the run started");
  assert.deepEqual(res.spends.filter((s) => s.skipped), [], "an RPC that answers is not taken for silent");
  recordPerp({ id: order, status: "never_placed" });
  record({ id: old, status: "confirmed", test: "closed" });
  // Another run starts somewhere else, so the last one is reached too.
  const { random } = Math;
  Math.random = () => 0.999;
  try {
    const next = await reconcile({ ...slow(), runMs: 500 });
    assert.deepEqual([only(next, ids.at(-1)).looked_at, only(next, ids[0]).looked_at, only(next, ids[5]).looked_at], [true, false, false]);
    assert.ok(reconcileLines(next).some((l) => /Each run starts at another spend, so a later one can reach the rest\.$/.test(l)));
  } finally {
    Math.random = random;
  }
  closeAll();
});

test("a token approval that may be left open: said only when the spend is proven failed after the approval was not", async () => {
  closeAll();
  const spender = "0x1111111111111111111111111111111111111111";
  const row = { asset_in: "USDC", amount_in: "3", token_in: defaultStable("base").address, to: spender };
  const make = (first, more = [], over = {}) => {
    const [approve, tx] = [hash(), hash()];
    const id = open("swap", [{ status: "approval_signed", step: "approve", tx: approve, approve_tx: approve, tx_nonce: 60 }, ...(over.stopped ? [] : [{ status: "approved", step: "approve", approve_tx: approve }, { status: "signed", step: "swap", tx, tx_nonce: 61 }]), ...more], first);
    return { id, deps: { evm: evm({ [over.stopped ? approve : tx]: { status: "reverted", nonce: 61 } }) } };
  };
  const reasonOf = async ({ id, deps }) => (await settles(id, deps, "failed", "receipt_reverted", -3)).reason;
  assert.match(await reasonOf(make(row)), /its token approval may still be open: the KyberSwap router \(0x1{40}\) may spend up to 3 USDC \(token contract 0x[0-9a-fA-F]{40}\)/);
  // A reset that was signed but not seen in a block is not a reset.
  assert.match(await reasonOf(make(row, [{ allowance: "reset_signed", allowance_tx: hash(), allowance_spender: spender }])), /may still be open/);
  // What a failed reset recorded is what is left.
  assert.match(await reasonOf(make(row, [{ allowance: "left_open", allowance_left_units: "1500000", allowance_spender: spender }])), /may still be open/);
  assert.doesNotMatch(await reasonOf(make(row, [{ allowance: "reset", allowance_tx: hash() }])), /approval/);
  // An older version's row can lack a detail: it says what it has.
  assert.match(await reasonOf(make({ to: undefined })), /; its token approval may still be open\. No command of this kit resets an approval\. The owner can, with a transaction from this wallet that calls approve\(the spender, 0\) on the token's contract\.$/);
  // The approval itself is what failed: there is none to be open.
  assert.doesNotMatch(await reasonOf(make(row, [], { stopped: true })), /may still be open/);
  closeAll();
});

test("no request of the kit's own EVM client outlives the spend it is for", async () => {
  closeAll();
  open("send", [{ status: "signed", tx: hash(), tx_nonce: 400 }]);
  const was = globalThis.fetch;
  const signals = [];
  const clock = fakeClock();
  globalThis.fetch = (url, init) =>
    new Promise((_, no) => {
      const signal = init?.signal ?? url?.signal;
      signals.push(signal);
      signal?.addEventListener("abort", () => no(signal.reason));
      clock.stall(); // no answer: the run's time goes by
    });
  try {
    // Longer than one endpoint's own limit (6 s), so nothing but the end of the spend can break the request off this soon.
    const res = await reconcile({ clock, runMs: 10_000 });
    assert.equal(clock.elapsed(), 10_000, "the run gave up at its own limit");
    assert.equal(res.not_looked_at, 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(signals.length > 0);
    const asked = signals.length;
    assert.ok(signals.every((s) => s?.aborted), "every request was broken off");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(signals.length, asked, "and none was started afterwards");
  } finally {
    globalThis.fetch = was;
  }
  closeAll();
});

test("the next step after `reconcile`: the owner's second Solana RPC when that is what is missing, else none", async () => {
  const id = solRow();
  const one = await reconcile({ solana: () => [{ name: "one.example", r: sol() }] });
  assert.equal(only(one, id).status, null);
  const next = reconcileNext(one);
  assert.deepEqual([next.by, next.args], ["owner", null]);
  assert.match(next.message, /SATO_AGENT_SOLANA_RPC/);
  assert.equal(reconcileNext(await reconcile(two({}, { status: new Error("429") }))), null, "a second one is set already");
  assert.equal(reconcileNext(await reconcile(two({}))), null, "nothing left");
  assert.deepEqual([RECONCILE_NEXT.by, RECONCILE_NEXT.args], ["agent", null]);
});

test("ledgers from older versions still read, and a confirmed or failed row is never touched", async () => {
  const text = () => ledgerText();
  record({ kind: "send", status: "submitted", usd: 1, to: "0xabc" }).id; // v0.1: no chain, no hash
  const done = record({ kind: "send", status: "submitted", usd: 1 }).id;
  record({ id: done, status: "confirmed", tx: "0x1" });
  release(record({ kind: "x402", status: "submitted", usd: 1 }), "nothing signed");
  record({ status: "confirmed", kind: "giftcard", invoice_id: "x" });
  const before = text();
  const res = await reconcile({ evm: evm({}) });
  assert.equal(res.checked, 1);
  assert.equal(res.spends[0].chain, null);
  assert.equal(text(), before);
  closeAll();
});

test("the summary: count, dollars, the part in the 24-hour total (all of it, however old), no-price rows and perps apart", () => {
  closeAll();
  assert.equal(unfinishedSummary().count, 0);
  assert.equal(unfinishedLine(unfinishedSummary()), null);
  assert.deepEqual(reconcileLines({ checked: 0 }), ["Nothing is unfinished: every spend in the ledger has a known outcome. Nothing was signed or sent."]);
  const ts = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
  const row = (id, more) => ({ id, kind: "send", status: "submitted", chain: "base", ...more });
  const ledger = { bad: [], rows: [row("a", { usd: 0.1, ts: ts(1) }), row("b", { usd: 0.2, ts: ts(30) }), row("c", { usd: 0, unpriced: true, ts: ts(1) }), row("d", { usd: 9, ts: ts(1) }), { id: "d", status: "confirmed", ts: ts(1) }] };
  const u = unfinishedSummary(ledger);
  assert.deepEqual([u.count, u.usd, u.counted_24h_usd, u.unpriced, u.perps, u.run], [3, 0.3, 0.3, 1, 0, ["reconcile"]]);
  assert.equal(unfinishedLine(u), "not finished: 3 unfinished spends, $0.3 in all ($0.3 of it in the 24-hour total), 1 with no price. Their outcome is not known: run `sato-agent reconcile` to look it up (it signs and sends nothing)");
});

test("it needs no key, and has nothing to sign or send with", async () => {
  const code = src("reconcile.js");
  assert.doesNotMatch(code, /wallet\.js|loadWallet|privateKey|sendRawTransaction|sendTransaction|writeContract|signTransaction|createWalletClient|approvals\.js/);
  const file = paths.wallet();
  const whole = readFileSync(file, "utf8");
  const w = JSON.parse(whole);
  writeFileSync(file, JSON.stringify({ ...w, evm: { address: w.evm.address }, solana: { address: w.solana.address } }));
  try {
    const tx = hash();
    const id = open("send", [{ status: "signed", tx, tx_nonce: 9 }]);
    assert.equal(only(await reconcile({ evm: evm({ [tx]: { status: "success" } }) }), id).status, "confirmed");
  } finally {
    writeFileSync(file, whole);
  }
});

test("200 interleaved lines from a spending process and a reconciling one: nothing lost, the seal holds", async () => {
  closeAll();
  const worker = fileURLToPath(new URL("./reconcile-worker.js", import.meta.url));
  const before = entries().length;
  const total = spent();
  const run = (what) => new Promise((done) => spawn(process.execPath, [worker, what], { env: process.env, stdio: ["ignore", "ignore", "inherit"] }).on("exit", done));
  assert.deepEqual(await Promise.all([run("spend"), run("reconcile")]), [0, 0]);
  assert.equal(entries().length - before, 300, "two lines a spend, and one outcome each");
  assert.equal(spent(), total);
  assert.deepEqual(inspect().problems, []);
  assert.deepEqual(read().bad, []);
});

// ---------------------------------------------------------------- the bridge's four facts

test("a bridge's source, destination, cancellation and refund are separate facts", async () => {
  const f = (ledger_status, debridge_status) => Object.values(bridgeFacts({ ledger_status, debridge_status }));
  assert.deepEqual(f("signed"), ["unknown", "unknown", "unknown", "unknown"]);
  assert.deepEqual(f("failed"), ["no_effect", "will_not_arrive", "none", "none"]);
  assert.deepEqual(f("sent"), ["confirmed", "unknown", "unknown", "unknown"]);
  assert.deepEqual(f("sent", "None"), ["confirmed", "unknown", "unknown", "unknown"]);
  assert.deepEqual(f("sent", "SomethingNew"), ["confirmed", "unknown", "unknown", "unknown"]);
  assert.deepEqual(f("sent", "Created"), ["confirmed", "waiting", "none", "none"]);
  assert.deepEqual(f("filled", "Fulfilled"), ["confirmed", "arrived", "none", "none"]);
  assert.deepEqual(f("cancelled", "SentOrderCancel"), ["confirmed", "will_not_arrive", "cancelled", "on_its_way"]);
  assert.deepEqual(f("cancelled", "ClaimedOrderCancel"), ["confirmed", "will_not_arrive", "cancelled", "refunded"]);
  const order = hash();
  open("bridge", [{ status: "sent", tx: hash(), order_id: order, order_id_source: "log" }], { chain_out: "arbitrum" });
  const total = spent();
  const res = await bridgeStatus({ id: order }, { fetch: async () => ({ status: 200, json: async () => ({ status: "ClaimedOrderCancel" }) }) });
  assert.deepEqual(Object.values(res.bridges[0].legs), ["confirmed", "will_not_arrive", "cancelled", "refunded"]);
  assert.ok(bridgeStatusLines(res).includes("    source: confirmed · destination: will not arrive · cancellation: cancelled · refund: refunded"));
  assert.equal(spent(), total, "a refund takes nothing out of the total");
});

// ---------------------------------------------------------------- the command line

const run = async (...args) => promisify(execFile)(process.execPath, [BIN, ...args], { env: process.env }).then((r) => ({ code: 0, ...r }), (e) => e);

test("status and reconcile, as text and as --json", async () => {
  closeAll();
  const none = ownFields((await run("status", "--json")).stdout);
  assert.deepEqual(none.unfinished, { count: 0, usd: 0, counted_24h_usd: 0, unpriced: 0, perps: 0, registration_files: 0, run: null, spends: [] });
  assert.doesNotMatch((await run("status")).stdout, /not finished/);
  assert.match((await run("reconcile")).stdout, /^Nothing is unfinished/);

  const id = open("send", [], { usd: 2.5 }); // no hash recorded: held without any network call
  const paidId = open("x402", [{ status: "signed_unsettled", http_status: 200 }], { usd: 0.5 });
  const status = await run("status");
  assert.match(status.stdout, /^not finished: 2 unfinished spends, \$3 in all \(\$3 of it in the 24-hour total\)\. Their outcome is not known: run `sato-agent reconcile` to look it up \(it signs and sends nothing\)$/m);
  const doc = JSON.parse((await run("status", "--json")).stdout);
  assert.equal(doc.unfinished.count, 2);
  assert.deepEqual([doc.sato_agent.next.by, doc.sato_agent.next.action, doc.sato_agent.next.args], ["agent", "reconcile", null], "`args` is only ever a command that reads (README, JSON mode)");

  const text = ledgerText();
  const r = await run("reconcile");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(
    r.stdout,
    `${id.slice(0, 8)}  send  $2.5  Base: still unfinished. no transaction was recorded, so there is nothing to look up; that is not proof that nothing was sent\n` +
      `${paidId.slice(0, 8)}  x402  $0.5  Base: still unfinished. the authorization's nonce was not recorded (an older version of this kit signed it), so the chain cannot be asked about it\n` +
      `    payment: signed, outcome not known · delivery: delivered (the service answered HTTP 200)\n` +
      `0 resolved; 2 unfinished spends ($3) left. Nothing was signed or sent.\nWhat is left changes nothing in the 24-hour total. Do not send any of it again.\n`,
  );
  const j = JSON.parse((await run("reconcile", "--json")).stdout);
  assert.equal(j.sato_agent.ok, true);
  assert.equal(j.sato_agent.next, null, "no step of the agent's moves these forward");
  assert.deepEqual([j.checked, j.resolved, j.settled, j.not_looked_at, j.unfinished.count, j.spends.length], [2, 0, 0, 0, 2, 2]);
  assert.deepEqual([j.spends[1].payment_settled, j.spends[1].service_delivered], [null, true]);
  assert.equal(ledgerText(), text);
  assert.match((await run("history")).stdout, /payment: signed, outcome not known · delivery: delivered \(the service answered HTTP 200\)/);
  assert.equal((await run("reconcile", "now")).code, 2);
  closeAll();
});

test("the lines for settled spends", async () => {
  const [a, b] = [hash(), hash()];
  const ok = open("bridge", [{ status: "signed", step: "order", tx: a, tx_nonce: 1 }], { chain_out: "arbitrum" });
  const bad = open("send", [{ status: "signed", tx: b, tx_nonce: 2 }]);
  const res = await reconcile({ evm: evm({ [a]: { status: "success" }, [b]: { status: "reverted" } }) });
  assert.deepEqual(reconcileLines(res), [
    `${ok.slice(0, 8)}  bridge  $3  Base: settled, the money left this wallet. confirmed on Base`,
    "    this is the source leg only; `sato-agent bridge status` shows whether it arrived",
    `${bad.slice(0, 8)}  send  $3  Base: resolved, did not go through. the transaction reverted on Base; the payment did not move; the network fee was still paid`,
    "2 resolved: 1 settled, 1 did not go through (not in the 24-hour total); none left. Nothing was signed or sent.",
  ]);
  assert.deepEqual([res.resolved, res.settled], [2, 1], "a payment that failed is resolved, never settled");
});

// ---------------------------------------------------------------- a registration file (`register`, step two)

test("a registration file whose transaction has no known outcome: looked up like a spend, and never one", async () => {
  closeAll();
  const file = (tx, more = {}) => record({ kind: "register_uri", status: "signed", chain: "base", usd: 0, agent_id: "42", tx, tx_nonce: 70, ...more }).id;
  /** The outcome of each case, from the chain alone. */
  const [ok, bad, lost, taken, by] = [hash(), hash(), hash(), hash(), hash()];
  const chain = evm({ [ok]: { status: "success" }, [bad]: { status: "reverted" }, [by]: { status: "success", nonce: 90 } });
  const total = spent();
  const id = file(ok);
  assert.equal(spent(), total, "no money in it");
  const u = unfinishedSummary();
  assert.deepEqual(u, { count: 0, usd: 0, counted_24h_usd: 0, unpriced: 0, perps: 0, registration_files: 1, run: ["reconcile"], spends: [] });
  assert.equal(unfinishedLine(u), "not finished: 1 registration file with an unknown outcome. Its outcome is not known: run `sato-agent reconcile` to look it up (it signs and sends nothing)");
  assert.equal((await run("status")).stdout.match(/^not finished: .*$/m)[0], unfinishedLine(u));
  assert.match((await run("history")).stdout, /register_uri signed +base +agent 42/);
  await settles(id, { evm: chain }, "confirmed", "receipt_success", 0);

  // No receipt, and nothing took its nonce: it may still land, so nothing is written.
  const held = file(lost);
  const seen = await holds(held, { evm: chain }, /has no receipt for the transaction.*it may still land/);
  assert.deepEqual([seen.kind, seen.agent_id, seen.usd, seen.was], ["register_uri", "42", 0, "signed"]);

  // One that landed is no part of what `settled` counts, which is payments.
  const landed = file(ok);
  const res = await reconcile({ evm: chain });
  assert.deepEqual([only(res, landed).status, res.resolved, res.settled, res.unfinished.registration_files], ["confirmed", 1, 0, 1]);
  assert.deepEqual(reconcileLines(res).filter((l) => !l.startsWith(held.slice(0, 8))), [
    `${landed.slice(0, 8)}  register_uri  agent 42  Base: resolved, the registration file is written. confirmed on Base`,
    "1 resolved: 1 registration file written; 1 registration file left. Nothing was signed or sent.",
    "What is left changes nothing in the 24-hour total. Do not send any of it again.",
  ]);

  const reverted = await settles(file(bad), { evm: chain }, "failed", "receipt_reverted", 0);
  assert.equal(reverted.reason, "the transaction reverted on Base; the registration file was not changed; the network fee was still paid");
  // Another transaction of this wallet has its nonce, in a final block.
  record({ kind: "register_uri", status: "confirmed", chain: "base", usd: 0, agent_id: "42", tx: by, tx_nonce: 90 });
  await settles(file(taken, { tx_nonce: 90 }), { evm: chain }, "failed", "nonce_used_by_another", 0);

  // Another wallet's, or a chain that cannot be asked: left alone, as with a spend.
  record({ id: held, status: "failed" });
  const other = file(hash());
  await holds(other, { evm: evm({ [entries().at(-1).tx]: { status: "success", from: `0x${"9".repeat(40)}` } }) }, /sent by another wallet/);
  await holds(other, { evm: () => { throw new Error("no answer"); } }, /could not be asked/);
  record({ id: other, status: "failed" });
  assert.equal(unfinishedSummary().run, null);
});

test("a registration file and spends together: each counted as what it is", async () => {
  closeAll();
  const [a, b] = [hash(), hash()];
  const spend = open("send", [{ status: "signed", tx: a, tx_nonce: 3 }]);
  const { id } = record({ kind: "register_uri", status: "signed", chain: "base", usd: 0, agent_id: "42", tx: b, tx_nonce: 4 });
  const u = unfinishedSummary();
  assert.deepEqual([u.count, u.usd, u.registration_files, u.spends.map((s) => s.id)], [1, 3, 1, [spend]]);
  assert.equal(unfinishedLine(u), "not finished: 1 unfinished spend, $3 in all ($3 of it in the 24-hour total); 1 registration file with an unknown outcome. Their outcome is not known: run `sato-agent reconcile` to look it up (it signs and sends nothing)");
  const res = await reconcile({ evm: evm({ [a]: { status: "success" }, [b]: { status: "reverted" } }) });
  assert.deepEqual([only(res, spend).status, only(res, id).status, res.resolved, res.settled], ["confirmed", "failed", 2, 1]);
  assert.equal(reconcileLines(res).at(-1), "2 resolved: 1 settled, 1 did not go through (not in the 24-hour total); none left. Nothing was signed or sent.");
});

test("an older kit's registration file rows (one confirmed line, sometimes no chain) are finished: nothing is asked about them", async () => {
  closeAll();
  record({ kind: "register_uri", status: "confirmed", usd: 0, agent_id: "7", tx: hash() });
  record({ kind: "register_uri", status: "confirmed", chain: "base", usd: 0, agent_id: "7", tx: hash(), passport: "sato:agt:exmpexmpexmp" });
  const text = ledgerText();
  const res = await reconcile({ evm: () => assert.fail("asked a chain") });
  assert.deepEqual([res.checked, res.unfinished.registration_files, res.unfinished.run], [0, 0, null]);
  assert.equal(ledgerText(), text);
});

// Last: it damages this folder's ledger.
test("a ledger that does not match its seal, or has an unreadable line: refused, nothing written", async () => {
  const tx = hash();
  open("send", [{ status: "signed", tx, tx_nonce: 2 }]);
  appendFileSync(paths.ledger(), "not json\n");
  const text = ledgerText();
  let asked = 0;
  await assert.rejects(reconcile({ evm: () => (asked++, evm({ [tx]: { status: "reverted" } })("base")) }), Refused);
  assert.equal(asked, 0);
  assert.equal(ledgerText(), text);
  assert.equal((await run("reconcile")).code, 3);
});
