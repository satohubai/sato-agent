// Once signed bytes have left the process, only proof takes a spend back out of the 24-hour total.
//
// Every weak spot is tested from both sides: the case where the payment lands after all must still be counted (and `reconcile` finds
// it), and the case with real proof must give the spend back. Every chain and venue is a stub; a network request fails the test.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import { generateKeyPairSigner, getBase58Decoder, getBase64Encoder, getTransactionDecoder } from "@solana/kit";
import { encodeFunctionData, erc20Abi, keccak256 } from "viem";
import { freshHome } from "./helpers.js";

freshHome();
const { initWallet, addresses } = await import("../src/wallet.js");
const { filled, realSign } = await import("./evm-fake-sign.js");
const { setPolicy } = await import("../src/policy.js");
const { Pending } = await import("../src/errors.js");
const { entries, perpOrders, record, recordPerp, reserve, spentLast24h } = await import("../src/ledger.js");
const { loadPolicy } = await import("../src/policy.js");
const { sendStable, signAndSend } = await import("../src/base.js");
const { broadcastAndConfirm, sendUsdc } = await import("../src/solana.js");
const { executeOrder } = await import("../src/commerce.js");
const { executeEvmSend } = await import("../src/send/evm.js");
const { resolvePending } = await import("../src/perps/run.js");
const { paths, withLock } = await import("../src/store.js");
const { SOLANA_GENESIS, reconcile } = await import("../src/reconcile.js");
const { inspect } = await import("../src/integrity.js");

globalThis.fetch = async (url) => assert.fail(`a network request: ${url}`);
initWallet();
setPolicy({ perTx: "1000", perDay: "100000", chains: "base,solana,bnb" });
const ME = addresses().base;
const TO = "0x000000000000000000000000000000000000dEaD";
const spent = () => spentLast24h().usd;
const round = (n) => Math.round(n * 1e6) / 1e6;
const lastSpend = () => {
  const { id } = entries().filter((e) => e.status === "submitted").at(-1);
  return { id, lines: entries().filter((e) => e.id === id), status: entries().filter((e) => e.id === id && e.status).at(-1).status };
};
const only = (res, id) => res.spends.find((s) => s.id === id);

// ---------------------------------------------------------------- a small EVM chain

const blockHash = (n, fork = "b") => `0x${BigInt(n).toString(16).padStart(63, "0")}${fork}`;
const notFound = () => Object.assign(new Error("could not be found"), { name: "TransactionReceiptNotFoundError" });
let nonces = 0;

/**
 * `mined`: hash -> { status, block, nonce, from, fork }. `onSend(hash, tx)` runs when the bytes reach the node and may throw its refusal;
 * `wait(hash)` answers waitForTransactionReceipt (default: the mined receipt). `finalized` is the last final block, `lagS` its age.
 */
function chain({ onSend = () => {}, wait, finalized = 1000n, lagS = 900, balance = 10n ** 18n, prepare = {}, chainKey = "base", chainId = 8453 } = {}) {
  const s = { mined: new Map(), finalized, lagS, sent: [], signed: 0, fork: new Map() };
  const receipt = (hash) => {
    const t = s.mined.get(hash);
    if (!t) throw notFound();
    return { transactionHash: hash, from: t.from ?? ME, status: t.status, blockNumber: t.block ?? 900n, blockHash: blockHash(t.block ?? 900n, t.fork), logs: [] };
  };
  s.c = {
    account: { address: ME },
    chainKey,
    sleep: async () => s.tick?.(),
    wallet: {
      prepareTransactionRequest: async (req) => ({ ...req, ...filled(req), nonce: req.nonce ?? ++nonces, ...prepare }),
      signTransaction: async (p) => (s.signed++, realSign(p)),
    },
    pub: {
      simulateContract: async () => ({}),
      sendRawTransaction: async ({ serializedTransaction }) => {
        const hash = keccak256(serializedTransaction);
        s.sent.push(hash);
        await onSend(hash, s);
        return hash;
      },
      waitForTransactionReceipt: async ({ hash }) => (wait ? wait(hash, s) : receipt(hash)),
      getTransactionReceipt: async ({ hash }) => receipt(hash),
      getTransaction: async ({ hash }) => ({ hash, from: s.mined.get(hash)?.from ?? ME, nonce: s.mined.get(hash)?.nonce }),
      getChainId: async () => chainId,
      getBalance: async () => balance,
      getBlock: async ({ blockTag, blockNumber }) => {
        const number = blockTag === "finalized" ? s.finalized : blockTag === "latest" ? s.finalized + 50n : blockNumber;
        return { number, hash: blockHash(number, s.fork.get(number)), timestamp: BigInt(Math.floor(Date.now() / 1000) - s.lagS) };
      },
    },
  };
  return s;
}
const refusal = (msg) => Object.assign(new Error(msg), { shortMessage: msg, details: msg });
const look = (s) => ({ evm: () => s.c.pub });

