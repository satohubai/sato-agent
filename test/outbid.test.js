// A wallet whose own token approval was taken by a node and never put in a block (src/outbid.js): the next transaction has the same
// nonce and has to bid higher, and a payment that is waiting is never outbid. The chains are stubs, except the last test:
//   SATO_AGENT_FORK=1 node --test test/outbid.test.js      also asks a local anvil node (Foundry) that really holds the old one
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { keccak256, parseTransaction } from "viem";
import { freshHome, raisesInForce } from "./helpers.js";

freshHome();
const PORT = 26000 + Math.floor(Math.random() * 2000);
const live = process.env.SATO_AGENT_FORK === "1";
if (live) process.env.SATO_AGENT_OPTIMISM_RPC = `http://127.0.0.1:${PORT}`;
const { initWallet, addresses } = await import("../src/wallet.js");
const { filled, realSign } = await import("./evm-fake-sign.js");
const { loadPolicy, setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt); // a raise takes effect at once here
const { Pending } = await import("../src/errors.js");
const { actions, entries, record, reserve } = await import("../src/ledger.js");
const { clients, signAndSend } = await import("../src/base.js");
const { sequencerFeed } = await import("../src/chains.js");
const { setStop } = await import("../src/stop.js");
const { approvalsAt, outbidOwnApproval, queueFields, resetQueueFields } = await import("../src/outbid.js");

initWallet();
setPolicy({ perTx: "1000", perDay: "100000", chains: "base,optimism" });
const ME = addresses().base;
const OTHER = "0x000000000000000000000000000000000000bEEF";
const TOKEN = "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85"; // USDC on Optimism
const SPENDER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const hash = (n) => `0x${n.toString(16).padStart(64, "0")}`;
const on = { chain: "optimism", wallet: ME };

const submitted = (id, more = {}) => ({ id, kind: "swap", status: "submitted", chain: "optimism", signer_address: ME, ...more });
const approval = (id, nonce, fees = {}) => ({ id, status: "approval_signed", step: "approve", tx: hash(nonce + 100), approve_tx: hash(nonce + 100), tx_nonce: nonce, ...fees });
const swap = (id, nonce) => ({ id, status: "signed", step: "swap", tx: hash(nonce + 200), tx_nonce: nonce });
const reset = (id, more = {}) => ({ id, allowance: "reset_signed", allowance_tx: hash(300), ...more });
const FEES = { tx_max_fee: "1000", tx_tip: "100" };

// ---------------------------------------------------------------- which transactions are outbid

test("an approval of this wallet, on this chain and with this nonce, is found; nothing else is", () => {
  const at = (rows, nonce = 8) => approvalsAt(rows, { ...on, nonce });
  assert.deepEqual(at([submitted("a"), approval("a", 8, FEES)]), [{ cap: 1000n, tip: 100n }]);
  assert.deepEqual(at([submitted("a"), approval("a", 8)]), [{ cap: null, tip: null }], "an older kit's line has no fees");
  assert.deepEqual(at([submitted("a"), approval("a", 7, FEES)]), [], "another nonce");
  assert.deepEqual(at([submitted("a", { chain: "base" }), approval("a", 8, FEES)]), [], "another chain");
  assert.deepEqual(at([submitted("a", { signer_address: OTHER }), approval("a", 8, FEES)]), [], "another wallet");
  assert.deepEqual(at([submitted("a", { signer_address: ME.toLowerCase() }), approval("a", 8, FEES)]).length, 1, "however the address is written");
  assert.deepEqual(at([submitted("a", { kind: "x402" }), approval("a", 8, FEES)]), [], "an x402 transaction is the server's");
  assert.deepEqual(at([submitted("a"), { ...approval("a", 8), tx_max_fee: "-1", tx_tip: 5 }]), [{ cap: null, tip: null }], "fees that cannot be read");
});

test("an approval of 0 is found by its own nonce, and by the swap before it on an older kit's line", () => {
  const at = (rows, nonce = 8) => approvalsAt(rows, { ...on, nonce });
  const sale = [submitted("a"), approval("a", 6), swap("a", 7)];
  assert.deepEqual(at([...sale, reset("a", { allowance_tx_nonce: 8, allowance_tx_max_fee: "1000", allowance_tx_tip: "100" })]), [{ cap: 1000n, tip: 100n }]);
  assert.deepEqual(at([...sale, reset("a")]), [{ cap: null, tip: null }]);
  assert.deepEqual(at([submitted("a"), approval("a", 7), reset("a")]), [{ cap: null, tip: null }], "after an approval whose swap never went out");
  assert.deepEqual(at([...sale, reset("a")], 9), []);
  assert.deepEqual(at([submitted("a"), reset("a")]), [], "no nonce to go by");
});

