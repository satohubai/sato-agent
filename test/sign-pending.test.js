// An outside signer behind the real send, offline: what its three answers do to the reservation, what `sign pending` lists, and what
// `reconcile` records when the signer is asked again. The signer is a stand-in; the RPC answers only the reads a send makes.

import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { freshHome, raisesInForce } from "./helpers.js";

const home = freshHome();
const { initWallet, addresses } = await import("../src/wallet.js");
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt);
const { Refused } = await import("../src/errors.js");
const { actions, spentLast24h } = await import("../src/ledger.js");
const send = await import("../src/send/index.js");
const { createExternalSvmAdapter } = await import("../src/signers/external-svm.js");
const { SignerAwaiting, SignerUnknown } = await import("../src/signers/sign.js");
const { findAtSigner, reconcile, reconcileNext, releaseAtSigner, signerPending } = await import("../src/reconcile.js");

initWallet();
const ME = addresses().solana;
const TO = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
setPolicy({ chains: "solana,base", perTx: "none", perDay: "none" });
globalThis.fetch = async (url) => assert.fail(`made a network request: ${url}`);

const calls = [];
const answer = (name, value) => () => ({ send: async () => (calls.push(name), value) });
const rpc = {
  getBalance: answer("getBalance", { value: 5_000_000_000n }),
  getAccountInfo: answer("getAccountInfo", { value: null }),
  getTokenAccountsByOwner: answer("getTokenAccountsByOwner", { value: [] }),
  getMinimumBalanceForRentExemption: answer("rent", 890_880n),
  getLatestBlockhash: answer("blockhash", { value: { blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM", lastValidBlockHeight: 1n } }),
  simulateTransaction: answer("simulate", { value: { err: null } }),
  sendTransaction: answer("sent", "sig"),
};
const oraclePrice = async () => ({ asset: "SOL", usd: 100, age_s: 30, source: "chainlink:base:test" });

/** A wallet of the builder's own that answers what it is told to. */
function outsider({ sign, lookup, id = "phone" }) {
  const asked = [];
  const wallet = {
    publicKey: ME,
    signTransaction: async () => (asked.push("sign"), sign),
    ...(lookup ? { lookup: async (ref) => (asked.push(`lookup ${ref}`), lookup(ref)) } : {}),
  };
  return { adapter: createExternalSvmAdapter(wallet, { id, approval: "per-tx" }), asked };
}

let amount = 1;
/** One real send of SOL with `signer`; returns the error it ended with and its ledger row. */
async function sendWith(signer) {
  const p = await send.planSend({ chain: "solana", to: TO, amount: `0.0${++amount}`, asset: "SOL" }, { rpc, oraclePrice });
  const before = new Set(actions().map((a) => a.id));
  let error;
  await send.executeSend(p, { rpc, signer: signer.adapter }).catch((e) => (error = e));
  const row = actions().find((a) => !before.has(a.id));
  return { error, row, usd: p.usd };
}
const spent = () => spentLast24h().usd;
const rowOf = (id) => actions().find((a) => a.id === id);
const only = (res, id) => res.spends.find((s) => s.id === id);

test("refused: nothing is sent and the reservation is given back", async () => {
  const before = spent();
  const w = outsider({ sign: { status: "refused", by: "person", reason: "no thanks" } });
  const { error, row } = await sendWith(w);
  assert.ok(error instanceof Refused, String(error));
  assert.equal(error.refusals[0].rule, "signer_refused");
  assert.equal(row.status, "failed");
  assert.equal(spent(), before);
  assert.deepEqual(w.asked, ["sign"]);
  assert.ok(!calls.includes("sent"));
});

test("awaiting_approval: stays counted, is listed, and only the signer's refusal gives it back", async () => {
  const before = spent();
  let said = { status: "awaiting_approval", ref: "req-1" };
  const w = outsider({ sign: { status: "awaiting_approval", ref: "req-1" }, lookup: () => said });
  const { error, row, usd } = await sendWith(w);
  assert.ok(error instanceof SignerAwaiting, String(error));
  assert.deepEqual([row.status, row.signer, row.signer_state, row.signer_ref], ["submitted", "phone", "awaiting_approval", "req-1"]);
  assert.equal(spent(), before + usd);
  assert.ok(!calls.includes("sent"));
  assert.deepEqual(signerPending().map((p) => [p.id, p.signer, p.state, p.ref, p.chain]), [[row.id, "phone", "awaiting_approval", "req-1", "solana"]]);

  const cli = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url)), "sign", "pending", "--json"], { env: { ...process.env, SATO_AGENT_HOME: home }, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  const doc = JSON.parse(cli.stdout);
  assert.deepEqual(doc.pending.map((p) => [p.id, p.ref, p.state]), [[row.id, "req-1", "awaiting_approval"]]);
  assert.deepEqual([doc.sato_agent.next.by, doc.sato_agent.next.action], ["owner", "resolve_at_signer"]);

  const deps = { signer: async () => w.adapter };
  let res = await reconcile(deps);
  assert.equal(only(res, row.id).status, null);
  assert.match(only(res, row.id).reason, /still waiting/);
  assert.equal(reconcileNext(res).by, "owner");
  assert.equal(spent(), before + usd);

  // A command with no connection to that signer (the CLI's own wallet) cannot ask: it says who has to.
  for (const none of [{}, { signer: async () => outsider({ id: "another" }).adapter }]) {
    res = await reconcile(none);
    assert.match(only(res, row.id).reason, /no connection to that signer.*owner has to approve or decline/);
    assert.equal(only(res, row.id).status, null);
  }

  said = { status: "signed", payload: new Uint8Array(100) };
  res = await reconcile(deps);
  assert.equal(only(res, row.id).status, null, "a signature exists: it stays counted");
  assert.match(only(res, row.id).reason, /has signed it since/);

  said = { status: "refused", by: "person", reason: "declined on the phone" };
  res = await reconcile(deps);
  assert.equal(only(res, row.id).status, "failed");
  assert.match(only(res, row.id).reason, /did not sign it \(person: declined on the phone\)/);
  assert.equal(rowOf(row.id).status, "failed");
  assert.match(rowOf(row.id).reason, /declined on the phone/);
  assert.equal(spent(), before);
  assert.deepEqual(signerPending(), []);
});

test("an expired request is released with the reason; an answer nobody can read is not", async () => {
  const before = spent();
  let said;
  const w = outsider({ sign: { status: "awaiting_approval", ref: "req-2" }, lookup: () => said() });
  const { row, usd } = await sendWith(w);
  const deps = { signer: async () => w.adapter };
  for (const bad of [() => { throw new Error("down"); }, () => null, () => ({ status: "dispatch_unknown" })]) {
    said = bad;
    const res = await reconcile(deps);
    assert.equal(only(res, row.id).status, null);
    assert.equal(spent(), before + usd);
  }
  said = () => ({ status: "refused", by: "adapter", reason: "the request expired" });
  assert.equal(only(await reconcile(deps), row.id).status, "failed");
  assert.match(rowOf(row.id).reason, /expired/);
  assert.equal(spent(), before);
});

test("dispatch_unknown: stays counted, is never asked to sign again, and without a lookup the owner resolves it", async () => {
  const before = spent();
  const w = outsider({ sign: { status: "dispatch_unknown", ref: "req-3" } });
  const { error, row, usd } = await sendWith(w);
  assert.ok(error instanceof SignerUnknown, String(error));
  assert.deepEqual([row.status, row.signer_state, row.signer_ref], ["submitted", "dispatch_unknown", "req-3"]);
  const res = await reconcile({ signer: async () => w.adapter });
  assert.equal(only(res, row.id).status, null);
  assert.match(only(res, row.id).reason, /cannot be asked what became of a request: the owner has to approve or decline it there/);
  assert.equal(reconcileNext(res).action, "resolve_at_signer");
  assert.deepEqual(w.asked, ["sign"]);
  assert.equal(spent(), before + usd);
});

test("no answer of the signer and no reference: the owner resolves it", async () => {
  const w = outsider({ sign: { status: "dispatch_unknown" }, lookup: () => assert.fail("asked with no reference") });
  const { row } = await sendWith(w);
  const res = await reconcile({ signer: async () => w.adapter });
  assert.match(only(res, row.id).reason, /gave no reference/);
  assert.equal(only(res, row.id).status, null);
});

test("with the spending authority on, a send waiting at an outside signer is held there, never released as not sent", async () => {
  const before = process.env.SATO_AGENT_AUTHORITY;
  process.env.SATO_AGENT_AUTHORITY = "on";
  try {
    const { createAuthority } = await import("../src/authority/index.js");
    for (const sign of [{ status: "awaiting_approval", ref: "req-9" }, { status: "dispatch_unknown" }]) {
      const { error, row } = await sendWith(outsider({ sign }));
      assert.ok(error instanceof SignerAwaiting || error instanceof SignerUnknown, String(error));
      assert.equal(createAuthority().get(row.job_id)?.state, "held");
    }
  } finally {
    if (before === undefined) delete process.env.SATO_AGENT_AUTHORITY;
    else process.env.SATO_AGENT_AUTHORITY = before;
  }
});

test("sign release: exit 5 with a code, then the owner's approval stops counting it and records that it proves nothing", async () => {
  const before = spent();
  const { row } = await sendWith(outsider({ sign: { status: "awaiting_approval", ref: "req-r" } }));
  assert.ok(spent() > before);
  assert.equal(findAtSigner(row.id.slice(0, 8))?.id, row.id);
  assert.equal(findAtSigner(row.id.slice(0, 5)), null);
  const bin = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
  const release = (...more) => spawnSync(process.execPath, [bin, "sign", "release", row.id.slice(0, 8), ...more], { env: { ...process.env, SATO_AGENT_HOME: home }, encoding: "utf8" });
  const asked = release();
  assert.equal(asked.status, 5, asked.stderr);
  assert.match(asked.stdout + asked.stderr, /does not prove the request was not signed/);
  assert.equal(rowOf(row.id).status, "submitted");
  const done = release("--approve", /--approve ([0-9a-f]{8})/.exec(asked.stderr)[1]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /does not prove/);
  assert.equal(rowOf(row.id).status, "failed");
  assert.match(rowOf(row.id).reason, /not proof/);
  assert.equal(spent(), before);
  assert.equal(findAtSigner(row.id), null);
  assert.throws(() => releaseAtSigner(row.id), /no longer waiting/);
});

test("the same three answers behind a real EVM send: given back when refused, held and listed otherwise; nothing is broadcast", async () => {
  const { encodeFunctionData, erc20Abi } = await import("viem");
  const { executeEvmSend } = await import("../src/send/evm.js");
  const { createExternalEvmAdapter } = await import("../src/signers/external-evm.js");
  const { filled } = await import("./evm-fake-sign.js");
  const address = addresses().base;
  const token = "0x5555555555555555555555555555555555555555";
  const to = "0x4444444444444444444444444444444444444444";
  const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, 3_000_000n] });
  const plan = { chain: "base", to, asset: { symbol: "USDC", decimals: 6, address: token, native: false }, units: 3_000_000n, amountText: "3", usd: 3, unpriced: false, tx: { to: token, data, value: 0n }, gas: { limit: 100_000n } };
  const c = {
    account: { address },
    chainKey: "base",
    wallet: { prepareTransactionRequest: async (req) => ({ ...req, ...filled(req), nonce: 1 }), signTransaction: async () => assert.fail("the kit's own key was asked") },
    pub: { getBalance: async () => 10n ** 18n, sendRawTransaction: async () => assert.fail("something was broadcast") },
  };
  const run = async (answer) => {
    const signer = createExternalEvmAdapter({ address, signTransaction: async () => answer }, { id: "vault", approval: "per-tx" });
    const before = new Set(actions().map((a) => a.id));
    const spentBefore = spent();
    let error;
    await executeEvmSend(plan, { c, signer }).catch((e) => (error = e));
    const row = actions().find((a) => !before.has(a.id));
    return { error, row, counted: spent() - spentBefore };
  };

  const refused = await run({ status: "refused", by: "person", reason: "declined" });
  assert.ok(refused.error instanceof Refused, String(refused.error));
  assert.equal(refused.row.status, "failed");
  assert.equal(refused.counted, 0);

  const waiting = await run({ status: "awaiting_approval", ref: "req-7" });
  assert.ok(waiting.error instanceof SignerAwaiting, String(waiting.error));
  assert.equal(waiting.counted, 3);
  const unknown = await run({ status: "dispatch_unknown" });
  assert.ok(unknown.error instanceof SignerUnknown, String(unknown.error));
  assert.equal(unknown.counted, 3);
  const listed = signerPending();
  for (const [r, state] of [[waiting, "awaiting_approval"], [unknown, "dispatch_unknown"]]) {
    const p = listed.find((x) => x.id === r.row.id);
    assert.deepEqual([p?.signer, p?.state], ["vault", state]);
  }
});