/** The command stopped on something it cannot prove: Pending, still `signed`, still counted, and the text says what to do. */
async function heldAs(run, usd) {
  const before = spent();
  const err = await run().then(() => null, (e) => e);
  assert.ok(err instanceof Pending, `Pending, not ${err?.constructor?.name}: ${err?.message}`);
  assert.match(err.message, /Do NOT retry/);
  assert.match(err.message, /sato-agent reconcile/);
  assert.match(err.message, /stays counted against the limits/);
  const row = lastSpend();
  assert.equal(row.status, "signed");
  assert.equal(round(spent() - before), usd, "the spend is still in the 24-hour total");
  assert.deepEqual(inspect().problems, []);
  return { err, id: row.id };
}
/** The command had proof: an ordinary error, the row `failed` with that proof, the total back where it was. */
async function givenBack(run, proof) {
  const before = spent();
  const err = await run().then(() => null, (e) => e);
  assert.ok(err instanceof Error && !(err instanceof Pending), `an ordinary error, not ${err?.constructor?.name}: ${err?.message}`);
  const row = lastSpend();
  assert.equal(row.status, "failed", err.message);
  if (proof) assert.equal(row.lines.at(-1).proof, proof);
  assert.equal(round(spent() - before), 0, "the spend is out of the 24-hour total");
  return err;
}
/** Later the payment turns out to have landed: `reconcile` says so and it was counted all along. */
async function landsLater(id, deps) {
  const total = spent();
  const r = only(await reconcile(deps), id);
  assert.equal(r.status, "confirmed", r.reason);
  assert.equal(spent(), total, "it was counted all along");
}

const send = (s, amount = "3") => sendStable({ to: TO, amount, chain: "base" }, s.c);
const order = { price: { total_base_units: "3000000" }, chain: "base", expires_at: new Date(Date.now() + 3_600_000).toISOString(), order_id: "ord_1", title: "Pencil" };
const orderCheck = { payees: [TO], gas_used: 100_000n, prepared: { chain: "base", to: TO, data: "0x01" } };
const sendPlan = { chain: "base", to: TO, asset: { symbol: "USDC", decimals: 6, address: TO, native: false }, units: 3_000_000n, amountText: "3", usd: 3, unpriced: false, tx: { to: TO, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [TO, 3_000_000n] }), value: 0n }, gas: { limit: 100_000n } };
/** The three commands that send one EVM payment and nothing else. (Swaps and bridges: their own test files.) */
const PAYERS = {
  send,
  order: (s) => executeOrder(order, orderCheck, { usd: 3, payer: ME, c: s.c }),
  "send of any asset": (s) => executeEvmSend(sendPlan, { c: s.c }),
};

// ---------------------------------------------------------------- 1. a refusal after the bytes were handed over

test("EVM: whatever the node says after it was handed the signed bytes, the spend is held; when the payment lands later it was counted all along", async () => {
  for (const words of ["nonce too low: next nonce 7, tx nonce 6", "replacement transaction underpriced", "insufficient funds for gas * price + value", "intrinsic gas too low", "already known", "nonce has already been used"]) {
    const s = chain({ onSend: () => { throw refusal(words); } });
    const { id, err } = await heldAs(() => send(s), 3);
    assert.equal(s.sent.length, 1, "sent once, never again");
    assert.match(err.message, new RegExp(s.sent[0]));
    s.mined.set(s.sent[0], { status: "success" });
    await landsLater(id, look(s));
  }
  for (const [name, pay] of Object.entries(PAYERS)) {
    const s = chain({ onSend: () => { throw refusal("replacement transaction underpriced"); } });
    const { id } = await heldAs(() => pay(s), 3);
    s.mined.set(s.sent[0], { status: "success" });
    await landsLater(id, look(s));
    assert.ok(name);
  }
});