test("a payment, swap or bridge order with this nonce is never outbid, also when an approval has it too", () => {
  for (const kind of ["swap", "bridge", "send", "order"]) {
    const money = [submitted("b", { kind }), { ...swap("b", 8), step: kind }];
    assert.deepEqual(approvalsAt(money, { ...on, nonce: 8 }), [], kind);
    assert.deepEqual(approvalsAt([submitted("a"), approval("a", 8, FEES), ...money], { ...on, nonce: 8 }), [], kind);
    assert.deepEqual(approvalsAt([...money, submitted("a"), approval("a", 8, FEES)], { ...on, nonce: 8 }), [], kind);
  }
});

// ---------------------------------------------------------------- by how much

const tx = (cap, tip) => ({ nonce: 8, maxFeePerGas: cap, maxPriorityFeePerGas: tip });

test("both fees go at least a tenth above what is waiting, and never below what the network asks now", () => {
  const rows = [submitted("a"), approval("a", 8, FEES)];
  const raise = (p, r = rows) => (outbidOwnApproval(p, r, on), [p.maxFeePerGas, p.maxPriorityFeePerGas]);
  assert.deepEqual(raise(tx(1000n, 100n)), [1250n, 125n]);
  assert.deepEqual(raise(tx(5000n, 500n)), [5000n, 500n], "the network already asks more");
  assert.deepEqual(raise(tx(5000n, 100n)), [5000n, 125n], "each fee by itself: a node looks at both");
  assert.deepEqual(raise(tx(1000n, 100n), [submitted("a"), approval("a", 8)]), [2000n, 200n], "fees not recorded");
  assert.deepEqual(raise(tx(1000n, 100n), [...rows, submitted("b"), approval("b", 8, { tx_max_fee: "4000", tx_tip: "4000" })]), [5000n, 5000n], "the highest of several");
  assert.deepEqual(raise(tx(1000n, 0n), [submitted("a"), approval("a", 8, { tx_max_fee: "1000", tx_tip: "0" })]), [1250n, 1n], "a tip of 0 is outbid too");
  assert.deepEqual(raise(tx(1000n, 0n), [submitted("a"), approval("a", 8)]), [2000n, 1n], "also when it was not recorded");
  assert.deepEqual(raise(tx(10n, 9n), [submitted("a"), approval("a", 8, { tx_max_fee: "10", tx_tip: "9" })]), [13n, 12n], "rounded up");
  assert.deepEqual(raise(tx(1000n, 100n), []), [1000n, 100n]);
  for (const v of [1n, 3n, 7n, 11n, 999_999_999_999n]) {
    const [cap, tip] = raise(tx(v, v), [submitted("a"), approval("a", 8, { tx_max_fee: String(v), tx_tip: String(v) })]);
    assert.ok(cap * 10n >= v * 11n && tip * 10n >= v * 11n, String(v));
  }
});

test("never over five times what the network asks now, whatever the ledger says", () => {
  const raise = (p, fees) => [outbidOwnApproval(p, [submitted("a"), approval("a", 8, fees)], on), p.maxFeePerGas, p.maxPriorityFeePerGas];
  assert.deepEqual(raise(tx(1000n, 100n), { tx_max_fee: "4000", tx_tip: "400" }), [true, 5000n, 500n], "just inside");
  assert.deepEqual(raise(tx(1000n, 100n), { tx_max_fee: "4001", tx_tip: "400" }), [false, 1000n, 100n], "an old spike: today's fees, both untouched");
  assert.deepEqual(raise(tx(1000n, 100n), { tx_max_fee: "1000", tx_tip: "50000" }), [false, 1000n, 100n], "a tip alone is held to it as well");
  assert.deepEqual(raise(tx(1000n, 100n), { tx_max_fee: "9".repeat(30), tx_tip: "9".repeat(30) }), [false, 1000n, 100n], "a corrupted line");
  const legacy = { nonce: 8, gasPrice: 1000n };
  assert.equal(outbidOwnApproval(legacy, [submitted("a"), approval("a", 8, { tx_max_fee: "4001", tx_tip: "4001" })], on), false);
  assert.equal(legacy.gasPrice, 1000n);
});