test("EVM: 'nonce too low' because this very transaction had already landed: found at once, confirmed, no Pending", async () => {
  for (const pay of Object.values(PAYERS)) {
    const s = chain({ onSend: (hash, at) => { at.mined.set(hash, { status: "success" }); throw refusal("nonce too low: next nonce 7, tx nonce 6"); } });
    const before = spent();
    const out = await pay(s);
    assert.equal(out.tx, s.sent[0]);
    assert.equal(lastSpend().status, "confirmed");
    assert.equal(round(spent() - before), 3);
    assert.equal(s.sent.length, 1);
  }
});

test("EVM: 'nonce too low' because another of this wallet's transactions is final at that nonce: proof, given back", async () => {
  const first = chain({ onSend: (hash, at) => at.mined.set(hash, { status: "success", nonce: 5000 }), prepare: { nonce: 5000 } });
  const done = await send(first);
  const s = chain({ onSend: () => { throw refusal("nonce too low"); }, prepare: { nonce: 5000 } });
  s.mined.set(done.tx, { status: "success", nonce: 5000 });
  const err = await givenBack(() => send(s, "4"), "nonce_used_by_another");
  assert.match(err.message, /can never land/);
  // The same, with that other transaction not final yet: held.
  const early = chain({ onSend: () => { throw refusal("nonce too low"); }, prepare: { nonce: 5000 } });
  early.mined.set(done.tx, { status: "success", nonce: 5000, block: 1001n });
  await heldAs(() => send(early, "5"), 5);
});

test("EVM: too little gas money is found before anything is signed, and holds nothing", async () => {
  const fees = { gas: 100_000n, maxFeePerGas: 10n ** 9n };
  const poor = chain({ balance: 10n ** 14n - 1n, prepare: fees });
  const err = await givenBack(() => send(poor));
  assert.match(err.message, /not enough ETH.*nothing was signed/i);
  assert.deepEqual([poor.signed, poor.sent.length], [0, 0]);
  // Exactly enough goes ahead; a balance that cannot be read stops nothing.
  const enough = chain({ balance: 10n ** 14n, prepare: fees, onSend: (h, at) => at.mined.set(h, { status: "success" }) });
  await send(enough);
  const blind = chain({ prepare: fees, onSend: (h, at) => at.mined.set(h, { status: "success" }) });
  blind.c.pub.getBalance = async () => { throw new Error("429"); };
  await send(blind);
  assert.equal(lastSpend().status, "confirmed");
});

// ---------------------------------------------------------------- 2. another transaction in its place

test("EVM: a replaced transaction is held until the replacement is final; then it is proof", async () => {
  const other = `0x${"ee".repeat(32)}`;
  const replaced = (block) => chain({
    prepare: { nonce: 7000 },
    wait: (hash, at) => { at.mined.set(other, { status: "success", nonce: 7000, block }); return { transactionHash: other, status: "success", from: ME, blockNumber: block, blockHash: blockHash(block) }; },
  });
  for (const pay of Object.values(PAYERS)) {
    // Not final: the chain drops the replacement, and ours lands.
    const s = replaced(1001n);
    const { id, err } = await heldAs(() => pay(s), 3);
    assert.match(err.message, /not final/);
    s.mined.delete(other);
    s.mined.set(s.sent[0], { status: "success", nonce: 7000 });
    await landsLater(id, look(s));
    // Final at once: proof.
    const f = await givenBack(() => pay(replaced(900n)), "nonce_used_by_another");
    assert.match(f.message, /can never land/);
  }
  // Not final during the command, final later: `reconcile` knows which transaction to ask about.
  const s = replaced(1001n);
  const { id } = await heldAs(() => send(s), 3);
  s.finalized = 2000n;
  assert.equal(only(await reconcile(look(s)), id).status, "failed");
  // A replacement from another account, or at another nonce, proves nothing.
  const odd = replaced(900n);
  odd.c.pub.getTransaction = async ({ hash }) => ({ hash, from: ME, nonce: 7001 });
  await heldAs(() => send(odd), 3);
});

// ---------------------------------------------------------------- 3. reverts

test("EVM: a revert is held until its block is final; one that is reorganised into a success was counted all along", async () => {
  const reverts = (over = {}) => chain({ onSend: (hash, at) => at.mined.set(hash, { status: "reverted", block: 1001n }), ...over });
  for (const pay of Object.values(PAYERS)) {
    const s = reverts();
    const { id, err } = await heldAs(() => pay(s), 3);
    assert.match(err.message, /reverted.*not final/s);
    s.mined.set(s.sent[0], { status: "success", block: 1002n });
    await landsLater(id, look(s));

    const final = reverts({ finalized: 1001n });
    const e = await givenBack(() => pay(final), "receipt_reverted");
    assert.match(e.message, /reverted/);

    // Final height, but the chain no longer has that block there.
    const forked = reverts({ finalized: 1001n });
    forked.fork.set(1001n, "c");
    await heldAs(() => pay(forked), 3);
  }
});

test("EVM: a refusal, a replacement or a revert that turns out to be a payment in a block: the command reports it confirmed, still counted", async () => {
  const lands = (at) => at.mined.set(at.sent[0], { status: "success" });
  /** `then` happens once the command has stopped looking by itself and asks for proof: the first time it asks for the chain's id. */
  const during = (s, then) => {
    s.c.pub.getChainId = async () => (then(s), 8453);
    return s;
  };
  const other = `0x${"ef".repeat(32)}`;
  const cases = {
    refused: () => during(chain({ onSend: () => { throw refusal("nonce too low"); } }), lands),
    replaced: () => during(chain({ wait: () => ({ transactionHash: other, status: "success", from: ME }) }), lands),
    reverted: () => during(chain({ onSend: (hash, at) => at.mined.set(hash, { status: "reverted", block: 1001n }) }), lands),
  };
  for (const [name, make] of Object.entries(cases)) {
    for (const [payer, pay] of Object.entries(PAYERS)) {
      const s = make();
      const before = spent();
      const out = await pay(s).catch((e) => assert.fail(`${name}, ${payer}: ${e.message}`));
      assert.equal(out.tx, s.sent[0], `${name}, ${payer}`);
      assert.equal(lastSpend().status, "confirmed");
      assert.equal(round(spent() - before), 3, "still counted");
      assert.equal(s.sent.length, 1, "sent once");
      assert.deepEqual(inspect().problems, []);
    }
  }
});

test("EVM: on a chain that is final within seconds, the command waits for the proof; on a slow one it does not", async () => {
  const fast = chain({ onSend: (hash, at) => at.mined.set(hash, { status: "reverted", block: 1003n }), lagS: 2, chainKey: "bnb", chainId: 56 });
  let ticks = 0;
  fast.tick = () => { ticks++; fast.finalized += 1n; };
  await givenBack(() => sendStable({ to: TO, amount: "3", chain: "bnb" }, fast.c), "receipt_reverted");
  assert.equal(ticks, 3);
  const slow = chain({ onSend: (hash, at) => at.mined.set(hash, { status: "reverted", block: 1003n }), lagS: 900 });
  slow.tick = () => assert.fail("no use waiting: finality is minutes away");
  await heldAs(() => send(slow), 3);
});

test("EVM: a receipt that cannot be read after the send is Pending, never a release", async () => {
  for (const odd of [{}, { transactionHash: null }, null]) await heldAs(() => send(chain({ wait: () => odd })), 3);
  // Anything thrown before the bytes are handed over still gives the spend back.
  const s = chain();
  s.c.wallet.signTransaction = async () => { throw new Error("no key"); };
  await givenBack(() => send(s));
  assert.equal(s.sent.length, 0);
  // signAndSend itself: after the send there is no other error than Pending.
  const e = await signAndSend(chain({ onSend: () => { throw refusal("insufficient funds"); } }).c, { to: TO, data: "0x" }, undefined, { counted: false, purpose: "evm_transfer", expect: { asset: "native", amountUnits: 0n, recipient: TO } }).catch((x) => x);
  assert.ok(e instanceof Pending);
  assert.doesNotMatch(e.message, /stays counted|reconcile/, "a gas-only transaction is in no total");
});