test("retries that keep failing do not run the fee up without end", () => {
  const rows = [submitted("s0"), approval("s0", 8, FEES)];
  let most = 0n;
  for (let i = 1; i <= 40; i++) {
    const p = tx(1000n, 100n);
    outbidOwnApproval(p, rows, on);
    if (p.maxFeePerGas > most) most = p.maxFeePerGas;
    rows.push(submitted(`s${i}`), approval(`s${i}`, 8, queueFields(p)));
  }
  assert.ok(most > 1000n && most <= 5000n, String(most));
});

test("a registration that waits with this nonce is not outbid either", () => {
  const sent = { id: "r", kind: "register_sent", status: "signed", chain: "optimism", tx: hash(8), tx_nonce: 8 };
  assert.deepEqual(approvalsAt([submitted("a"), approval("a", 8, FEES), sent], { ...on, nonce: 8 }), []);
});

test("a chain with one gas price, and a transaction with no nonce or no fee", () => {
  const rows = [submitted("a"), approval("a", 8, { tx_max_fee: "1000", tx_tip: "1000" })];
  const legacy = { nonce: 8, gasPrice: 900n };
  assert.equal(outbidOwnApproval(legacy, rows, on), true);
  assert.deepEqual(legacy, { nonce: 8, gasPrice: 1250n });
  assert.equal(outbidOwnApproval({ nonce: 8 }, rows, on), false);
  assert.equal(outbidOwnApproval({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }, rows, on), false);
});

test("what the ledger keeps, and that an approval of 0 leaves its swap's nonce alone", () => {
  assert.deepEqual(queueFields(tx(1000n, 100n)), { tx_nonce: 8, tx_max_fee: "1000", tx_tip: "100" });
  assert.deepEqual(queueFields({ nonce: 8, gasPrice: 7n }), { tx_nonce: 8, tx_max_fee: "7", tx_tip: "7" });
  assert.deepEqual(queueFields({ nonce: 8 }), { tx_nonce: 8 });
  assert.deepEqual(resetQueueFields(queueFields(tx(1000n, 100n))), { allowance_tx_nonce: 8, allowance_tx_max_fee: "1000", allowance_tx_tip: "100" });
});

// ---------------------------------------------------------------- through the signing itself

const approve = (units) => `0x095ea7b3${SPENDER.slice(2).toLowerCase().padStart(64, "0")}${units.toString(16).padStart(64, "0")}`;

/** A stub Optimism that holds one transaction at `nonce` and refuses another one there unless both of its fees are a tenth higher. */
function stuckChain({ nonce = 8, held = { cap: 1_000_000n, tip: 100_000n }, now = { cap: 1_000_000n, tip: 100_000n }, balance = 10n ** 18n } = {}) {
  const s = { signed: [], landed: [] };
  s.c = {
    account: { address: ME },
    chainKey: "optimism",
    sleep: async () => {},
    wallet: {
      prepareTransactionRequest: async (req) => ({ ...req, ...filled(req), nonce: req.nonce ?? nonce, maxFeePerGas: now.cap, maxPriorityFeePerGas: now.tip }),
      signTransaction: async (p) => realSign(p),
    },
    pub: {
      getBalance: async () => balance,
      sendRawTransaction: async ({ serializedTransaction }) => {
        const t = parseTransaction(serializedTransaction);
        const h = keccak256(serializedTransaction);
        s.signed.push(t);
        if (t.nonce === nonce && (t.maxFeePerGas * 10n < held.cap * 11n || (t.maxPriorityFeePerGas ?? 0n) * 10n < held.tip * 11n)) {
          // As viem words it: its own label, and the node's words apart.
          throw Object.assign(new Error("Missing or invalid parameters."), { code: -32000, shortMessage: "Missing or invalid parameters.\nDouble check you have provided the correct parameters.", details: "replacement transaction underpriced" });
        }
        s.landed.push(h);
        return h;
      },
      waitForTransactionReceipt: async ({ hash: h }) => ({ transactionHash: h, status: "success", blockNumber: 1n, logs: [] }),
      getTransactionReceipt: async () => { throw Object.assign(new Error("none"), { name: "TransactionReceiptNotFoundError" }); },
    },
  };
  return s;
}

const usdc = (units) => ({ chain: "optimism", purpose: "evm_approve_exact", expect: { asset: TOKEN, spender: SPENDER, amountUnits: units } });
async function approveFor(c, units = 2_000_000n) {
  const entry = await reserve(loadPolicy(), { kind: "swap", chain: "optimism", usd: 2, to: SPENDER });
  const sent = signAndSend(c, { to: TOKEN, data: approve(units) }, (h, at) => record({ id: entry.id, status: "approval_signed", step: "approve", tx: h, approve_tx: h, ...at }), usdc(units));
  return { entry, sent };
}
/** Leaves an approval in the ledger that was signed at `nonce` with these fees and never landed. */
async function leaveApproval(nonce, fees = { tx_max_fee: "1000000", tx_tip: "100000" }) {
  const entry = await reserve(loadPolicy(), { kind: "swap", chain: "optimism", usd: 2, to: SPENDER });
  record({ id: entry.id, status: "approval_signed", step: "approve", tx: hash(nonce + 100), approve_tx: hash(nonce + 100), tx_nonce: nonce, ...fees });
}

test("a waiting approval holds the nonce: the next approval bids above it, lands, and its fees are on the ledger", async () => {
  await leaveApproval(8);
  const s = stuckChain();
  const { entry, sent } = await approveFor(s.c);
  assert.equal((await sent).status, "success");
  assert.equal(s.signed.length, 1, "signed and sent once");
  assert.deepEqual([s.signed[0].nonce, s.signed[0].maxFeePerGas, s.signed[0].maxPriorityFeePerGas], [8, 1_250_000n, 125_000n]);
  const row = entries().filter((e) => e.id === entry.id).at(-1);
  assert.deepEqual([row.tx_nonce, row.tx_max_fee, row.tx_tip], [8, "1250000", "125000"]);
  assert.equal(actions().find((a) => a.id === entry.id).tx_nonce, 8);
});

test("nothing of ours is known to wait there: signed as the network asks, and the refusal says what the node said", async () => {
  const s = stuckChain({ nonce: 30 });
  const { sent } = await approveFor(s.c);
  const err = await sent.then(() => null, (e) => e);
  assert.ok(err instanceof Pending);
  assert.match(err.message, /the node refused 0x[0-9a-f]{64} \(replacement transaction underpriced\)/);
  assert.doesNotMatch(err.message, /Missing or invalid parameters/);
  assert.equal(s.signed.length, 1, "one signature, one send: it does not try again by itself");
  assert.equal(s.signed[0].maxFeePerGas, 1_000_000n);
});

test("the raised fee is what the balance is checked against, before anything is signed", async () => {
  await leaveApproval(40);
  const gas = 100_000n;
  const s = stuckChain({ nonce: 40, balance: gas * 1_100_000n }); // enough for what the network asks, not for the raised fee
  const { sent } = await approveFor(s.c);
  await assert.rejects(sent, /not enough ETH on Optimism/);
  assert.equal(s.signed.length, 0);
});

test("the owner's network fee cap holds for the raised fee", async () => {
  setPolicy({ maxGasUsdPerTx: "0.0005" });
  try {
    const priced = (s) => {
      // ETH at $3,000; nothing for the rollup's data
      const ago = (s) => BigInt(Math.floor(Date.now() / 1000) - s);
      s.c.pub.readContract = async ({ address, functionName }) => {
        if (functionName === "decimals") return 8;
        if (functionName !== "latestRoundData") return 0n;
        return address === sequencerFeed("optimism").address ? [1n, 0n, ago(1_000_000), ago(60), 1n] : [1n, 300_000_000_000n, ago(60), ago(60), 1n];
      };
      return s;
    };
    // 100,000 gas at 1.5 gwei-thousandths is $0.00045, and a quarter more is $0.0005625
    const now = { cap: 1_500_000n, tip: 100_000n };
    const free = priced(stuckChain({ nonce: 50, held: { cap: 0n, tip: 0n }, now }));
    assert.equal((await (await approveFor(free.c)).sent).status, "success", "under the cap with nothing in the way");
    await leaveApproval(51, { tx_max_fee: "1500000", tx_tip: "100000" });
    const s = priced(stuckChain({ nonce: 51, held: now, now }));
    await assert.rejects((await approveFor(s.c)).sent, /network fee/i);
    assert.equal(s.signed.length, 0, "nothing was signed");
  } finally {
    setPolicy({ maxGasUsdPerTx: "none" });
  }
});

// ---------------------------------------------------------------- a node that took it and passed it to nobody

const TIMEOUT = () => Object.assign(new Error("Timed out while waiting for transaction"), { name: "WaitForTransactionReceiptTimeoutError" });