// ---------------------------------------------------------------- 4. Solana

const EXPIRES = 5_000_000;
const sig = () => getBase58Decoder().decode(crypto.getRandomValues(new Uint8Array(64)));
const answer = (v) => ({ send: async () => (v instanceof Error ? Promise.reject(v) : v) });
const preflight = (msg = "Transaction simulation failed: custom program error: 0x1771") => Object.assign(new Error(msg), { context: { __code: -32002 } });

/** `status`: what getSignatureStatuses says (a value or a function of how often it was asked). `history`: the wallet's transactions. */
function solana({ sendThrows, simErr = null, status = null, history = [], height = EXPIRES } = {}) {
  const s = { sent: [], simulated: [], status, history, height, asked: 0 };
  s.r = {
    getAccountInfo: () => answer({ value: null }),
    getLatestBlockhash: () => answer({ value: { blockhash: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi", lastValidBlockHeight: BigInt(EXPIRES) } }),
    simulateTransaction: (wire, cfg) => (s.simulated.push({ wire, cfg }), answer({ value: { err: simErr } })),
    sendTransaction: (wire) => (s.sent.push(wire), answer(sendThrows ?? "ok")),
    getSignatureStatuses: ([x]) => (s.asked++, answer({ value: [typeof s.status === "function" ? s.status(s.asked, x) : s.status] })),
    getGenesisHash: () => answer(SOLANA_GENESIS),
    getBlockHeight: () => answer(BigInt(s.height)),
    getFirstAvailableBlock: () => answer(0n),
    getBlock: (slot) => answer({ blockHeight: slot }),
    getSignaturesForAddress: (_who, { before } = {}) => {
      const all = [...s.history, { signature: "old", slot: 10, others: [] }];
      return answer(all.slice(before ? all.findIndex((t) => t.signature === before) + 1 : 0).map((t) => ({ signature: t.signature, slot: BigInt(t.slot) })));
    },
    getTransaction: (x) => {
      const t = s.history.find((h) => h.signature === x);
      return answer({ transaction: { signatures: [x, ...t.others] }, meta: { err: t.err ?? null } });
    },
  };
  return s;
}
const two = (s) => ({ solana: () => [{ name: "one.example", r: s.r }, { name: "two.example", r: s.r }] });
const quick = { sleep: async () => {}, pollMs: 1, maxPolls: 6 };
const solPay = (s) => sendUsdc({ to: s.to, amount: "3" }, s.r, quick);
const SOL_TO = (await generateKeyPairSigner()).address;
const solChain = (o) => Object.assign(solana(o), { to: SOL_TO });
const signatures = (wire) => Object.values(getTransactionDecoder().decode(getBase64Encoder().encode(wire)).signatures);
const FAILED = { InstructionError: [2, { Custom: 6001 }] };

test("the owner's stop, at every moment of a direct USDC payment on Solana", async (t) => {
  const { inACopy, signedFirst, sweep, stoppedThenResumed } = await import("./stop-helpers.js");
  inACopy(t);
  const world = async () => {
    const s = solChain({ status: { confirmationStatus: "confirmed", err: null } });
    return { run: () => solPay(s), sent: () => s.sent.length };
  };
  const { list } = await sweep(world, { usd: 3 });
  // Under SATO_AGENT_AUTHORITY=on the authority is two more places the stop is read, both before anything leaves.
  const expected = process.env.SATO_AGENT_AUTHORITY === "on" ? ["refused 0/0", "refused 0/0", "refused 0/0", "refused 0/0", "pending 1/0", "ok 1/1"] : ["refused 0/0", "refused 0/0", "pending 1/0", "ok 1/1"];
  assert.deepEqual(list, expected);
  await stoppedThenResumed(world);
  await signedFirst(world);
});

test("Solana: the simulation runs on unsigned bytes, before anything is signed; a failure there gives the spend back", async () => {
  const s = solChain({ simErr: FAILED });
  const err = await givenBack(() => solPay(s));
  assert.match(err.message, /simulation failed/);
  assert.equal(s.sent.length, 0);
  assert.equal(s.simulated.length, 1);
  for (const { wire, cfg } of s.simulated) {
    assert.ok(signatures(wire).every((x) => x === null || x.every((b) => b === 0)), "no signature leaves the machine");
    assert.equal(cfg.sigVerify, false);
  }
  assert.ok(!lastSpend().lines.some((l) => l.status === "signed"));
});

test("Solana: a preflight refusal of signed bytes is held; the payment that lands after it was counted all along", async () => {
  for (const words of [undefined, "Blockhash not found", "insufficient lamports 5, need 10"]) {
    const s = solChain({ sendThrows: preflight(words) });
    const { id, err } = await heldAs(() => solPay(s), 3);
    assert.match(err.message, /One RPC can never prove that a payment expired.*SATO_AGENT_SOLANA_RPC/s);
    assert.equal(s.sent.length, 1);
    s.status = { err: null, confirmationStatus: "finalized" };
    await landsLater(id, two(s));
  }
  // Refused, never seen, and past its last block on two RPCs: the proof `reconcile` needs.
  const s = solChain({ sendThrows: preflight() });
  const { id } = await heldAs(() => solPay(s), 3);
  s.height = EXPIRES + 1000;
  assert.equal(only(await reconcile(two(s)), id).status, "failed");
});

test("Solana: a refused payment's message asks the owner for a second RPC only when there is none", async () => {
  const was = process.env.SATO_AGENT_SOLANA_RPC;
  const said = async (url) => {
    if (url === undefined) delete process.env.SATO_AGENT_SOLANA_RPC;
    else process.env.SATO_AGENT_SOLANA_RPC = url;
    const { id, err } = await heldAs(() => solPay(solChain({ sendThrows: preflight() })), 3);
    record({ id, status: "confirmed", test: "closed" });
    return err.message;
  };
  try {
    const set = await said("https://rpc.example/secret-key");
    assert.match(set, /One RPC can never prove that a payment expired: `sato-agent reconcile` needs the answers of two providers for that\. It asks rpc\.example \(SATO_AGENT_SOLANA_RPC\) and api\.mainnet-beta\.solana\.com\./);
    assert.doesNotMatch(set, /the owner sets|secret-key/);
    for (const url of [undefined, "", "https://api.mainnet-beta.solana.com/", "not a url"]) {
      assert.match(await said(url), /To have two, the owner sets SATO_AGENT_SOLANA_RPC to another provider's RPC than api\.mainnet-beta\.solana\.com, which it asks as well\./, String(url));
    }
  } finally {
    if (was === undefined) delete process.env.SATO_AGENT_SOLANA_RPC;
    else process.env.SATO_AGENT_SOLANA_RPC = was;
  }
});

test("Solana: a preflight that refuses because the transaction was already processed: found, confirmed", async () => {
  const s = solChain({ sendThrows: preflight("This transaction has already been processed"), status: { err: null, confirmationStatus: "confirmed" } });
  const before = spent();
  await solPay(s);
  assert.equal(lastSpend().status, "confirmed");
  assert.equal(round(spent() - before), 3);
});

test("Solana: an error that is not final is held (another fork can still land it); once finalized it is proof", async () => {
  const s = solChain({ status: { err: FAILED, confirmationStatus: "confirmed" } });
  const { id, err } = await heldAs(() => solPay(s), 3);
  assert.match(err.message, /not final/);
  s.status = { err: null, confirmationStatus: "finalized" };
  await landsLater(id, two(s));

  const final = solChain({ status: { err: FAILED, confirmationStatus: "finalized" } });
  assert.match((await givenBack(() => solPay(final), "signature_failed")).message, /failed onchain/);
  // Final a few seconds later: the command waits for it.
  const soon = solChain({ status: (n) => ({ err: FAILED, confirmationStatus: n < 4 ? "confirmed" : "finalized" }) });
  await givenBack(() => solPay(soon), "signature_failed");
  // The error's fork is dropped while the command waits, and the payment lands: that is a payment.
  const forked = solChain({ status: (n) => (n < 3 ? { err: FAILED, confirmationStatus: "processed" } : { err: null, confirmationStatus: "finalized" }) });
  const before = spent();
  await solPay(forked);
  assert.equal(lastSpend().status, "confirmed");
  assert.equal(round(spent() - before), 3);
});

test("Solana: an order whose fee someone else pays, refused at preflight, then landed under another id: counted all along", async () => {
  const mine = sig();
  const pay = async (s) => {
    const entry = await reserve(loadPolicy(), { kind: "order", chain: "solana", asset: "USDC", usd: 3, to: "crossmint" });
    return broadcastAndConfirm(entry, { wire: "AA==", signature: sig(), expires_by_height: EXPIRES, payer_signature: mine, agent_pays_fee: false }, s.r, quick);
  };
  const s = solChain({ sendThrows: preflight() });
  const { id } = await heldAs(() => pay(s), 3);
  s.height = EXPIRES + 1000;
  s.history = [{ signature: sig(), slot: EXPIRES - 20, others: [mine] }];
  await landsLater(id, two(s));
  // It failed under the recorded id: that says nothing of the same payment under another id.
  const f = solChain({ status: (_n, _x) => ({ err: FAILED, confirmationStatus: "finalized" }), height: EXPIRES - 10 });
  await heldAs(() => pay(f), 3);
});

// ---------------------------------------------------------------- 5. perps

const T0 = 1_900_000_000_000;
let cloids = 0;
const perp = (over = {}) => recordPerp({ status: "reserved", network: "testnet", coin: "BTC", notional_usd: 20, cloid: `0x${(++cloids).toString(16).padStart(32, "0")}`, ...over }).id;
const find = (id) => perpOrders().find((o) => o.id === id);
const venue = (time, order = { status: "unknownOid" }) => ({ network: "testnet", clearinghouseState: async () => (time instanceof Error ? Promise.reject(time) : { time }), orderStatus: async () => order });

test("perps: an order reserved by a process that may still be about to sign it is left alone; under the perps lock nobody can be", async () => {
  const id = perp();
  // The other process: alive, and holding the perps lock between its reservation and its signature.
  const lock = paths.lock("perps");
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, `${process.ppid} ${new Date().toISOString()}\n`);
  const ledger = readFileSync(paths.ledger(), "utf8");
  const { resolved, still } = await resolvePending(venue(T0), ME, [find(id)]);
  assert.deepEqual([resolved.length, still.map((o) => o.id)], [0, [id]]);
  assert.equal(readFileSync(paths.ledger(), "utf8"), ledger, "nothing is written");
  rmSync(lock);
  // Without anyone holding it, this process has to take it before it may decide.
  assert.equal((await resolvePending(venue(T0), ME, [find(id)])).still.length, 1);
  const held = await withLock(() => resolvePending(venue(T0), ME, [find(id)]), { name: "perps" });
  assert.equal(held.resolved[0].status, "released");
  assert.equal(find(id).status, "released");
  // The other process signed it after our caller read its list: the ledger, not the list, decides.
  const late = perp();
  const stale = find(late);
  recordPerp({ id: late, status: "signed", expires_after: T0 });
  assert.equal((await withLock(() => resolvePending(venue(T0), ME, [stale]), { name: "perps" })).still.length, 1);
  assert.equal(find(late).status, "signed");
  recordPerp({ id: late, status: "never_placed" });
});

test("perps: 'never placed' is decided by Hyperliquid's own clock, never this computer's", async () => {
  const signed = (expires_after) => {
    const id = perp();
    recordPerp({ id, status: "signed", expires_after });
    return id;
  };
  // Long expired by this computer's clock; Hyperliquid's says it is still open, or says nothing.
  for (const time of [Date.now() - 3_600_000, new Error("down"), undefined, null, "soon"]) {
    const id = signed(Date.now() - 1_800_000);
    const { still } = await resolvePending(venue(time), ME, [find(id)]);
    assert.equal(still.length, 1, String(time));
    assert.equal(find(id).status, "signed");
    recordPerp({ id, status: "never_placed" });
  }
  // Expired by Hyperliquid's clock, whatever this computer's says.
  const id = signed(T0 - 600_000);
  const { resolved } = await resolvePending(venue(T0), ME, [find(id)]);
  assert.equal(resolved[0].status, "never_placed");
});