test("accepted but in no block: the same signed bytes go to the other nodes once, and the receipt is waited for as before", async () => {
  const s = stuckChain({ nonce: 60 });
  const first = [];
  const again = [];
  const waits = [];
  const { waitForTransactionReceipt } = s.c.pub;
  s.c.pub.waitForTransactionReceipt = async (a) => {
    waits.push(a.timeout);
    if (!again.length) throw TIMEOUT();
    return waitForTransactionReceipt(a);
  };
  s.c.repeat = async (bytes) => { again.push(bytes); throw new Error("a node said no"); };
  s.c.pub.sendRawTransaction = async (a) => { first.push(a.serializedTransaction); return keccak256(a.serializedTransaction); };
  const { sent } = await approveFor(s.c);
  assert.equal((await sent).status, "success");
  assert.deepEqual([first.length, again], [1, first], "byte for byte what was sent: nothing is signed again");
  assert.ok(waits[0] <= 20_000 && waits[1] > 90_000, `a short wait, then the rest of the two minutes (${waits})`);
});

test("still in no block after that: Pending after one repeat; a receipt in time: none", async () => {
  const never = stuckChain({ nonce: 61, held: { cap: 0n, tip: 0n } });
  let repeats = 0;
  never.c.repeat = async () => { repeats++; };
  never.c.pub.waitForTransactionReceipt = async () => { throw TIMEOUT(); };
  await assert.rejects((await approveFor(never.c)).sent, (e) => e instanceof Pending && /no receipt for 0x/.test(e.message));
  assert.equal(repeats, 1);

  const quick = stuckChain({ nonce: 62, held: { cap: 0n, tip: 0n } });
  quick.c.repeat = async () => { repeats++; };
  assert.equal((await (await approveFor(quick.c)).sent).status, "success");

  const refused = stuckChain({ nonce: 63 });
  refused.c.repeat = async () => { repeats++; };
  await assert.rejects((await approveFor(refused.c)).sent, /the node refused/);
  assert.equal(repeats, 1, "a refused transaction is not handed on");
});

// ---------------------------------------------------------------- a node that really holds one

test("live: an anvil node that holds an approval refuses the same fee, takes the raised one, and only one lands", { skip: !live && "set SATO_AGENT_FORK=1 (needs anvil)" }, async () => {
  const node = spawn("anvil", ["--port", String(PORT), "--chain-id", "10", "--no-mining", "--silent"], { stdio: "ignore" });
  try {
    const c = clients(undefined, "optimism");
    for (let i = 0; ; i++) {
      try {
        await c.pub.getBlockNumber();
        break;
      } catch (err) {
        if (i === 40) throw err;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    await c.pub.request({ method: "anvil_setBalance", params: [ME, "0xde0b6b3a7640000"] });
    const data = approve(1n);
    const prepared = await c.wallet.prepareTransactionRequest({ account: c.account, to: TOKEN, data, gas: 60_000n, nonce: 0, chain: c.pub.chain });
    const first = await realSign(prepared);
    await c.pub.sendRawTransaction({ serializedTransaction: first });
    const same = await realSign({ ...prepared, data: approve(3n) });
    await assert.rejects(c.pub.sendRawTransaction({ serializedTransaction: same }), (e) => /replacement transaction underpriced/.test(e.details));

    // The kit's own path, with the nonce the node gives for the next block: what a node that shows nothing waiting would say.
    const entry = await reserve(loadPolicy(), { kind: "swap", chain: "optimism", usd: 2, to: SPENDER });
    record({ id: entry.id, status: "approval_signed", step: "approve", tx: keccak256(first), approve_tx: keccak256(first), ...queueFields(prepared) });
    const next = await reserve(loadPolicy(), { kind: "swap", chain: "optimism", usd: 2, to: SPENDER });
    const mine = setInterval(() => c.pub.request({ method: "evm_mine", params: [] }).catch(() => {}), 1_000);
    try {
      const receipt = await signAndSend(c, { to: TOKEN, data: approve(2n), gas: 60_000n, nonce: 0 }, (h, at) => record({ id: next.id, status: "approval_signed", step: "approve", tx: h, approve_tx: h, ...at }), usdc(2n));
      assert.equal(receipt.status, "success");
      assert.equal(await c.pub.getTransactionCount({ address: ME }), 1, "one transaction in all");
      await assert.rejects(c.pub.getTransactionReceipt({ hash: keccak256(first) }), /could not be found/);
    } finally {
      clearInterval(mine);
    }
  } finally {
    node.kill();
  }
});

// Last in this file: the stop stays on.
test("a stop that comes in while it waits: nothing more is sent", async () => {
  const s = stuckChain({ nonce: 64, held: { cap: 0n, tip: 0n } });
  let repeats = 0;
  s.c.repeat = async () => { repeats++; };
  s.c.pub.waitForTransactionReceipt = async () => { setStop(); throw TIMEOUT(); };
  await assert.rejects((await approveFor(s.c)).sent, Pending);
  assert.equal(repeats, 0);
});
