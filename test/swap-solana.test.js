// Solana swaps (USDC <-> SOL via Jupiter), offline.
//
// The fixtures in test/fixtures/swap-solana/ are REAL mainnet responses for a
// large, funded public wallet (recorded by record.mjs with Jupiter's public
// quote/build API and the public RPC; nothing signed, nothing sent): the quote,
// the built v0 transaction with its address lookup tables, and the RPC's
// unsigned simulation. Execution tests re-address a fixture to a throwaway key.
//
// SATO_AGENT_LIVE_READ=1 adds read-only checks against mainnet (Jupiter's
// quote/build endpoints and the RPC's simulateTransaction; still nothing signed).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { afterEach } from "node:test";
import {
  address,
  fetchAddressesForLookupTables,
  generateKeyPairSigner,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getProgramDerivedAddress,
  getAddressEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  createSolanaRpc,
  compileTransaction,
  createTransactionMessage,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  pipe,
  AccountRole,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda } from "@solana-program/token";
import { freshHome, raisesInForce } from "./helpers.js";
import { compile, fetchJupiterIdl } from "./fixtures/swap-solana/idl.mjs";

freshHome();
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt);
const { entries, spentLast24h } = await import("../src/ledger.js");
const { Pending, Refused } = await import("../src/errors.js");
const { SOLANA_GENESIS } = await import("../src/reconcile.js");
(await import("../src/wallet.js")).initWallet(); // proof is only looked for in a folder that has a sealed wallet
const { USDC_MINT, TOKEN_2022_PROGRAM } = await import("../src/solana.js");
const S = await import("../src/swap/solana.js");

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/swap-solana/${name}.json`, import.meta.url), "utf8"));
const USDC_SOL = fixture("usdc-to-sol");
const SOL_USDC = fixture("sol-to-usdc");
const NOFEE = fixture("usdc-to-sol-nofee");
// Long-tail tokens, recorded from mainnet 2026-10-09 (record.mjs): BONK is a classic SPL mint, SI a Token-2022 mint with a
// 1% transfer fee; WIF and GOAT are routed through other tokens (two and three hops); the "fresh" ones are for a wallet that
// holds nothing, so they are only decoded and inspected (they show the account creations).
const BONK_BUY = fixture("usdc-to-bonk");
const BONK_SELL = fixture("bonk-to-usdc");
const SOL_BONK = fixture("sol-to-bonk");
// A Token-2022 coin with one pool, of the kind Jupiter does not build with shared accounts: bought in the plain form, as `route_v2`
// (recorded from mainnet 2026-12-28; the swap for USDC goes USDC > SOL > coin).
const SOL_ONEPOOL = fixture("sol-to-onepool-plain-v2");
const USDC_ONEPOOL = fixture("usdc-to-onepool-plain-v2");
const FIRST_BUY = fixture("sol-to-onepool-first-buy"); // the wallet's first trade in that pool, as it was simulated
const BONK_SOL = fixture("bonk-to-sol");
const WIF_BUY = fixture("usdc-to-wif-multihop");
const GOAT_SELL = fixture("goat-to-usdc-multihop");
const SI_BUY = fixture("usdc-to-si-token2022");
const SI_SELL = fixture("si-to-usdc-token2022");
const FRESH_BUY = fixture("usdc-to-bonk-fresh");
const FRESH_SELL = fixture("bonk-to-sol-fresh");
const TAIL_FIXTURES = [BONK_BUY, BONK_SELL, SOL_BONK, BONK_SOL, WIF_BUY, GOAT_SELL, SI_BUY, SI_SELL];
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const SI = "DEW9dSN6QpWyNthphCpMmAbZP1Q4cEKR9xQXAri98WDP";
const JUP_IDL = fixture("jupiter-idl");
const WALLET = USDC_SOL.wallet;
const WSOL = S.WSOL_MINT;
const rules = (err) => err.refusals.map((r) => r.rule);

// ----------------------------------------------------------------- fakes

function fakeFetch(fx, { onRequest, edit } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    onRequest?.(url, init);
    const path = String(url).replace(S.JUPITER_API, "");
    const rec = fx.http.find((h) => (path.startsWith("/quote") ? h.url.startsWith("/quote") : h.url === path));
    let text = rec.text;
    if (edit) text = edit(path, text);
    return new Response(text, { status: rec.status });
  };
  return { fetch, calls };
}

/**
 * What a test's own hook threw inside the fake RPC. The kit catches a failed read and turns it into a refusal, so an assert that
 * failed in there would look like the refusal the test expects. It is kept here, and fails the test instead.
 */
const hookThrew = [];
const watched = (fn) => fn && ((...args) => {
  try {
    return fn(...args);
  } catch (err) {
    hookThrew.push(err);
    throw err;
  }
});
const failOnHookThrow = () => {
  const [first] = hookThrew.splice(0);
  if (first) throw first;
};
afterEach(failOnHookThrow);

/** An RPC that replays the recorded lookup tables and simulation, with knobs. */
function fakeRpc(fx, knobs = {}) {
  const o = { ...knobs };
  for (const k of ["onGetAccountInfo", "onSimulate", "editSim", "onBlockhashCheck"]) o[k] = watched(knobs[k]);
  if (typeof knobs.blockhashValid === "function") o.blockhashValid = watched(knobs.blockhashValid);
  const recorded = (method) => fx.rpc.find((c) => c.method === method).result;
  // `simThrows` and `tablesThrow`: one message for every request, or a list with one entry per request (null: that one is answered).
  const reads = { simulateTransaction: 0, getMultipleAccounts: 0 };
  const failing = (method, knob) => {
    const message = Array.isArray(knob) ? knob[reads[method]] : knob;
    reads[method]++;
    if (message) throw new Error(message);
  };
  const sent = [];
  const rpc = {
    reads,
    getMultipleAccounts: (addrs) => ({
      send: async () => {
        failing("getMultipleAccounts", o.tablesThrow);
        const rec = recorded("getMultipleAccounts");
        // Recorded for the same table list; serve it for any request of that list.
        return structuredClone(rec);
      },
    }),
    // A mint (or any account) read: served from what was recorded for that address, or from `o.accounts` (address -> RPC entry or null).
    getAccountInfo: (addr) => ({
      send: async () => {
        o.onGetAccountInfo?.(String(addr));
        if (o.accountsThrow) throw new Error(o.accountsThrow);
        if (o.accounts && String(addr) in o.accounts) return { context: { slot: 1n }, value: structuredClone(o.accounts[String(addr)]) };
        const rec = fx.rpc.find((c) => c.method === "getAccountInfo" && c.args[0] === String(addr));
        if (!rec) throw new Error(`no recorded getAccountInfo for ${addr}`);
        return structuredClone(rec.result);
      },
    }),
    simulateTransaction: (wire, opts) => ({
      send: async () => {
        o.onSimulate?.(wire, opts);
        failing("simulateTransaction", o.simThrows);
        const res = structuredClone(recorded("simulateTransaction"));
        o.editSim?.(res.value);
        return res;
      },
    }),
    isBlockhashValid: (blockhash, opts) => ({
      send: async () => {
        o.onBlockhashCheck?.(blockhash, opts);
        if (o.blockhashThrows) throw new Error(o.blockhashThrows);
        return { context: { slot: 1n }, value: typeof o.blockhashValid === "function" ? o.blockhashValid() : (o.blockhashValid ?? true) };
      },
    }),
    sendTransaction: (wire, opts) => ({
      send: async () => {
        sent.push({ wire, opts });
        if (o.sendThrows) throw o.sendThrows;
        return "sig";
      },
    }),
    getSignatureStatuses: () => ({
      send: async () => {
        const next = (o.statuses ?? [{ confirmationStatus: "confirmed", err: null }]).shift?.() ?? { confirmationStatus: "confirmed", err: null };
        if (next === "throw") throw new Error("flaky status read");
        return { value: [next === "none" ? null : next] };
      },
    }),
    getGenesisHash: () => ({ send: async () => SOLANA_GENESIS }),
    getTransaction: () => ({
      send: async () => {
        if (o.txThrows) throw new Error("not indexed yet");
        const sim = recorded("simulateTransaction").value;
        return {
          transaction: { message: { accountKeys: o.accountKeys } },
          meta: { fee: sim.fee, preBalances: sim.preBalances, postBalances: sim.postBalances, preTokenBalances: sim.preTokenBalances, postTokenBalances: sim.postTokenBalances, loadedAddresses: sim.loadedAddresses },
        };
      },
    }),
  };
  return { rpc, sent };
}

// ----------------------------------------------------------------- transaction surgery

const b64e = getBase64Encoder();
const b64d = getBase64Decoder();
function mutate(tx64, fn) {
  const tx = getTransactionDecoder().decode(b64e.encode(tx64));
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  fn(compiled);
  const messageBytes = getCompiledTransactionMessageEncoder().encode(compiled);
  const n = compiled.header.numSignerAccounts;
  const signatures = Object.fromEntries(compiled.staticAccounts.slice(0, n).map((a) => [a, null]));
  return b64d.decode(getTransactionEncoder().encode({ messageBytes, signatures }));
}
const compiledOf = (tx64) => getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(b64e.encode(tx64)).messageBytes);
const indexOf = (c, addr) => c.staticAccounts.indexOf(addr);

/** The fixture plan, rebuilt through planSolanaSwap against the recorded Jupiter replies. */
async function planFrom(fx, extra = {}) {
  const { fetch } = fakeFetch(fx);
  return S.planSolanaSwap(fx.request, { agent: fx.wallet, satoFeeBps: fx.request.satoFeeBps, satoFeeTier: "major", fetch, rpc: fakeRpc(fx).rpc, minGapMs: 0, now: () => fx.built_at, ...extra });
}
const verifyDeps = (fx, o) => ({ rpc: fakeRpc(fx, o).rpc, minGapMs: 0, sleep: async () => {} });
// fee_bps is what Sato Hub's quote disclosed: verify refuses an intent without it.
const intentOf = (fx) => ({ agent: fx.wallet, from: fx.request.from, to: fx.request.to, amount: fx.request.amount, fee_bps: fx.request.satoFeeBps, fee_tier: "major" });
const withTx = (plan, tx) => ({ ...plan, swap_transaction: tx });

async function refusedBy(plan, fx, o, intentEdit = {}) {
  try {
    await S.verifySolanaSwapPlan(plan, { ...intentOf(fx), ...intentEdit }, verifyDeps(fx, o));
  } catch (err) {
    failOnHookThrow();
    assert.ok(err instanceof Refused, `expected Refused, got ${err.stack}`);
    return rules(err);
  }
  assert.fail("expected a refusal");
}

/** Every refusal (rule + message) for a plan that fails verification. */
async function refusalsOf(plan, fx, o) {
  try {
    await S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx, o));
  } catch (err) {
    failOnHookThrow();
    assert.ok(err instanceof Refused, `expected Refused, got ${err.stack}`);
    return err.refusals;
  }
  assert.fail("expected a refusal");
}

// Jupiter's route instruction, taken apart and put back. The recorded builds end exactly
// where the arguments end (route plan, then in_amount u64, quoted_out u64, slippage u16, fee u8).
const jupiterIxs = (c) => c.instructions.filter((i) => c.staticAccounts[i.programAddressIndex] === S.JUPITER_PROGRAM);
const formOf = (ix) => Buffer.from(ix.data).subarray(0, 8).toString("hex");
const ARGS = 19;
function readArgs(ix) {
  const d = Buffer.from(ix.data);
  const t = d.length - ARGS;
  return { inAmount: d.readBigUInt64LE(t), quotedOut: d.readBigUInt64LE(t + 8), slippageBps: d.readUInt16LE(t + 16), feeBps: d[t + 18] };
}
function writeArgs(ix, a) {
  const d = Buffer.from(ix.data);
  const t = d.length - ARGS;
  if (a.inAmount !== undefined) d.writeBigUInt64LE(BigInt(a.inAmount), t);
  if (a.quotedOut !== undefined) d.writeBigUInt64LE(BigInt(a.quotedOut), t + 8);
  if (a.slippageBps !== undefined) d.writeUInt16LE(a.slippageBps, t + 16);
  if (a.feeBps !== undefined) d[t + 18] = a.feeBps;
  ix.data = new Uint8Array(d);
}
/** Tamper with Jupiter's arguments in a plan's transaction. */
const withArgs = (plan, a) => withTx(plan, mutate(plan.swap_transaction, (c) => writeArgs(jupiterIxs(c)[0], a)));
/** Point one of Jupiter's account slots at an account that is not the right one (added to the transaction as a read-only key). */
function withAccount(plan, slot, addr) {
  return withTx(plan, mutate(plan.swap_transaction, (c) => {
    const old = c.staticAccounts.length;
    c.staticAccounts.push(addr);
    c.header.numReadonlyNonSignerAccounts += 1;
    // Keys loaded from lookup tables come after the static ones: move them up by one.
    for (const i of c.instructions) {
      if (i.accountIndices) i.accountIndices = i.accountIndices.map((x) => (x >= old ? x + 1 : x));
      if (i.programAddressIndex >= old) i.programAddressIndex += 1;
    }
    jupiterIxs(c)[0].accountIndices[slot] = old;
  }));
}
const randomAddress = async () => (await generateKeyPairSigner()).address;

/** Edit the simulated state of the agent's SOL (keeps the account read-back consistent). */
const shiftAgentLamports = (delta) => (v) => {
  v.postBalances[0] = (BigInt(v.postBalances[0]) + BigInt(delta)).toString();
  v.accounts[0].lamports = v.postBalances[0];
};

// ----------------------------------------------------------------- pins

test("pins: the fee accounts re-derive from Sato's referral account, and the program ids are the right ones", async () => {
  const enc = getAddressEncoder();
  for (const [mint, expected] of Object.entries(S.SATO_FEE_ACCOUNTS)) {
    const [pda] = await getProgramDerivedAddress({
      programAddress: address("REFER4ZgmyYx9c6He5XfaTMiGfdLwRnkV4RPp9t9iF3"),
      seeds: [new TextEncoder().encode("referral_ata"), enc.encode(address(S.SATO_REFERRAL_ACCOUNT)), enc.encode(address(mint))],
    });
    assert.equal(pda, expected, `fee account for ${mint}`);
  }
  assert.equal(S.SATO_FEE_ACCOUNTS[USDC_MINT], "FMEXEnUt2fxKkZewdWq5PKebLw4vs1ddyayJjKap4LGo", "the USDC account Sato Hub's own tests pin");
  assert.deepEqual(Object.keys(S.SWAP_PROGRAM_ALLOWLIST).sort(), [
    "11111111111111111111111111111111",
    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    "ComputeBudget111111111111111111111111111111",
    "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  ]);
  assert.equal(TOKEN_2022_PROGRAM, "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
  assert.ok(Object.isFrozen(S.SATO_FEE_ACCOUNTS) && Object.isFrozen(S.SWAP_PROGRAM_ALLOWLIST));
});

// ----------------------------------------------------------------- plan

test("plan: USDC -> SOL asks Jupiter for the quote, then the build, with the pinned fee account and a capped priority fee", async () => {
  const { fetch, calls } = fakeFetch(USDC_SOL);
  const plan = await S.planSolanaSwap(USDC_SOL.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", feeAccount: S.SATO_FEE_ACCOUNTS[USDC_MINT], fetch, minGapMs: 0, now: () => USDC_SOL.built_at, userAgent: "SatoHub-swap-dev/1.0" });
  assert.equal(calls.length, 2);
  const quote = new URL(calls[0].url);
  assert.equal(quote.origin + quote.pathname, "https://api.jup.ag/swap/v1/quote");
  assert.equal(quote.searchParams.get("inputMint"), USDC_MINT);
  assert.equal(quote.searchParams.get("outputMint"), WSOL);
  assert.equal(quote.searchParams.get("amount"), "25000000");
  assert.equal(quote.searchParams.get("slippageBps"), "50");
  assert.equal(quote.searchParams.get("platformFeeBps"), "15");
  assert.equal(quote.searchParams.get("onlyDirectRoutes"), "true", "no route through a third token: the kit refuses to create accounts for one");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[1].url, "https://api.jup.ag/swap/v1/swap");
  assert.equal(calls[1].init.method, "POST");
  const body = JSON.parse(calls[1].init.body);
  assert.equal(body.userPublicKey, WALLET);
  assert.equal(body.feeAccount, "FMEXEnUt2fxKkZewdWq5PKebLw4vs1ddyayJjKap4LGo");
  assert.equal(body.wrapAndUnwrapSol, true);
  assert.equal(body.useSharedAccounts, false, "the plain route instruction is asked for: it is the only one the kit decodes");
  assert.equal(body.dynamicComputeUnitLimit, true);
  assert.equal(body.prioritizationFeeLamports.priorityLevelWithMaxLamports.maxLamports, 100_000);
  assert.ok(body.prioritizationFeeLamports.priorityLevelWithMaxLamports.maxLamports <= S.PRIORITY_MAX_LAMPORTS);
  for (const c of calls) {
    assert.ok(c.init.signal instanceof AbortSignal, "a timeout on every request");
    assert.equal(c.init.headers["user-agent"], "SatoHub-swap-dev/1.0");
  }
  assert.equal(plan.from, "USDC");
  assert.equal(plan.to, "SOL");
  assert.equal(plan.amount_in, "25000000");
  assert.equal(plan.fee.account, "FMEXEnUt2fxKkZewdWq5PKebLw4vs1ddyayJjKap4LGo");
  assert.equal(plan.fee.max_units, "37500");
  assert.ok(BigInt(plan.quote.min_out) < BigInt(plan.quote.out_amount));
  assert.equal(plan.usd_estimate, 25);
  assert.match(plan.disclosure.join("\n"), /Sato Hub fee: 0\.15% of the USDC you swap \(up to 0\.0375 USDC\).*FMEXEnUt2fxKkZewdWq5PKebLw4vs1ddyayJjKap4LGo.*same transaction/);
  assert.match(plan.disclosure.join("\n"), /at least [\d.]+ SOL/);
  assert.doesNotMatch(plan.disclosure.join("\n"), /\b(safe|secure|trusted|guaranteed?)\b/i);
  // The minimum shown is the quote less the owner's slippage, rounded down: what the transaction enforces.
  assert.equal(plan.quote.min_out, S.minOutFor(plan.quote.out_amount, 50).toString());
  assert.match(plan.disclosure.join("\n"), /That minimum is written into the transaction, and this kit reads it back out of the transaction and checks it before signing\. If the swap cannot deliver it, the transaction fails and nothing is swapped\./);
});

test("plan: SOL -> USDC takes the fee in wrapped SOL, to the pinned wSOL referral account", async () => {
  const { fetch, calls } = fakeFetch(SOL_USDC);
  const plan = await S.planSolanaSwap(SOL_USDC.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch, minGapMs: 0 });
  assert.equal(JSON.parse(calls[1].init.body).feeAccount, "HnyyFHhp3LQ6VfRn1AhPHSwboYYQa1HT7REaMfzsA8gx");
  assert.equal(plan.amount_in, "500000000");
  assert.equal(plan.fee.mint, WSOL);
  assert.equal(plan.fee.max_units, "750000");
  assert.equal(plan.usd_estimate, Number(plan.quote.out_amount) / 1e6, "USD size is read off the USDC leg");
  assert.match(plan.fee.text, /0\.00075 SOL/);
});

test("plan: amounts are strict (no rounding), an asset is USDC, SOL or a mint address, slippage is bounded", async () => {
  const base = { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch: fakeFetch(USDC_SOL).fetch, minGapMs: 0 };
  const bad = (p, re) => assert.rejects(S.planSolanaSwap(p, base), re);
  await bad({ from: "USDC", to: "SOL", amount: "1.0000001" }, /not a USDC amount/);
  await bad({ from: "SOL", to: "USDC", amount: "0.0000000001" }, /not a SOL amount/);
  await bad({ from: "USDC", to: "SOL", amount: "1e3" }, /not a USDC amount/);
  await bad({ from: "USDC", to: "SOL", amount: "0" }, /not a positive USDC amount/);
  await bad({ from: "SOL", to: "USDC", amount: "-1" }, /not a SOL amount/);
  await bad({ from: "USDC", to: "USDC", amount: "1" }, /two different assets/);
  await bad({ from: "USDC", to: "BONK", amount: "1" }, /"BONK" is not USDC, SOL, cbBTC or a Solana mint address/);
  await bad({ from: "USDC", to: "SOL", amount: "1", slippageBps: 0 }, /slippage/);
  await bad({ from: "USDC", to: "SOL", amount: "1", slippageBps: 10_000 }, /slippage/);
  await bad({ from: "USDC", to: "SOL", amount: "1", slippageBps: 12.5 }, /slippage/);
  assert.equal(S.solLamports("0.000000001"), 1n);
  assert.equal(S.solLamports("1.5"), 1_500_000_000n);
});

test("plan: with no rate stated the published one is asked for; 0 asks Jupiter for no fee; a fee account other than the pinned one is refused", async () => {
  const mk = (extra) => ({ agent: WALLET, fetch: fakeFetch(USDC_SOL).fetch, minGapMs: 0, ...extra });
  await assert.rejects(S.planSolanaSwap(USDC_SOL.request, mk({ satoFeeBps: 1.5 })), (e) => e.code === "solana_swap.bad_request" && /satoFeeBps/.test(e.message));
  await assert.rejects(S.planSolanaSwap(USDC_SOL.request, mk({ satoFeeBps: 15, satoFeeTier: "major", feeAccount: "11111111111111111111111111111111" })), (e) => e instanceof Refused && rules(e)[0] === "solana_swap.fee_account_unpinned");
  const silent = await S.planSolanaSwap(USDC_SOL.request, mk({ satoFeeBps: null }));
  assert.equal(silent.fee.bps, 15);
  const calls = [];
  const noFee = fakeFetch(NOFEE, { onRequest: (u, init) => calls.push([String(u), init?.body ? JSON.parse(init.body) : null]) });
  const plan = await S.planSolanaSwap(NOFEE.request, { agent: WALLET, satoFeeBps: 0, fetch: noFee.fetch, minGapMs: 0 });
  assert.deepEqual([plan.fee.bps, plan.fee.account], [0, null]);
  assert.ok(calls.length >= 2);
  assert.ok(calls.every(([u, body]) => !/platformFeeBps/.test(u) && !body?.feeAccount), "no fee parameter is sent");
  assert.equal(S.solanaFeeBps({ mintIn: USDC_MINT, mintOut: WSOL, stated: 500, tier: "major" }), 100, "never above the kit's ceiling");
  assert.equal(S.solanaFeeBps({ mintIn: BONK, mintOut: SI, stated: 75, tier: "token" }), 0, "no pinned account on either side");
});

// 2026-10-19: Jupiter answers 400 NOT_SUPPORTED when a token's best route runs through a venue it
// cannot build with shared accounts (order books such as Manifest or Hadron). The kit re-quotes
// without those venues and builds again, with the same fee; it never falls back to a fee-less build.
const NOT_SUPPORTED = JSON.stringify({ error: "Simple AMMs are not supported with shared accounts", errorCode: "NOT_SUPPORTED" });
function unbuildableFirst(fx, { failures = 1, status = 400, body = NOT_SUPPORTED, newVenueEachQuote = false, labels = null } = {}) {
  let n = 0;
  // Each quote is told apart: its own contextSlot, and (when asked) its own venue names.
  const relabel = (path, text) => {
    if (!path.startsWith("/quote")) return text;
    const q = JSON.parse(text);
    n += 1;
    q.contextSlot = 1_000_000 + n;
    if (newVenueEachQuote) for (const r of q.routePlan ?? []) r.swapInfo.label = `Book${n}`;
    else if (labels && n === 1) q.routePlan = labels.map((label) => ({ ...q.routePlan[0], swapInfo: { ...q.routePlan[0].swapInfo, label } }));
    return JSON.stringify(q);
  };
  const inner = fakeFetch(fx, { edit: relabel });
  const quotes = [];
  const swaps = [];
  let left = failures;
  const fetch = async (url, init) => {
    const path = String(url).replace(S.JUPITER_API, "");
    if (path.startsWith("/quote")) quotes.push(new URL(String(url)).searchParams);
    if (path === "/swap") {
      swaps.push(JSON.parse(init.body));
      if (left-- > 0) return new Response(body, { status });
    }
    return inner.fetch(url, init);
  };
  return { fetch, quotes, swaps };
}

test("plan: a token route Jupiter cannot build with shared accounts is re-quoted without its venues, and built with the same fee", async () => {
  const f = unbuildableFirst(SOL_BONK);
  const plan = await planFrom(SOL_BONK, { fetch: f.fetch });
  const labels = JSON.parse(SOL_BONK.http.find((h) => h.url.startsWith("/quote")).text).routePlan.map((r) => r.swapInfo.label);
  assert.equal(f.quotes.length, 2);
  assert.equal(f.quotes[0].has("excludeDexes"), false);
  assert.deepEqual(f.quotes[1].get("excludeDexes").split(","), [...new Set(labels)]);
  assert.equal(f.quotes[1].get("platformFeeBps"), String(SOL_BONK.request.satoFeeBps), "the re-quote carries the same fee");
  assert.equal(f.swaps.length, 2);
  for (const s of f.swaps) {
    assert.equal(s.useSharedAccounts, true, "never a plain route for a token");
    assert.equal(s.feeAccount, S.SATO_FEE_ACCOUNTS[WSOL], "never without the fee account");
  }
  // The NEW quote is what is built and what the plan shows, never the first one.
  assert.equal(f.swaps[0].quoteResponse.contextSlot, 1_000_001);
  assert.equal(f.swaps[1].quoteResponse.contextSlot, 1_000_002);
  assert.equal(plan.quote.context_slot, 1_000_002);
  assert.deepEqual(plan.excluded_venues, [...new Set(labels)]);
  assert.match(plan.disclosure.join("\n"), /^The best route \(through .+\) could not be built, so this is the next best route\. The estimate for the best route was [\d.]+ /m);
  assert.equal(plan.fee.bps, SOL_BONK.request.satoFeeBps);
  assert.equal((await S.verifySolanaSwapPlan(plan, intentOf(SOL_BONK), verifyDeps(SOL_BONK))).ok, true);
});

test("plan: order books on the failing route are left out first; the AMMs beside them stay", async () => {
  const f = unbuildableFirst(SOL_BONK, { labels: ["Whirlpool", "Manifest"] });
  const plan = await planFrom(SOL_BONK, { fetch: f.fetch });
  assert.equal(f.quotes[1].get("excludeDexes"), "Manifest");
  assert.deepEqual(plan.excluded_venues, ["Manifest"]);
});

test("plan: a stop on unbuildable routes carries a rule id, so the owner and Sato Hub can tell it from a timeout", async () => {
  const f = unbuildableFirst(SOL_BONK, { failures: 99, newVenueEachQuote: true });
  await assert.rejects(planFrom(SOL_BONK, { fetch: f.fetch }), (e) => e.code === "solana_swap.route_unbuildable");
  // A re-quote that fails for another reason (a rate limit) is that error, not "no other route".
  const limited = unbuildableFirst(SOL_BONK);
  const fetch429 = async (url, init) => (String(url).includes("excludeDexes") ? new Response("busy", { status: 503 }) : limited.fetch(url, init));
  // v0.6.3: it carries its own rule id (Jupiter unavailable), never no_buildable_route.
  await assert.rejects(planFrom(SOL_BONK, { fetch: fetch429 }), (e) => /Jupiter answered HTTP 503/.test(e.message) && e.code === "solana_swap.jupiter_unavailable");
  // A real no-route answer says so, with its rule id.
  const none = unbuildableFirst(SOL_BONK);
  // Jupiter's live answer (read 2026-10-19), with the message reworded so the code alone must match.
  const fetchNone = async (url, init) => (/excludeDexes|instructionVersion=V2/.test(String(url)) ? new Response(JSON.stringify({ error: "Nothing routable", errorCode: "NO_ROUTES_FOUND" }), { status: 400 }) : none.fetch(url, init));
  await assert.rejects(planFrom(SOL_BONK, { fetch: fetchNone }), (e) => e.code === "solana_swap.no_buildable_route" && /no other route was found/.test(e.message));
});

test("plan: after three rounds of unbuildable routes it stops, says why, and tells the bot not to swap another way", async () => {
  const f = unbuildableFirst(SOL_BONK, { failures: 99, newVenueEachQuote: true });
  await assert.rejects(planFrom(SOL_BONK, { fetch: f.fetch }), /this token's routes \(through Book1, Book2, Book3, Book4\) could not be built; nothing was signed\. Tell the owner; do not swap another way/);
  assert.deepEqual(f.swaps.map((s) => s.useSharedAccounts), [true, true, true, true, false], "the first build and three re-quoted ones, then the plain form once");
  assert.ok(f.swaps.every((s) => s.feeAccount === f.swaps[0].feeAccount), "the same fee account in every one of them");
  assert.deepEqual(f.quotes.slice(-2).map((q) => [q.get("excludeDexes"), q.get("instructionVersion")]), [["Book1,Book2,Book3", null], [null, "V2"]], "each round excludes every venue that failed so far; the plain form starts afresh");
  // A re-quote that only names venues already excluded (Jupiter ignored the exclusion) ends the rounds at once.
  const same = unbuildableFirst(SOL_BONK, { failures: 99 });
  await assert.rejects(planFrom(SOL_BONK, { fetch: same.fetch }), /do not swap another way\..*Both ways of building the buy were tried/);
  assert.deepEqual(same.swaps.map((s) => s.useSharedAccounts), [true, true, false]);
});

test("plan: only that answer, and only for a token swap, is re-quoted", async () => {
  // USDC <-> SOL never uses shared accounts: the same answer is just an error.
  const major = unbuildableFirst(USDC_SOL);
  await assert.rejects(planFrom(USDC_SOL, { fetch: major.fetch }), /Jupiter answered HTTP 400/);
  assert.equal(major.quotes.length, 1);
  // Any other 400 is not retried.
  const other = unbuildableFirst(SOL_BONK, { body: JSON.stringify({ error: "Insufficient liquidity", errorCode: "ROUTE_NOT_FOUND" }) });
  await assert.rejects(planFrom(SOL_BONK, { fetch: other.fetch }), /Jupiter answered HTTP 400/);
  assert.equal(other.quotes.length, 1);
});

// ---------------------------------------------------------------- a sale Jupiter will not build with shared accounts

const NO_ROUTES = JSON.stringify({ error: "No routes found", errorCode: "NO_ROUTES_FOUND" });
const CHANGED_HOPS = (mints) => (r, i) => ({ ...r, swapInfo: { ...r.swapInfo, inputMint: mints[i], outputMint: mints[i + 1] } });

/** A recorded shared-accounts build with its Jupiter instruction rewritten as the plain `route` (same route plan, numbers, accounts and tables). One recorded as `route_v2` stays as it is. */
const asPlainRoute = (tx64) => mutate(tx64, (c) => {
  const [jup] = jupiterIxs(c);
  if (formOf(jup) === S.JUPITER_ROUTE_V2_DISCRIMINATOR) return;
  const L = S.ROUTE_ACCOUNTS.shared_accounts_route;
  const a = jup.accountIndices;
  const program = a[L.program];
  jup.accountIndices = [a[L.tokenProgram], a[L.authority], a[L.source], a[L.dest], program, a[L.destMint], a[L.fee], a[L.program - 1], program, ...a.slice(L.min)];
  jup.data = Uint8Array.from([...Buffer.from(S.JUPITER_ROUTE_DISCRIMINATOR, "hex"), ...Buffer.from(jup.data).subarray(9)]); // the discriminator, then everything after the shared form's id byte
});

/**
 * Jupiter for a token it cannot build with shared accounts: every shared build is 400 NOT_SUPPORTED, a quote with exclusions finds
 * no route (or, with `moreRoutes`, always another venue), and the plain build is the recorded one.
 * `mints(params, plainWay)` gives the route's hops, on every quote but the shared form's with exclusions: a list of mints, or a
 * Response of its own. Its first hop keeps the recorded venue, a later one is on Hop<number of the quote>, or on `venue`.
 * `plain(reply)` edits the plain build's reply, or answers with a Response of its own.
 */
function sharedNeverBuilds(fx, { mints = null, plain = null, moreRoutes = false, onFallbackQuote = null, venue = null } = {}) {
  const inner = fakeFetch(fx);
  const quotes = [];
  const swaps = [];
  let plainWay = false; // the shared form has run out: no route is left, or its four builds are used
  const fetch = async (url, init) => {
    const path = String(url).replace(S.JUPITER_API, "");
    if (path.startsWith("/quote")) {
      const p = new URL(String(url)).searchParams;
      quotes.push(p);
      if (p.has("excludeDexes") && !moreRoutes && !(plainWay && mints)) {
        plainWay = true;
        return new Response(NO_ROUTES, { status: 400 });
      }
      const retry = swaps.length > 0 && !p.has("excludeDexes");
      if (retry && onFallbackQuote) return onFallbackQuote(p);
      const q = JSON.parse(await (await inner.fetch(url, init)).text());
      q.contextSlot = 3_000_000 + quotes.length;
      if (moreRoutes) for (const r of q.routePlan) r.swapInfo.label = `Book${quotes.length}`;
      const hops = mints?.(p, plainWay);
      if (hops instanceof Response) return hops;
      if (hops) {
        q.routePlan = hops.slice(1).map((_m, i) => CHANGED_HOPS(hops)(q.routePlan[Math.min(i, q.routePlan.length - 1)], i));
        for (const r of q.routePlan.slice(1)) r.swapInfo.label = venue ?? `Hop${quotes.length}`;
      }
      return new Response(JSON.stringify(q), { status: 200 });
    }
    const body = JSON.parse(init.body);
    swaps.push(body);
    if (swaps.length >= 4) plainWay = true;
    if (body.useSharedAccounts) return new Response(NOT_SUPPORTED, { status: 400 });
    const reply = JSON.parse(await (await inner.fetch(url, init)).text());
    reply.swapTransaction = asPlainRoute(reply.swapTransaction);
    const edited = plain?.(reply) ?? reply;
    return edited instanceof Response ? edited : new Response(JSON.stringify(edited), { status: 200 });
  };
  return { fetch, quotes, swaps };
}
const caught = (p) => p.then(() => assert.fail("expected an error"), (e) => e);

test("plan: a token SALE Jupiter will not build with shared accounts is built once in the plain form, with the same fee, and passes every check (to USDC and to SOL, classic and Token-2022)", async () => {
  for (const [fx, feeMint] of [[BONK_SELL, USDC_MINT], [BONK_SOL, WSOL], [SI_SELL, USDC_MINT]]) {
    const f = sharedNeverBuilds(fx);
    const plan = await planFrom(fx, { fetch: f.fetch });
    const tag = `${fx.request.from.slice(0, 4)} for ${fx.request.to}`;
    assert.deepEqual(f.swaps.map((s) => s.useSharedAccounts), [true, false], `${tag}: shared accounts are asked for first, the plain form once`);
    assert.deepEqual(f.quotes.map((q) => q.has("excludeDexes")), [false, true, false], `${tag}: the plain form is quoted fresh, with nothing left out`);
    assert.equal(f.quotes[2].toString(), f.quotes[0].toString(), `${tag}: the same question as the first quote (amount, slippage and fee)`);
    // Everything but the quote and the flag is the same request.
    const { quoteResponse: _a, useSharedAccounts: _b, ...first } = f.swaps[0];
    const { quoteResponse: fresh, useSharedAccounts: _d, ...last } = f.swaps[1];
    assert.deepEqual(last, first, tag);
    assert.equal(last.feeAccount, S.SATO_FEE_ACCOUNTS[feeMint], `${tag}: the pinned fee account`);
    assert.equal(fresh.contextSlot, plan.quote.context_slot, `${tag}: the plan shows the quote that was built`);
    assert.equal(plan.build, "plain");
    assert.equal(plan.fee.bps, fx.request.satoFeeBps);
    assert.equal(plan.excluded_venues, undefined, `${tag}: nothing is left out of the route shown`);
    assert.doesNotMatch(plan.disclosure.join("\n"), /next best route/);
    const ok = await S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx));
    assert.equal(ok.ok, true, tag);
    assert.equal(ok.jupiter.instruction ?? "route", "route", tag);
    assert.equal(Buffer.from(jupiterIxs(compiledOf(plan.swap_transaction))[0].data.subarray(0, 8)).toString("hex"), S.JUPITER_ROUTE_DISCRIMINATOR);
  }
});

/** A sale whose route ends through a third token until Jupiter is asked for a small one: the longest way to a plain build. */
const SMALL_ONLY = { moreRoutes: true, mints: (p) => (p.has("maxAccounts") ? [BONK, WSOL, USDC_MINT] : [BONK, SI, USDC_MINT]) };

test("plan: the plain form also follows the last of the re-quoted rounds, and no plan asks Jupiter more than twelve times", async () => {
  const f = sharedNeverBuilds(BONK_SELL, SMALL_ONLY);
  const plan = await planFrom(BONK_SELL, { fetch: f.fetch });
  assert.equal(plan.build, "plain");
  assert.deepEqual(f.swaps.map((s) => s.useSharedAccounts), [true, true, true, true, false]);
  assert.equal(f.quotes.length, 7, "the first quote, three rounds, and three for the plain form");
  assert.equal(f.quotes.length + f.swaps.length, 12);
  // When no route can be used in the end, it is one question less.
  const never = sharedNeverBuilds(BONK_SELL, { moreRoutes: true, mints: () => [BONK, SI, USDC_MINT] });
  const e = await caught(planFrom(BONK_SELL, { fetch: never.fetch }));
  assert.equal(e.code, "solana_swap.route_unbuildable");
  assert.deepEqual(never.swaps.map((s) => s.useSharedAccounts), [true, true, true, true]);
  assert.equal(never.quotes.length + never.swaps.length, 11);
});

test("plan: a later plan of the same swap starts from what Jupiter could not build, with a fresh quote and no search of its own; another swap knows nothing of it", async () => {
  const f = sharedNeverBuilds(BONK_SELL, SMALL_ONLY);
  const asked = () => f.quotes.length + f.swaps.length;
  const routeMemory = {};
  const said = [];
  const deps = { fetch: f.fetch, routeMemory, progress: (line) => said.push(line) };
  const first = await planFrom(BONK_SELL, deps);
  assert.equal(asked(), 12);
  const second = await planFrom(BONK_SELL, deps);
  assert.equal(asked(), 14, "one quote and one build");
  assert.equal(f.quotes.at(-1).get("maxAccounts"), "30", "asked the way that worked");
  assert.equal(second.first_quote_out_amount, first.first_quote_out_amount);
  assert.equal(second.build, "plain");
  assert.equal(f.swaps.at(-1).useSharedAccounts, false);
  assert.notEqual(second.quote.context_slot, first.quote.context_slot, "its own fresh quote");
  await S.verifySolanaSwapPlan(second, intentOf(BONK_SELL), verifyDeps(BONK_SELL)); // it passes every check, like the first
  // The line before the plain build is said once in one swap, and gives no reason to worry about an outcome.
  assert.deepEqual(said, ["Looking for another way to build this sale; this can take a few seconds."]);
  const other = sharedNeverBuilds(BONK_SELL, SMALL_ONLY);
  await planFrom(BONK_SELL, { fetch: other.fetch });
  assert.equal(other.quotes.length + other.swaps.length, 12, "without that memory it starts from the beginning");
  // The re-quotes are counted over the whole swap: when the way that worked stops working, a later plan does not search again.
  let plans = 0;
  const lost = sharedNeverBuilds(BONK_SELL, { moreRoutes: true, mints: (p) => (p.has("maxAccounts") && plans === 0 ? [BONK, WSOL, USDC_MINT] : [BONK, SI, USDC_MINT]) });
  const lostMemory = {};
  await planFrom(BONK_SELL, { fetch: lost.fetch, routeMemory: lostMemory });
  plans++;
  assert.equal((await caught(planFrom(BONK_SELL, { fetch: lost.fetch, routeMemory: lostMemory }))).code, "solana_swap.route_unbuildable");
  assert.equal(lost.quotes.length + lost.swaps.length, 13);

  // Venues left out of one plan are left out of the next one's first quote, and the owner is told the same.
  const books = unbuildableFirst(BONK_SELL);
  const seen = [];
  const fetch = async (url, init) => (seen.push(String(url)), books.fetch(url, init));
  const memory = {};
  const one = await planFrom(BONK_SELL, { fetch, routeMemory: memory });
  const calls = seen.length;
  const two = await planFrom(BONK_SELL, { fetch, routeMemory: memory });
  assert.equal(seen.length - calls, 2, "one quote and one build");
  assert.equal(new URL(seen[calls]).searchParams.get("excludeDexes"), one.excluded_venues.join(","));
  assert.deepEqual(two.excluded_venues, one.excluded_venues);
  assert.equal(two.first_quote_out_amount, one.first_quote_out_amount);
  assert.equal(two.build, "shared");
  assert.match(one.disclosure.at(-1), /estimate for the best route was [\d.]+ USDC\.$/);
  assert.match(two.disclosure.at(-1), /estimate for the best route was [\d.]+ USDC when the kit first asked for this swap, a little earlier\.$/);
  // The same for a buy: the later plan is one fresh quote and one plain build, both asked for the way that worked.
  const buy = sharedNeverBuilds(BONK_BUY);
  const bought = {};
  for (let i = 0; i < 2; i++) assert.equal((await planFrom(BONK_BUY, { fetch: buy.fetch, routeMemory: bought })).build, "plain_v2");
  assert.deepEqual(buy.swaps.map((s) => s.useSharedAccounts), [true, false, false]);
  assert.deepEqual(buy.quotes.map((q) => q.get("instructionVersion")), [null, null, "V2", "V2"]);
});

/** Jupiter with a list of answers to /quote, in order: { label, out } relabels and reprices the fixture's own, "none" is no route, a number an HTTP error. */
function quotesInOrder(fx, answers) {
  const inner = fakeFetch(fx, {
    edit: (path, text) => {
      const a = answers[asked.length - 1];
      if (!path.startsWith("/quote") || typeof a !== "object") return text;
      const q = JSON.parse(text);
      q.routePlan = [{ ...q.routePlan[0], swapInfo: { ...q.routePlan[0].swapInfo, label: a.label } }];
      if (a.out) {
        q.outAmount = String(a.out);
        q.otherAmountThreshold = String((BigInt(a.out) * BigInt(10_000 - q.slippageBps) + 9_999n) / 10_000n);
      }
      return JSON.stringify(q);
    },
  });
  const asked = [];
  const fetch = async (url, init) => {
    if (!String(url).includes("/quote?")) return inner.fetch(url, init);
    asked.push(new URL(String(url)).searchParams);
    const a = answers[asked.length - 1];
    if (a === "none") return new Response('{"errorCode":"NO_ROUTES_FOUND"}', { status: 400 });
    if (typeof a === "number") return new Response("busy", { status: a });
    return inner.fetch(url, init);
  };
  return { fetch, asked, excluded: () => asked.map((q) => q.get("excludeDexes")) };
}

test("plan: after a route paid less than quoted, the next plan asks around its venues, with everything else the same; they add up over the tries", async () => {
  const f = quotesInOrder(USDC_SOL, [{ label: "Manifest" }, { label: "Meteora DLMM Pro" }, { label: "BisonFi" }]);
  const routeMemory = {};
  const deps = { fetch: f.fetch, routeMemory };
  for (let i = 0; i < 3; i++) {
    await planFrom(USDC_SOL, deps);
    S.noteShortfall(routeMemory);
  }
  assert.deepEqual(f.excluded(), [null, "Manifest", "Manifest,Meteora DLMM Pro"]);
  for (const q of f.asked) {
    q.delete("excludeDexes");
    assert.equal(q.toString(), f.asked[0].toString(), "the same amount, slippage and fee");
  }
  // Without a shortfall nothing is avoided, and another swap knows nothing of it.
  const plain = quotesInOrder(USDC_SOL, [{ label: "Manifest" }, { label: "Manifest" }]);
  const memory = {};
  await planFrom(USDC_SOL, { fetch: plain.fetch, routeMemory: memory });
  await planFrom(USDC_SOL, { fetch: plain.fetch, routeMemory: memory });
  assert.deepEqual(plain.excluded(), [null, null]);
  S.noteShortfall({});
  S.noteShortfall(undefined);
});

test("plan: a venue that fell short is only a preference: with no other route, or only a much worse one, the quote is asked for as before", async () => {
  const out = 1_000_000_000n;
  const second = async (...answers) => {
    const f = quotesInOrder(USDC_SOL, [{ label: "Manifest", out }, ...answers]);
    const routeMemory = {};
    await planFrom(USDC_SOL, { fetch: f.fetch, routeMemory });
    S.noteShortfall(routeMemory);
    const plan = await planFrom(USDC_SOL, { fetch: f.fetch, routeMemory }).catch((e) => e);
    return { f, plan };
  };
  const none = await second("none", { label: "Manifest", out });
  assert.deepEqual(none.f.excluded(), [null, "Manifest", null]);
  assert.equal(none.plan.quote.out_amount, String(out));
  const thin = await second({ label: "Thin", out: (out * 9_799n) / 10_000n }, { label: "Manifest", out });
  assert.deepEqual(thin.f.excluded(), [null, "Manifest", null], "more than 2% worse: not taken");
  assert.equal(thin.plan.quote.out_amount, String(out));
  const near = await second({ label: "Next", out: (out * 9_800n) / 10_000n });
  assert.deepEqual(near.f.excluded(), [null, "Manifest"]);
  assert.equal(near.plan.quote.out_amount, String((out * 9_800n) / 10_000n), "up to 2% worse is");
  // An outage is not "no route": it is said as what it is.
  const down = await second(503);
  assert.equal(down.plan.code, "solana_swap.jupiter_unavailable");
});

test("plan: avoiding venues that fell short never stops a swap: when the rounds run out it is dropped, and one more quote is built", async () => {
  // Every venue but the one that fell short is one Jupiter cannot build with, or one this kit cannot read.
  for (const [fx, body] of [[SOL_BONK, NOT_SUPPORTED], [USDC_SOL, null]]) {
    const run = async (short) => {
      const f = quotesInOrder(fx, [{ label: "Best" }, ...["B1", "B2", "B3", "B4", "Best", "Best"].map((label) => ({ label }))]);
      const unread = body ? null : unknownVenueFirst(fx, { rounds: 99 });
      const routeMemory = {};
      let builds = 0;
      const fetch = async (url, init) => {
        if (!String(url).endsWith("/swap")) return f.fetch(url, init);
        builds++;
        if (JSON.parse(init.body).useSharedAccounts === false && body) return new Response(body, { status: 400 }); // nor in the plain form
        if (JSON.parse(init.body).quoteResponse.routePlan[0].swapInfo.label === "Best") return f.fetch(url, init);
        return body ? new Response(body, { status: 400 }) : unread.fetch(url, init);
      };
      await planFrom(fx, { fetch, routeMemory });
      if (short) S.noteShortfall(routeMemory);
      else routeMemory.excluded = undefined;
      const plan = await planFrom(fx, { fetch, routeMemory }).catch((e) => e);
      return { f, plan, builds };
    };
    const { f, plan, builds } = await run(true);
    assert.equal(plan.build, body ? "shared" : "plain", plan.stack);
    assert.deepEqual(f.excluded(), [null, "Best", "B1,Best", "B1,B2,Best", "B1,B2,B3,Best", "B1,B2,B3,B4"], "only what could not be built stays left out");
    assert.equal(builds, 6, "one more than the three rounds");
    // Without that preference the rounds end where they did.
    const none = await run(false);
    assert.match(none.plan.code, /no_buildable_route|route_unbuildable|venue_unreadable/);
    assert.equal(none.builds, body ? 6 : 5, "a buy is then tried once in the plain form");
  }
});

test("plan: a preferred route that cannot be built and names no venue does not stop the swap either: the preference is dropped", async () => {
  for (const [fx, body] of [[SOL_BONK, NOT_SUPPORTED], [USDC_SOL, null]]) {
    const run = async (short) => {
      const f = quotesInOrder(fx, [{ label: "Best" }, { label: "?" }, { label: "Best" }]);
      const unread = body ? null : unknownVenueFirst(fx, { rounds: 99 });
      const routeMemory = {};
      const fetch = async (url, init) => {
        if (!String(url).endsWith("/swap")) return f.fetch(url, init);
        if (JSON.parse(init.body).useSharedAccounts === false && body) return new Response(body, { status: 400 }); // nor in the plain form
        if (JSON.parse(init.body).quoteResponse.routePlan[0].swapInfo.label === "Best") return f.fetch(url, init);
        return body ? new Response(body, { status: 400 }) : unread.fetch(url, init);
      };
      await planFrom(fx, { fetch, routeMemory });
      if (short) S.noteShortfall(routeMemory);
      return { f, plan: await planFrom(fx, { fetch, routeMemory }).catch((e) => e) };
    };
    const { f, plan } = await run(true);
    assert.equal(plan.build, body ? "shared" : "plain", plan.stack);
    assert.deepEqual(f.excluded(), [null, "Best", null]);
    const none = await run(false);
    assert.match(none.plan.code, /no_buildable_route|route_unbuildable|venue_unreadable/, "with no preference to drop, it stops as before");
  }
});

test("plan: the plain form is never used when the shared build works, and only a buy asks for route_v2", async () => {
  // A buy whose plain form Jupiter will not quote or build either is the stop it always was.
  for (const fx of [BONK_BUY, SOL_BONK, SI_BUY]) {
    const f = sharedNeverBuilds(fx, { onFallbackQuote: () => new Response(NO_ROUTES, { status: 400 }) });
    const e = await caught(planFrom(fx, { fetch: f.fetch }));
    assert.equal(e.code, "solana_swap.no_buildable_route");
    assert.deepEqual(f.swaps.map((s) => s.useSharedAccounts), [true], fx.request.to);
    assert.deepEqual(f.quotes.slice(0, 2).map((q) => q.get("instructionVersion")), [null, null]);
    assert.ok(f.quotes.length > 2 && f.quotes.slice(2).every((q) => q.get("instructionVersion") === "V2"));
    assert.match(e.message, /no other route was found; nothing was signed\. Tell the owner; do not swap another way\. Repeating the same swap will not help\.$/);
  }
  // A sale keeps the plain route: route_v2 is asked for by a buy alone.
  const sale = sharedNeverBuilds(BONK_SELL);
  assert.equal((await planFrom(BONK_SELL, { fetch: sale.fetch })).build, "plain");
  assert.ok(sale.quotes.every((q) => !q.has("instructionVersion")));
  for (const fx of [BONK_SELL, BONK_SOL, SI_SELL, GOAT_SELL]) {
    const { fetch, calls } = fakeFetch(fx);
    const plan = await planFrom(fx, { fetch });
    assert.equal(plan.build, "shared");
    assert.ok(calls.every((c) => !c.url.includes("instructionVersion")));
    assert.deepEqual(calls.filter((c) => c.url.endsWith("/swap")).map((c) => JSON.parse(c.init.body).useSharedAccounts), [true]);
  }
  // A sale that a re-quote rescues stays on shared accounts.
  const rescued = unbuildableFirst(BONK_SELL);
  assert.equal((await planFrom(BONK_SELL, { fetch: rescued.fetch })).build, "shared");
  assert.ok(rescued.swaps.every((s) => s.useSharedAccounts === true));
  assert.equal((await planFrom(USDC_SOL)).build, "plain");
  // A venue the kit cannot read is another stop: no plain build follows it.
  const unread = unknownVenueFirst(BONK_SELL, { rounds: 99 });
  assert.equal((await caught(planFrom(BONK_SELL, { fetch: unread.fetch }))).code, "solana_swap.venue_unreadable");
  assert.ok(unread.swaps.every((s) => s.useSharedAccounts === true));
});

test("plan: a plain route may pass through the token, USDC and SOL only; one through another mint is quoted again without that hop's venue", async () => {
  const third = await randomAddress();
  const HOPS = { own: [BONK, WSOL, USDC_MINT], third: [BONK, WSOL, third, USDC_MINT] };
  const pool = BONK_SELL.http.map((h) => JSON.parse(h.text)).find((q) => q.routePlan).routePlan[0].swapInfo.label; // the venue the token itself is sold through
  // What each quote for the plain form leaves out, and its size limit. The first two quotes are the shared form's.
  const ways = (f) => f.quotes.slice(2).map((q) => [q.get("excludeDexes"), q.get("maxAccounts")]);
  // The question is the same otherwise: amount, slippage, fee and kind of route.
  const sameQuestion = (f) => {
    const bare = (q) => { const c = new URLSearchParams(q); c.delete("excludeDexes"); c.delete("maxAccounts"); return c.toString(); };
    for (const q of f.quotes) assert.equal(bare(q), bare(f.quotes[0]));
  };

  // The first quote showed the third token, so the plain form starts without that venue.
  const once = sharedNeverBuilds(BONK_SELL, { mints: (_p, plainWay) => (plainWay ? HOPS.own : HOPS.third) });
  const routeMemory = {};
  const plan = await planFrom(BONK_SELL, { fetch: once.fetch, routeMemory });
  assert.equal(plan.build, "plain");
  assert.deepEqual(ways(once), [["Hop1", null]]);
  sameQuestion(once);
  assert.equal(once.swaps.at(-1).quoteResponse.contextSlot, 3_000_003, "the quote that stays in the wallet's accounts is the one built");
  assert.equal(plan.quote.context_slot, 3_000_003);
  assert.equal((await S.verifySolanaSwapPlan(plan, intentOf(BONK_SELL), verifyDeps(BONK_SELL))).ok, true);
  assert.deepEqual(plan.excluded_venues, ["Hop1"]);
  assert.match(plan.disclosure.at(-1), /^The best route for this sale could not be built, so this one is used instead\. It passes through .+, USDC and SOL only\. The estimate for the best route was [\d.]+ USDC when the kit first asked/);
  assert.doesNotMatch(plan.disclosure.join("\n"), /next best route/);
  // A later plan asks the same way at once.
  await planFrom(BONK_SELL, { fetch: once.fetch, routeMemory });
  assert.deepEqual(ways(once), [["Hop1", null], ["Hop1", null]]);

  // Seen only on the fresh quote, then once more: every such venue so far is left out.
  const twice = sharedNeverBuilds(BONK_SELL, { mints: (p, plainWay) => (plainWay && !(p.get("excludeDexes") ?? "").includes("Hop") ? HOPS.third : HOPS.own) });
  await planFrom(BONK_SELL, { fetch: twice.fetch });
  assert.deepEqual(ways(twice), [[null, null], ["Hop3", null]]);
  const more = sharedNeverBuilds(BONK_SELL, { mints: (p) => (p.get("excludeDexes") === "Hop1,Hop3" ? HOPS.own : HOPS.third) });
  await planFrom(BONK_SELL, { fetch: more.fetch });
  assert.deepEqual(ways(more), [["Hop1", null], ["Hop1,Hop3", null]]);
  sameQuestion(more);

  // No route without those venues, or nothing that may be left out (the token's own pool is on the same venue): a small route.
  const small = (p) => (p.has("maxAccounts") ? HOPS.own : p.has("excludeDexes") ? new Response(NO_ROUTES, { status: 400 }) : HOPS.third);
  const none = sharedNeverBuilds(BONK_SELL, { mints: small });
  const smallPlan = await planFrom(BONK_SELL, { fetch: none.fetch });
  assert.deepEqual(ways(none), [["Hop1", null], [null, "30"]]);
  sameQuestion(none);
  assert.equal(smallPlan.excluded_venues, undefined, "nothing was left out of that one");
  assert.match(smallPlan.disclosure.at(-1), /The best route for this sale could not be built, so this one is used instead/);
  const samePool = sharedNeverBuilds(BONK_SELL, { mints: small, venue: pool });
  await planFrom(BONK_SELL, { fetch: samePool.fetch });
  assert.deepEqual(ways(samePool), [[null, null], [null, "30"]]);

  // Through SOL is one of the agent's own accounts: no second asking.
  const own = sharedNeverBuilds(BONK_SELL, { mints: () => HOPS.own });
  const ownPlan = await planFrom(BONK_SELL, { fetch: own.fetch });
  assert.deepEqual(ways(own), [[null, null]]);
  assert.doesNotMatch(ownPlan.disclosure.join("\n"), /another token/);
  // Always through a third token, or no route named, or no small route: the original stop, and no plain build is asked for.
  const nothingSmall = (p) => (p.has("maxAccounts") ? new Response(NO_ROUTES, { status: 400 }) : HOPS.third);
  for (const mints of [() => HOPS.third, () => [BONK, undefined, USDC_MINT], nothingSmall]) {
    const never = sharedNeverBuilds(BONK_SELL, { mints });
    const e = await caught(planFrom(BONK_SELL, { fetch: never.fetch }));
    assert.equal(e.code, "solana_swap.no_buildable_route");
    assert.match(e.message, /Tell the owner; do not swap another way\. Repeating the same swap will not help, and a very small holding can cost more to sell than it returns\./);
    assert.ok(never.swaps.every((s) => s.useSharedAccounts === true));
    assert.deepEqual(ways(never), [["Hop1", null], ["Hop1,Hop3", null], [null, "30"]]);
  }
  // The small route is reached early and goes through a third token too: that venue is left out of it, and the count still holds.
  const early = sharedNeverBuilds(BONK_SELL, { mints: (p) => (p.has("excludeDexes") && !p.has("maxAccounts") ? new Response(NO_ROUTES, { status: 400 }) : HOPS.third) });
  assert.equal((await caught(planFrom(BONK_SELL, { fetch: early.fetch }))).code, "solana_swap.no_buildable_route");
  assert.deepEqual(ways(early), [["Hop1", null], [null, "30"], ["Hop4", "30"]]);
  // A busy Jupiter on a re-quote is that error, not "no route".
  const busy = sharedNeverBuilds(BONK_SELL, { mints: (_p, plainWay) => (plainWay ? new Response("busy", { status: 503 }) : HOPS.third) });
  assert.equal((await caught(planFrom(BONK_SELL, { fetch: busy.fetch }))).code, "solana_swap.jupiter_unavailable");
});

test("plan: when the plain build fails too, the stop keeps its own rule id and says both ways were tried", async () => {
  const both = /nothing was signed\. Tell the owner; do not swap another way\. Repeating the same swap will not help, and a very small holding can cost more to sell than it returns\. Both ways of building the sale were tried/;
  const refused = sharedNeverBuilds(BONK_SELL, { plain: () => new Response(JSON.stringify({ error: "cannot build" }), { status: 400 }) });
  const a = await caught(planFrom(BONK_SELL, { fetch: refused.fetch }));
  assert.equal(a.code, "solana_swap.no_buildable_route");
  assert.match(a.message, both);
  assert.equal(refused.swaps.length, 2, "one plain build, never a second");
  // Its simulation failing is the same stop: with the 1000 characters the command line shows, the advice is never cut.
  const failed = sharedNeverBuilds(BONK_SELL, { moreRoutes: true, plain: (r) => ({ ...r, simulationError: { errorCode: "TRANSACTION_ERROR", error: "custom program error: 0x1789" } }) });
  const b = await caught(planFrom(BONK_SELL, { fetch: failed.fetch }));
  assert.equal(b.code, "solana_swap.route_unbuildable");
  assert.match(b.message.slice(0, 1000), both);
  assert.match(b.message, /0x1789.*held in an account Jupiter does not use for this wallet/);
  // A price that moved is the one reason another try can change: it is not called hopeless.
  const moved = sharedNeverBuilds(BONK_SELL, { plain: (r) => ({ ...r, simulationError: { error: "custom program error: 0x1771" } }) });
  const c = await caught(planFrom(BONK_SELL, { fetch: moved.fetch }));
  assert.equal(c.code, "solana_swap.no_buildable_route");
  assert.doesNotMatch(c.message, /will not help/);
  // No route for the fresh quote is the original stop; a busy Jupiter is that error, as on a first quote.
  const none = sharedNeverBuilds(BONK_SELL, { onFallbackQuote: () => new Response(NO_ROUTES, { status: 400 }) });
  assert.equal((await caught(planFrom(BONK_SELL, { fetch: none.fetch }))).code, "solana_swap.no_buildable_route");
  const down = sharedNeverBuilds(BONK_SELL, { onFallbackQuote: () => new Response("busy", { status: 503 }) });
  assert.equal((await caught(planFrom(BONK_SELL, { fetch: down.fetch }))).code, "solana_swap.jupiter_unavailable");
  // A plain build through a venue the kit cannot read is not built around: it stops as unreadable.
  const unread = sharedNeverBuilds(BONK_SELL, { plain: (r) => ({ ...r, swapTransaction: mutate(r.swapTransaction, (x) => { const d = Uint8Array.from(jupiterIxs(x)[0].data); d[12] = S.ROUTE_LAYOUT.enums.Swap.variants; jupiterIxs(x)[0].data = d; }) }) });
  assert.equal((await caught(planFrom(BONK_SELL, { fetch: unread.fetch }))).code, "solana_swap.venue_unreadable");
});

test("verify: a plain build of a sale is held to every check (fee, minimum, recipient, and what the simulation moves)", async () => {
  const stranger = await randomAddress();
  for (const fx of [BONK_SELL, BONK_SOL]) {
    const plan = await planFrom(fx, { fetch: sharedNeverBuilds(fx).fetch });
    assert.equal(plan.build, "plain");
    const L = S.ROUTE_ACCOUNTS.route;
    assert.ok((await refusedBy(withArgs(plan, { feeBps: 0 }), fx)).includes("solana_swap.fee_not_as_disclosed"));
    assert.ok((await refusedBy(withArgs(plan, { quotedOut: 1n }), fx)).includes("solana_swap.min_out_not_enforced"));
    assert.ok((await refusedBy(withArgs(plan, { slippageBps: 5000 }), fx)).includes("solana_swap.min_out_not_enforced"));
    assert.ok((await refusedBy(withAccount(plan, L.dest, stranger), fx)).includes("solana_swap.recipient_not_agent"));
    assert.ok((await refusedBy(withAccount(plan, L.fee, stranger), fx)).includes("solana_swap.fee_not_as_disclosed"));
    assert.deepEqual(await refusedBy(plan, fx, { editSim: (v) => (v.err = { InstructionError: [2, { Custom: 6001 }] }) }), ["solana_swap.sim_failed"]);
    // The label on the plan decides nothing: the instruction itself is read.
    assert.ok((await refusedBy({ ...withArgs(plan, { feeBps: 0 }), build: "shared" }, fx)).includes("solana_swap.fee_not_as_disclosed"));
  }
});

/** The kit's plan for a coin only the plain form can buy: shared accounts refused, no other route, then the recorded quote and build. */
const planOnePool = async (fx, extra) => planFrom(fx, { fetch: sharedNeverBuilds(fx).fetch, ...extra });
/** route_v2's arguments sit at fixed places before the route plan: rewrite one of them. */
const V2_ARGS = { inAmount: [8, 8], quotedOut: [16, 8], slippageBps: [24, 2], feeBps: [26, 2], positiveSlippageBps: [28, 2] };
const editV2 = (plan, fn) => withTx(plan, mutate(plan.swap_transaction, (c) => fn(jupiterIxs(c)[0])));
const withV2Args = (plan, a) => editV2(plan, (ix) => {
  const d = Buffer.from(ix.data);
  for (const [k, v] of Object.entries(a)) V2_ARGS[k][1] === 8 ? d.writeBigUInt64LE(BigInt(v), V2_ARGS[k][0]) : d.writeUInt16LE(v, V2_ARGS[k][0]);
  ix.data = new Uint8Array(d);
});

test("plan and verify: a coin only the plain form can buy is bought with route_v2, for SOL and for USDC, with the same fee to the same account", async () => {
  for (const [fx, feeMint, hops] of [[SOL_ONEPOOL, WSOL, 1], [USDC_ONEPOOL, USDC_MINT, 2]]) {
    const f = sharedNeverBuilds(fx);
    const said = [];
    const plan = await planFrom(fx, { fetch: f.fetch, progress: (line) => said.push(line) });
    const tag = `${fx.request.from} for the coin`;
    assert.equal(plan.build, "plain_v2", tag);
    assert.deepEqual(f.swaps.map((s) => s.useSharedAccounts), [true, false], `${tag}: one plain build, after the shared one was refused`);
    assert.deepEqual(f.quotes.map((q) => q.get("instructionVersion")), [null, null, "V2"], `${tag}: asked for on the quote of the plain form only`);
    // Everything else is the same question and the same request.
    const last = new URLSearchParams(f.quotes[2]);
    last.delete("instructionVersion");
    assert.equal(last.toString(), f.quotes[0].toString(), tag);
    const { quoteResponse: _a, useSharedAccounts: _b, ...first } = f.swaps[0];
    const { quoteResponse: _c, useSharedAccounts: _d, ...second } = f.swaps[1];
    assert.deepEqual(second, first, tag);
    assert.equal(second.feeAccount, S.SATO_FEE_ACCOUNTS[feeMint]);
    assert.equal(plan.fee.account, S.SATO_FEE_ACCOUNTS[feeMint]);
    assert.equal(plan.fee.bps, fx.request.satoFeeBps);
    assert.match(plan.disclosure.join("\n"), /Sato Hub fee: 0\.15% of the (SOL|USDC) you swap/);
    assert.deepEqual(said, ["Looking for another way to build this buy; this can take a few seconds."]);

    const c = compiledOf(plan.swap_transaction);
    assert.equal(formOf(jupiterIxs(c)[0]), S.JUPITER_ROUTE_V2_DISCRIMINATOR);
    const ok = await S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx));
    assert.equal(ok.ok, true, tag);
    assert.equal(ok.jupiter.instruction, "route_v2");
    assert.equal(plan.quote.route_hops, hops);
    assert.equal(ok.simulated.fee_observed_units, String((BigInt(plan.amount_in) * BigInt(plan.fee.bps)) / 10_000n), `${tag}: exactly the disclosed share reached the fee account`);
  }
});

test("plan: when the plain form of a buy fails too, the stop keeps its rule id and says both ways were tried; one plain build, never a second", async () => {
  const refused = sharedNeverBuilds(SOL_ONEPOOL, { plain: () => new Response(NOT_SUPPORTED, { status: 400 }) });
  const e = await caught(planFrom(SOL_ONEPOOL, { fetch: refused.fetch }));
  assert.equal(e.code, "solana_swap.no_buildable_route");
  assert.match(e.message, /nothing was signed\. Tell the owner; do not swap another way\. Repeating the same swap will not help\. Both ways of building the buy were tried: /);
  assert.deepEqual(refused.swaps.map((s) => s.useSharedAccounts), [true, false]);
  // Jupiter busy at that point is that error.
  const down = sharedNeverBuilds(SOL_ONEPOOL, { onFallbackQuote: () => new Response("busy", { status: 503 }) });
  assert.equal((await caught(planFrom(SOL_ONEPOOL, { fetch: down.fetch }))).code, "solana_swap.jupiter_unavailable");
});

test("plan: the plain form of a buy may pass through the coin, USDC and SOL only, and never leaves out the venue the coin itself is bought through", async () => {
  const third = await randomAddress();
  const coin = USDC_ONEPOOL.request.to;
  const ways = (f) => f.quotes.slice(2).map((q) => [q.get("excludeDexes"), q.get("maxAccounts"), q.get("instructionVersion")]);
  // The recorded first venue is on the hop into the third token: that one is left out, not the coin's own (Hop<n>).
  const outer = USDC_ONEPOOL.http.map((h) => JSON.parse(h.text)).find((q) => q.routePlan).routePlan[0].swapInfo.label;
  const f = sharedNeverBuilds(USDC_ONEPOOL, { mints: (_p, plainWay) => (plainWay ? [USDC_MINT, WSOL, coin] : [USDC_MINT, third, coin]) });
  const plan = await planFrom(USDC_ONEPOOL, { fetch: f.fetch });
  assert.deepEqual(ways(f), [[outer, null, "V2"]]);
  assert.equal(plan.build, "plain_v2");
  assert.match(plan.disclosure.at(-1), /^The best route for this buy could not be built, so this one is used instead\. It passes through /);
  // Always through a third token: the original stop, and no plain build is asked for.
  const never = sharedNeverBuilds(USDC_ONEPOOL, { mints: () => [USDC_MINT, third, coin] });
  assert.equal((await caught(planFrom(USDC_ONEPOOL, { fetch: never.fetch }))).code, "solana_swap.no_buildable_route");
  assert.ok(never.swaps.every((s) => s.useSharedAccounts === true));
});

test("decode: route_v2 is read to its end: the arguments, then the route plan, and nothing after it", () => {
  for (const [fx, steps] of [[SOL_ONEPOOL, 1], [USDC_ONEPOOL, 2]]) {
    const data = ixData(fx);
    const quote = fx.http.map((h) => JSON.parse(h.text)).find((q) => q.routePlan);
    const got = S.decodeJupiterRoute(data);
    assert.deepEqual([got.instruction, got.steps, got.inAmount, got.quotedOut, got.slippageBps, got.platformFeeBps, got.positiveSlippageBps], ["route_v2", steps, BigInt(quote.inAmount), BigInt(quote.outAmount), 200, 15, 0]);
    assert.throws(() => S.decodeJupiterRoute(Uint8Array.from([...data, 0])), /extra or missing bytes/);
    for (let n = 8; n < data.length; n++) assert.throws(() => S.decodeJupiterRoute(data.subarray(0, n)), /RouteLayout|extra or missing|runs past|claims more|malformed|too short/, `cut at ${n}`);
    // Read as one of the other forms it is refused, never misread.
    const as = (hex) => { const d = Uint8Array.from(data); d.set(Buffer.from(hex, "hex"), 0); return d; };
    for (const hex of [S.JUPITER_ROUTE_DISCRIMINATOR, S.JUPITER_SHARED_ROUTE_DISCRIMINATOR]) assert.throws(() => S.decodeJupiterRoute(as(hex)), /RouteLayout|extra or missing|runs past|claims more|newer|malformed|too short/);
  }
  // Every Swap variant and nested CandidateSwap, with a v2 step (bps u16, two indexes) after it, built from the IDL's own types.
  const { encode, byName } = idlWalker(JUP_IDL.types);
  const variants = byName.Swap.type.variants;
  const candN = byName.CandidateSwap.type.variants.length;
  const head = [...Buffer.from(S.JUPITER_ROUTE_V2_DISCRIMINATOR, "hex"), ...u64le(1_000_000), ...u64le(900_000), ...u16le(50), ...u16le(300), ...u16le(7)];
  const step = (swap) => [...swap, ...u16le(10_000), 0, 1];
  for (const optSome of [false, true]) {
    for (let v = 0; v < variants.length; v++) {
      for (let cand = 0; cand < (JSON.stringify(variants[v].fields ?? []).includes("CandidateSwap") ? candN : 1); cand++) {
        const swap = encode({ defined: { name: "Swap" } }, { optSome, variant: (name, n) => (name === "Swap" ? v : name === "CandidateSwap" ? cand % n : 0) });
        const d = Uint8Array.from([...head, ...u32le(2), ...step(swap), ...step([0])]);
        const got = S.decodeJupiterRoute(d);
        assert.deepEqual([got.steps, got.inAmount, got.quotedOut, got.slippageBps, got.platformFeeBps, got.positiveSlippageBps], [2, 1_000_000n, 900_000n, 50, 300, 7], variants[v].name);
        assert.throws(() => S.decodeJupiterRoute(Uint8Array.from([...d, 0])), /extra or missing bytes/);
      }
    }
  }
  assert.throws(() => S.decodeJupiterRoute(Uint8Array.from([...head, ...u32le(1), variants.length, 0, 0, 0, 1])), /a trading venue this version cannot check; nothing was signed\. Please update Sato Agent to the latest version/);
  assert.throws(() => S.decodeJupiterRoute(Uint8Array.from([...head, ...u32le(0xffffffff)])), /claims more|runs past|extra or missing|malformed/);
});

test("verify refuses (route_v2): every number in the instruction rewritten, and bytes added to it, cut from it or hidden in it", async () => {
  for (const fx of [SOL_ONEPOOL, USDC_ONEPOOL]) {
    const plan = await planOnePool(fx);
    const amount = BigInt(plan.amount_in);
    const only = async (a, rule) => assert.deepEqual([...new Set(await refusedBy(withV2Args(plan, a), fx))], [rule], Object.entries(a).join(" "));
    for (const inAmount of [1n, amount - 1n, amount + 1n, amount * 2n]) await only({ inAmount }, "solana_swap.jupiter_amount_mismatch");
    // Slippage beyond the limit, or none written; and a minimum below what the owner was shown, by one base unit or by all of it.
    const quoted = BigInt(plan.quote.out_amount);
    for (const a of [{ slippageBps: 201 }, { slippageBps: 10_000 }, { slippageBps: 65_535 }, { slippageBps: 0 }, { quotedOut: 1n }, { quotedOut: quoted - 100n }, { quotedOut: quoted * 2n, slippageBps: 10_000 }]) await only(a, "solana_swap.min_out_not_enforced");
    // The fee's rate, and the share of a better price that route_v2 can keep for someone else.
    for (const feeBps of [0, 14, 16, 255, 271, 10_000]) await only({ feeBps }, "solana_swap.fee_not_as_disclosed");
    for (const positiveSlippageBps of [1, 256, 10_000, 65_535]) await only({ positiveSlippageBps }, "solana_swap.fee_not_as_disclosed");
    // Extra bytes (even honest arguments), a missing one, and a step count that does not match.
    const layout = async (fn) => assert.deepEqual(await refusedBy(editV2(plan, fn), fx), ["solana_swap.jupiter_instruction_unrecognized"]);
    await layout((ix) => (ix.data = Uint8Array.from([...ix.data, 0])));
    await layout((ix) => { const honest = ix.data.slice(8); ix.data.set(new Uint8Array(8), 16); ix.data = Uint8Array.from([...ix.data, ...honest]); });
    await layout((ix) => (ix.data = ix.data.slice(0, -1)));
    for (const by of [-1, 1]) await layout((ix) => { const d = Uint8Array.from(ix.data); d[30] += by; ix.data = d; });
  }
});

test("verify refuses (route_v2): each account that is not the agent's, not the swap's, or not the pinned fee account", async () => {
  const stranger = await randomAddress();
  const L = S.ROUTE_ACCOUNTS.route_v2;
  for (const fx of [SOL_ONEPOOL, USDC_ONEPOOL]) {
    const plan = await planOnePool(fx);
    const swapped = async (slot, addr, rule) => assert.deepEqual([...new Set(await refusedBy(withAccount(plan, slot, addr), fx))], [rule], `slot ${slot} -> ${addr}`);
    const otherFee = Object.values(S.SATO_FEE_ACCOUNTS).find((a) => a !== plan.fee.account);
    await swapped(L.authority, stranger, "solana_swap.jupiter_authority_not_agent");
    await swapped(L.source, stranger, "solana_swap.jupiter_source_not_agent");
    await swapped(L.dest, stranger, "solana_swap.recipient_not_agent");
    await swapped(L.secondDest, stranger, "solana_swap.recipient_not_agent");
    await swapped(L.sourceMint, stranger, "solana_swap.jupiter_account_mismatch");
    await swapped(L.destMint, stranger, "solana_swap.jupiter_account_mismatch");
    // The token programs: a stranger's, and each other's. The coin is a Token-2022 mint, SOL and USDC are not.
    for (const other of [stranger, TOKEN_2022_PROGRAM]) await swapped(L.sourceProgram, other, "solana_swap.jupiter_account_mismatch");
    for (const other of [stranger, TOKEN_PROGRAM_ADDRESS]) await swapped(L.destProgram, other, "solana_swap.jupiter_account_mismatch");
    await swapped(L.program, stranger, "solana_swap.jupiter_account_mismatch");
    // The fee account: another one, Sato Hub's for the other mint, the program itself (none), left out, or no longer the first of the remaining accounts.
    for (const other of [stranger, otherFee, S.JUPITER_PROGRAM]) await swapped(L.fee, other, "solana_swap.fee_not_as_disclosed");
    const accounts = async (fn) => assert.ok((await refusedBy(editV2(plan, (ix) => (ix.accountIndices = fn([...ix.accountIndices]))), fx)).includes("solana_swap.fee_not_as_disclosed"));
    await accounts((a) => [...a.slice(0, L.fee), ...a.slice(L.fee + 1)]);
    await accounts((a) => [...a.slice(0, L.fee), a[L.fee + 1], a[L.fee], ...a.slice(L.fee + 2)]);
    // Only the named accounts: there is no fee account to read.
    assert.deepEqual(await refusedBy(editV2(plan, (ix) => (ix.accountIndices = ix.accountIndices.slice(0, L.fee))), fx), ["solana_swap.jupiter_instruction_unrecognized"]);
    // The agent's own account named a second time is still the agent's.
    const own = await findAssociatedTokenPda({ owner: address(fx.wallet), mint: address(fx.request.to), tokenProgram: address(TOKEN_2022_PROGRAM) });
    assert.equal((await S.verifySolanaSwapPlan(withAccount(plan, L.secondDest, own[0]), intentOf(fx), verifyDeps(fx))).ok, true);
  }
});

test("verify refuses: route_v2 anywhere this kit did not ask for it, and every other v2 form even where it did", async () => {
  const refusedAs = async (plan, fx, name, where) => {
    const got = await refusalsOf(plan, fx);
    assert.deepEqual(got.map((x) => x.rule), ["solana_swap.jupiter_instruction_unrecognized"], name);
    assert.match(got[0].message, new RegExp(`is Jupiter's ${name}, which this kit does not read or allow ${where}`));
  };
  const relabel = (plan, hex) => editV2(plan, (ix) => { const d = Uint8Array.from(ix.data); d.set(Buffer.from(hex, "hex"), 0); ix.data = d; });
  for (const fx of [SOL_ONEPOOL, USDC_ONEPOOL]) {
    const plan = await planOnePool(fx);
    // The same honest build, on a plan that asked for another form (or names none).
    for (const build of ["shared", "plain", undefined, true]) await refusedAs({ ...plan, build }, fx, "route_v2", "here \\(");
    // The other forms, on the plan that did ask for route_v2.
    let others = 0;
    for (const [hex, name] of Object.entries(S.JUPITER_INSTRUCTION_NAMES)) {
      if (["route", "shared_accounts_route", "route_v2"].includes(name)) continue;
      if (/v2/.test(name)) others++;
      await refusedAs(relabel(plan, hex), fx, name, "\\(");
    }
    assert.ok(others >= 3, "shared_accounts_route_v2 and the exact-out v2 forms are among them");
    const { rpc } = fakeRpc(fx);
    const c = compiledOf(plan.swap_transaction);
    const alts = await fetchAddressesForLookupTables(c.addressTableLookups.map((l) => l.lookupTableAddress), rpc);
    const opts = { agent: fx.wallet, mintIn: plan.mint_in, mintOut: plan.mint_out, amountIn: BigInt(plan.amount_in), feeAccount: plan.fee.account, feeBps: 15, slippageBps: 200, minOut: BigInt(plan.quote.min_out), tail: { mint: plan.token.mint, program: TOKEN_2022_PROGRAM }, routeV2: true };
    const seen = async (o) => (await S.inspectSolanaSwapTransaction(plan.swap_transaction, { ...opts, ...o }, alts)).refusals.map((x) => x.rule);
    assert.deepEqual(await seen({}), []);
    for (const o of [{ routeV2: false }, { routeV2: "yes" }, { tail: null }]) assert.ok((await seen(o)).includes("solana_swap.jupiter_instruction_unrecognized"), JSON.stringify(o));
    assert.ok((await seen({ feeAccount: null, feeBps: 0 })).includes("solana_swap.fee_not_as_disclosed"), "a fee in a transaction that should have none");
  }
  // A sale and a USDC <-> SOL swap never read it, whatever the plan says.
  for (const [fx, plan] of [[BONK_SELL, await planFrom(BONK_SELL)], [USDC_SOL, await planFrom(USDC_SOL)]]) {
    await refusedAs({ ...relabel(plan, S.JUPITER_ROUTE_V2_DISCRIMINATOR), build: "plain_v2" }, fx, "route_v2", "here \\(");
  }
});

test("verify (route_v2): what the simulation moves is held to the same limits as any other build", async () => {
  for (const fx of [SOL_ONEPOOL, USDC_ONEPOOL]) {
    const plan = await planOnePool(fx);
    const simulated = (editSim) => refusedBy(plan, fx, { editSim });
    assert.deepEqual(await simulated((v) => (v.err = { InstructionError: [2, { Custom: 6001 }] })), ["solana_swap.sim_failed"]);
    // The fee account ends with more than was disclosed.
    const fee = (delta) => (v) => {
      const mint = plan.fee.mint;
      const agentOwned = (t) => t.owner === fx.wallet;
      const at = v.postTokenBalances.find((t) => t.mint === mint && !agentOwned(t) && BigInt(t.uiTokenAmount.amount) - BigInt(v.preTokenBalances.find((p) => p.accountIndex === t.accountIndex)?.uiTokenAmount.amount ?? 0) === (BigInt(plan.amount_in) * 15n) / 10_000n);
      assert.ok(at, "the recording shows the fee arriving");
      at.uiTokenAmount.amount = (BigInt(at.uiTokenAmount.amount) + delta).toString();
    };
    for (const delta of [10n, 1_000_000n]) assert.ok((await simulated(fee(delta))).includes("solana_swap.fee_account"), String(delta));
    // Or with less: a fee that never arrives means this form was read wrongly. One base unit of rounding is let through.
    const whole = (BigInt(plan.amount_in) * 15n) / 10_000n;
    for (const missing of [2n, whole]) assert.deepEqual(await simulated(fee(-missing)), ["solana_swap.fee_account"], String(missing));
    assert.ok((await S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx, { editSim: fee(-1n) }))).ok);
    // The coin that arrives falls short of the minimum.
    assert.ok((await simulated((v) => {
      const mine = v.postTokenBalances.find((t) => t.mint === plan.mint_out && t.owner === fx.wallet);
      mine.uiTokenAmount.amount = v.preTokenBalances.find((t) => t.accountIndex === mine.accountIndex)?.uiTokenAmount.amount ?? "0";
    })).includes("solana_swap.sim_output_inflow"));
    // SOL beyond the amount, the fees and the token account's rent. A pool that opens an account of its own for a first-time buyer,
    // at the buyer's cost, is over that limit too (682,375 lamports in the one this coin trades in).
    for (const taken of [FIRST_SALE_RENT, 5_000_000n]) assert.ok((await simulated(shiftAgentLamports(-taken))).includes("solana_swap.sim_input_outflow"), String(taken));
  }
});

test("verify: a sale that takes more SOL than it returns is refused as before, and says so in plain words", async () => {
  const words = /In plain words: this sale takes more SOL/;
  // Sold for SOL: the wallet ends with less SOL than it began with.
  const forSol = await planFrom(BONK_SOL);
  const a = await refusalsOf(forSol, BONK_SOL, { editSim: shiftAgentLamports(-20_000_000n) });
  assert.match(a.find((r) => r.rule === "solana_swap.sim_output_inflow").message, words);
  // A little short of the minimum is not that.
  const b = await refusalsOf(forSol, BONK_SOL, { editSim: shiftAgentLamports(-1_000_000n) });
  assert.doesNotMatch(b.find((r) => r.rule === "solana_swap.sim_output_inflow").message, words);
  // Sold for USDC: SOL leaves beyond fees and rent.
  const c = await refusalsOf(await planFrom(BONK_SELL), BONK_SELL, { editSim: shiftAgentLamports(-5_000_000n) });
  assert.deepEqual(c.map((r) => r.rule), ["solana_swap.sim_input_outflow"]);
  assert.match(c[0].message, words);
  // Not said on a buy.
  const d = await refusalsOf(await planFrom(BONK_BUY), BONK_BUY, { editSim: shiftAgentLamports(-5_000_000n) });
  assert.deepEqual(d.map((r) => r.rule), ["solana_swap.sim_input_outflow"]);
  assert.doesNotMatch(d[0].message, words);
});

/**
 * The recorded sale for SOL, in a pool that also opens a new account (key 21, empty in the recording) with `rent` lamports: what
 * reached the wallet stays as recorded unless `taken` lamports of the rent came out of it, and the fee account got `fee`.
 */
const withNewAccount = ({ rent = 0n, fee = null, taken = 0n, at = 21, wrapped = null }) => (v) => {
  v.postBalances[at] = (BigInt(v.postBalances[at]) + rent).toString();
  if (wrapped !== null) v.postTokenBalances.push({ ...structuredClone(v.postTokenBalances.find((t) => t.mint === WSOL)), accountIndex: at, owner: BONK, uiTokenAmount: { amount: String(wrapped) } });
  shiftAgentLamports(-taken)(v);
  if (fee === null) return;
  const account = (list) => list.find((t) => t.accountIndex === 6);
  account(v.postTokenBalances).uiTokenAmount.amount = (BigInt(account(v.preTokenBalances).uiTokenAmount.amount) + fee).toString();
};
// The recording: 15,551,866 lamports reached the wallet before the network fee, at a fee of 15 bps (23,362 lamports).
const REACHED = 15_551_866n;
const FIRST_SALE_RENT = 682_375n; // what a wallet's first sale in a pump.fun pool paid for the venue's account (2026-12-27)
const RENT_COUNTED = 2_039_280n; // the most that counts: one token account's rent
/** The largest fee a payout of `reached` (before the fee) allows at 15 bps, rounding included. */
const mostFee = (reached) => { let f = 0n; while (f + 1n <= ((reached + f + 1n) * 15n + 9_999n) / 10_000n + 1n) f++; return f; };

test("verify: a sale for SOL whose pool opens a new account is held to the fee on what the pool paid out, that account's rent included", async () => {
  const plan = await planFrom(BONK_SOL);
  const verify = (o) => S.verifySolanaSwapPlan(plan, intentOf(BONK_SOL), verifyDeps(BONK_SOL, { editSim: withNewAccount(o) }));
  const refused = (o) => refusedBy(plan, BONK_SOL, { editSim: withNewAccount(o) });
  assert.equal((await verify({})).simulated.output_inflow, String(REACHED));
  // The honest fee: 15 bps of everything the pool paid out. It is above what the wallet's own share alone would allow.
  const honest = ((REACHED + FIRST_SALE_RENT) * 15n) / 9_985n;
  assert.ok(honest > mostFee(REACHED));
  const ok = await verify({ rent: FIRST_SALE_RENT, fee: honest });
  assert.equal(ok.simulated.fee_observed_units, String(honest));
  assert.equal(ok.simulated.output_inflow, String(REACHED), "what the wallet receives is still counted without the rent");
  // The cap is exact: the rounding is all that is above the honest fee.
  const most = mostFee(REACHED + FIRST_SALE_RENT);
  assert.ok(most - honest <= 2n);
  await verify({ rent: FIRST_SALE_RENT, fee: most });
  assert.deepEqual(await refused({ rent: FIRST_SALE_RENT, fee: most + 1n }), ["solana_swap.fee_account"]);
  // Only an account the transaction created counts, and not SOL wrapped in it for someone else.
  assert.deepEqual(await refused({ rent: FIRST_SALE_RENT, fee: honest, at: 19 }), ["solana_swap.fee_account"]);
  await verify({ rent: FIRST_SALE_RENT + 1_000_000n, wrapped: 1_000_000n, fee: honest });
  assert.deepEqual(await refused({ rent: FIRST_SALE_RENT + 1_000_000n, wrapped: 1_000_000n, fee: most + 1n }), ["solana_swap.fee_account"]);
});

test("verify: SOL put into a new account hides neither a larger fee nor an outflow", async () => {
  const plan = await planFrom(BONK_SOL);
  const refused = (o) => refusedBy(plan, BONK_SOL, { editSim: withNewAccount(o) });
  // However much a new account holds, one token account's rent counts and no more: the fee gains 15 bps of that at the very most.
  const most = mostFee(REACHED + RENT_COUNTED);
  assert.ok(most - mostFee(REACHED) <= (RENT_COUNTED * 15n) / 9_985n + 2n);
  for (const rent of [RENT_COUNTED, RENT_COUNTED + 1n, 10_000_000n, 1_000_000_000n]) {
    await S.verifySolanaSwapPlan(plan, intentOf(BONK_SOL), verifyDeps(BONK_SOL, { editSim: withNewAccount({ rent, fee: most }) }));
    assert.deepEqual(await refused({ rent, fee: most + 1n }), ["solana_swap.fee_account"], String(rent));
    // The pool's payout went into the new account, with the disclosed share of all of it as the fee: refused beyond that rent.
    if (rent > RENT_COUNTED + 10_000n) assert.deepEqual(await refused({ rent, fee: ((REACHED + rent) * 15n) / 9_985n }), ["solana_swap.fee_account"], String(rent));
  }
  // Taken out of what the wallet receives, it is missing there: the minimum is on what really arrives.
  assert.ok((await refused({ rent: RENT_COUNTED, taken: RENT_COUNTED })).includes("solana_swap.sim_output_inflow"));
  assert.ok((await refused({ rent: 10_000_000n, taken: 10_000_000n })).includes("solana_swap.sim_output_inflow"));
  // The agent's own SOL is counted once, as SOL: a wrapped-SOL account the transaction opened for it is no cost.
  const tok = (accountIndex, mint, amount) => ({ accountIndex, mint, owner: WALLET, uiTokenAmount: { amount: String(amount) } });
  const { new_accounts } = S.balanceDeltas({ keys: [WALLET, "wrapped", "usdc", "venue", "there"], preBalances: [0, 0, 0, 0, 7], postBalances: [90, 50, 3, 20, 9], preTokenBalances: [], postTokenBalances: [tok(1, WSOL, 40), tok(2, USDC_MINT, 5)] }, WALLET);
  assert.equal(new_accounts, 23n);
});

test("verify: a small sale that one new account's rent puts below its minimum still stops, and says so in plain words", async () => {
  const plan = await planFrom(BONK_SOL);
  const once = /below the minimum of 15466606\. In plain words: opening a new account for this trade costs 0\.000682375 SOL, and that one-time cost is what puts this sale below its minimum\. It weighs less on a larger sale\.$/;
  const refusals = (o) => refusalsOf(plan, BONK_SOL, { editSim: withNewAccount(o) });
  const small = await refusals({ rent: FIRST_SALE_RENT, taken: FIRST_SALE_RENT });
  assert.deepEqual(small.map((r) => r.rule), ["solana_swap.sim_output_inflow"]);
  assert.match(small[0].message, once);
  // Not said when the rent does not explain the shortfall, or when there was none.
  for (const o of [{ rent: FIRST_SALE_RENT, taken: 2_000_000n }, { taken: FIRST_SALE_RENT }]) {
    const other = (await refusals(o)).find((r) => r.rule === "solana_swap.sim_output_inflow");
    assert.doesNotMatch(other.message, /In plain words/);
  }
});

// ----------------------------------------------------------------- a sale for USDC that pays, once, for an account the venue opens

const OUTFLOW = "solana_swap.sim_input_outflow";
const WIF_PLAIN = fixture("wif-to-usdc-plain");
const wifPlan = () => planFrom(WIF_PLAIN, { routeMemory: { plain: { code: "solana_swap.no_buildable_route", what: "x" } } });
/**
 * The recorded sale, and beside it the venue opens a new account with `rent` lamports; `usdc` lamports go to a USDC account of the
 * wallet's own, which it did not have. The wallet pays for both, or `taken` when that differs. `wrapped`: SOL wrapped in the new account.
 */
const firstSale = ({ rent = 0n, usdc = 0n, taken = rent + usdc, wrapped = null, agent = WIF_PLAIN.wallet }) => (v) => {
  const tokens = new Set([0, ...v.preTokenBalances.map((t) => t.accountIndex)]);
  const at = v.preBalances.findLastIndex((n, i) => !tokens.has(i) && BigInt(n) > 0n);
  v.preBalances[at] = "0";
  v.postBalances[at] = String(rent);
  if (wrapped !== null) v.postTokenBalances.push({ ...structuredClone(v.postTokenBalances.find((t) => t.mint === WSOL)), accountIndex: at, owner: BONK, uiTokenAmount: { amount: String(wrapped) } });
  if (usdc > 0n) {
    const row = v.preTokenBalances.find((t) => t.mint === USDC_MINT && t.owner === agent);
    const after = v.postTokenBalances.find((t) => t.accountIndex === row.accountIndex);
    after.uiTokenAmount.amount = String(BigInt(after.uiTokenAmount.amount) - BigInt(row.uiTokenAmount.amount));
    v.preTokenBalances = v.preTokenBalances.filter((t) => t !== row);
    v.preBalances[row.accountIndex] = "0";
    v.postBalances[row.accountIndex] = String(usdc);
  }
  shiftAgentLamports(-taken)(v);
};
const WIF_FEE = 25_129n; // the network fee in the recording, all the SOL it takes
const USDC_RENT = 2_039_280n;
const onWif = (plan) => ({
  verify: (o) => S.verifySolanaSwapPlan(plan, intentOf(WIF_PLAIN), verifyDeps(WIF_PLAIN, { editSim: firstSale(o) })),
  refusals: (o) => refusalsOf(plan, WIF_PLAIN, { editSim: firstSale(o) }),
});

test("verify: a wallet's first sale of a token for USDC may pay for the venue's new account, to the lamport that landed there", async () => {
  const plan = await wifPlan();
  // The price it is weighed at is the quote's own step from SOL to USDC.
  assert.deepEqual(plan.quote.sol_for_usdc, { lamports: "18634062", usdc_units: "1137518" });
  const { verify, refusals } = onWif(plan);
  const none = await verify({});
  assert.ok(!("one_time_cost" in none) && !("venue_account_lamports" in none.simulated), "nothing is said when nothing is paid");
  const ok = await verify({ rent: FIRST_SALE_RENT });
  assert.equal(ok.simulated.venue_account_lamports, String(FIRST_SALE_RENT));
  assert.equal(ok.one_time_cost, "One-time cost: 0.000682375 SOL to open an account this trade needs. It leaves your wallet in SOL, on top of the network fee, and is worth about 0.041656 USDC at this quote's SOL price.");
  // The pool paid for it: no cost of the wallet's, nothing said.
  assert.ok(!("one_time_cost" in await verify({ rent: FIRST_SALE_RENT, taken: 0n })));
  const over = async (o, allowed) => {
    const r = await refusals(o);
    assert.deepEqual(r.map((x) => x.rule), [OUTFLOW]);
    assert.ok(r[0].message.startsWith(`the swap would take ${o.taken + WIF_FEE} lamports of SOL, more than the ${allowed + WIF_FEE} of fees and rent`), r[0].message);
  };
  await over({ rent: FIRST_SALE_RENT, taken: FIRST_SALE_RENT + 1n }, FIRST_SALE_RENT);
  // No new account, or one that holds wrapped SOL for someone else: a payment, refused from the first lamport.
  await over({ taken: 1n }, 0n);
  await over({ taken: FIRST_SALE_RENT }, 0n);
  await over({ rent: FIRST_SALE_RENT + 1_000_000n, wrapped: 1_000_000n, taken: FIRST_SALE_RENT + 1n }, FIRST_SALE_RENT);
  // One token account's rent at most, however much a new account holds.
  await verify({ rent: 1_000_000_000n, taken: RENT_COUNTED });
  await over({ rent: 1_000_000_000n, taken: RENT_COUNTED + 1n }, RENT_COUNTED);
  await over({ rent: RENT_COUNTED + 1n, taken: RENT_COUNTED + 1n }, RENT_COUNTED);
});

test("verify: a first sale for USDC that opens the wallet's USDC account as well pays for both, each counted once, under one cap", async () => {
  const { verify, refusals } = onWif(await wifPlan());
  const alone = await verify({ usdc: USDC_RENT });
  assert.ok(!("one_time_cost" in alone), "a USDC account alone: as before");
  const both = await verify({ rent: FIRST_SALE_RENT, usdc: USDC_RENT });
  assert.deepEqual([both.simulated.created_usdc_rent_lamports, both.simulated.venue_account_lamports], [String(USDC_RENT), String(FIRST_SALE_RENT)]);
  assert.match(both.one_time_cost, /^One-time cost: 0\.000682375 SOL to open an account this trade needs, and 0\.00203928 SOL to open your USDC account \(0\.002721655 SOL together\)\. .* worth about 0\.166144 USDC/);
  const only = async (o, allowed) => {
    const r = await refusals(o);
    assert.deepEqual(r.map((x) => x.rule), [OUTFLOW]);
    assert.ok(r[0].message.includes(`more than the ${allowed} of fees and rent`), r[0].message);
  };
  await only({ rent: FIRST_SALE_RENT, usdc: USDC_RENT, taken: FIRST_SALE_RENT + USDC_RENT + 1n }, WIF_FEE + USDC_RENT + FIRST_SALE_RENT);
  // The USDC account is a new account too, and does not pay for an outflow of its own size a second time.
  await only({ usdc: USDC_RENT, taken: USDC_RENT + 1n }, WIF_FEE + USDC_RENT);
  await only({ usdc: USDC_RENT, taken: 2n * USDC_RENT }, WIF_FEE + USDC_RENT);
  // Everything together stays under the cap there always was, to the lamport.
  const large = 2_500_000n; // more than a USDC account costs, so that the cap is what binds
  const left = S.SOL_OVERHEAD_CAP_LAMPORTS - WIF_FEE - large;
  assert.ok(left < RENT_COUNTED);
  await verify({ rent: left, usdc: large });
  await only({ rent: left + 1n, usdc: large }, S.SOL_OVERHEAD_CAP_LAMPORTS);
});

test("verify: a sale for USDC still may not open an account of the wallet's for another token, whoever's rent would cover it", async () => {
  const plan = await wifPlan();
  const lamports = 1_000_000n;
  const got = await refusalsOf(plan, WIF_PLAIN, { editSim: (v) => {
    tokenAccountInSim(v, { mint: BONK, post: { amount: 0n, owner: WIF_PLAIN.wallet, lamports: Number(lamports) } });
    shiftAgentLamports(-lamports)(v);
  } });
  assert.deepEqual(got.map((r) => r.rule), [OUTFLOW]);
  assert.match(got[0].message, new RegExp(`leave behind a new account for ${BONK}, which costs 1000000 lamports`));
});

test("verify: a sale for USDC whose one-time cost is worth more than it returns is flagged in plain words, and one the quote gives no SOL price for is not allowed the cost", async () => {
  const plan = await wifPlan();
  const priced = (sol_for_usdc) => onWif({ ...plan, quote: { ...plan.quote, sol_for_usdc } });
  const received = BigInt((await onWif(plan).verify({})).simulated.output_inflow);
  // Worth exactly what arrives: nothing to say. One unit more: the owner is told, and chooses.
  const at = (cost, usdc) => priced({ lamports: String(cost), usdc_units: String(usdc) });
  assert.ok(!("findings" in (await at(FIRST_SALE_RENT, received).verify({ rent: FIRST_SALE_RENT }))));
  const more = await at(FIRST_SALE_RENT, received + 1n).verify({ rent: FIRST_SALE_RENT });
  assert.deepEqual(more.findings.map((f) => [f.code, f.severity]), [["one_time_cost_above_trade", "high"]]);
  assert.equal(more.findings[0].message, "This sale costs more than it returns: it takes 0.000682375 SOL to open an account this trade needs, once, worth about 1.135907 USDC, and returns 1.135906 USDC.");
  // Both accounts count when both are paid for.
  const both = FIRST_SALE_RENT + USDC_RENT;
  assert.ok(!("findings" in (await at(both, received).verify({ rent: FIRST_SALE_RENT, usdc: USDC_RENT }))));
  assert.deepEqual((await at(both, received + 1n).verify({ rent: FIRST_SALE_RENT, usdc: USDC_RENT })).findings.map((f) => f.code), ["one_time_cost_above_trade"]);
  // A flagged cost is still a capped one: a lamport more than the account holds is refused.
  assert.deepEqual((await at(FIRST_SALE_RENT, received + 1n).refusals({ rent: FIRST_SALE_RENT, taken: FIRST_SALE_RENT + 1n })).map((r) => r.rule), [OUTFLOW]);
  // No price: refused as before, and the message says why.
  const none = await priced(undefined).refusals({ rent: FIRST_SALE_RENT });
  assert.deepEqual(none.map((r) => r.rule), [OUTFLOW]);
  assert.match(none[0].message, /^the swap would take 707504 lamports of SOL, more than the 25129 of fees and rent\. In plain words: opening a new account for this trade costs 0\.000682375 SOL, once, and this quote holds no SOL price/);
  assert.doesNotMatch((await priced(undefined).refusals({ taken: 1n }))[0].message, /holds no SOL price/);
  // A route with no step from SOL to USDC has none.
  assert.ok(!("sol_for_usdc" in (await planFrom(BONK_SELL)).quote));
});

test("verify: a sale for SOL and a swap between USDC and SOL may not pay for a venue's new account", async () => {
  const price = { lamports: "18634062", usdc_units: "1137518" }; // would be enough, if the direction were not the reason
  for (const [fx, expected] of [[SOL_USDC, [OUTFLOW]], [BONK_SOL, ["solana_swap.sim_output_inflow"]]]) {
    const plan = await planFrom(fx);
    assert.ok(!("sol_for_usdc" in plan.quote));
    const given = { ...plan, quote: { ...plan.quote, sol_for_usdc: price } };
    // SOL that leaves although a new account got it. (USDC for SOL has room above its minimum: below.)
    assert.deepEqual(await refusedBy(given, fx, { editSim: firstSale({ rent: FIRST_SALE_RENT, agent: WALLET }) }), expected, `${fx.request.from} -> ${fx.request.to}`);
  }
  const plan = await planFrom(USDC_SOL);
  const sim = async (o) => (await S.verifySolanaSwapPlan({ ...plan, quote: { ...plan.quote, sol_for_usdc: price } }, intentOf(USDC_SOL), verifyDeps(USDC_SOL, { editSim: firstSale({ ...o, agent: WALLET }) })));
  const [before, after] = [await sim({}), await sim({ rent: FIRST_SALE_RENT })];
  assert.equal(BigInt(before.simulated.output_inflow) - BigInt(after.simulated.output_inflow), FIRST_SALE_RENT, "missing from what arrives, which the minimum is held to");
  assert.ok(!("one_time_cost" in after));
});

test("verify: held to the one-time cost the owner was shown, to the lamport, for all the shown sentence named", async () => {
  const plan = await wifPlan();
  const SHOWN = "price_changed";
  const run = async (o, bound) => {
    const intent = { ...intentOf(WIF_PLAIN), max_one_time_cost_lamports: bound };
    return S.verifySolanaSwapPlan(plan, intent, verifyDeps(WIF_PLAIN, { editSim: firstSale(o) })).then((v) => v.simulated.one_time_cost_lamports ?? "0", (e) => {
      failOnHookThrow();
      return e.refusals ?? Promise.reject(e);
    });
  };
  const passes = async (o, bound, cost) => assert.equal(await run(o, bound), String(cost), `bound ${bound}`);
  const stops = async (o, bound, rule = SHOWN) => {
    const got = await run(o, bound);
    assert.ok(Array.isArray(got), `bound ${String(bound)} was let through`);
    assert.deepEqual(got.map((r) => r.rule), [rule]);
    return got[0].message;
  };
  const venue = { rent: FIRST_SALE_RENT };
  await passes(venue, undefined, FIRST_SALE_RENT); // the first check: nothing was shown yet
  await passes(venue, String(FIRST_SALE_RENT), FIRST_SALE_RENT);
  await passes(venue, String(FIRST_SALE_RENT + 1n), FIRST_SALE_RENT);
  await passes({}, String(FIRST_SALE_RENT), 0n);
  await passes({}, "0", 0n);
  assert.equal(await stops(venue, String(FIRST_SALE_RENT - 1n)), "opening an account for this trade now costs 0.000682375 SOL, once, more than the 0.000682374 SOL you were shown; nothing was signed. To see the new cost before anything is signed, use --dry-run or a new preview");
  assert.equal(await stops(venue, "0"), "opening an account for this trade now costs 0.000682375 SOL, once, and you were shown no such cost; nothing was signed. To see the new cost before anything is signed, use --dry-run or a new preview");
  await stops({ rent: 1n }, "0");
  // The wallet's own USDC account counts when it is part of what was said, and only then: alone it was never a stop.
  const both = { rent: FIRST_SALE_RENT, usdc: USDC_RENT };
  await passes(both, String(FIRST_SALE_RENT + USDC_RENT), FIRST_SALE_RENT + USDC_RENT);
  await stops(both, String(FIRST_SALE_RENT + USDC_RENT - 1n));
  await stops(both, String(FIRST_SALE_RENT));
  await passes({ usdc: USDC_RENT }, "0", 0n);
  // It never allows more: a bound far above the caps leaves them as they are.
  const huge = "1000000000000";
  await stops({ rent: RENT_COUNTED + 1n }, huge, OUTFLOW);
  await stops({ taken: 1n }, huge, OUTFLOW);
  await stops({ rent: FIRST_SALE_RENT, taken: FIRST_SALE_RENT + 1n }, huge, OUTFLOW);
  // One that is no whole number of lamports in a string is no bound: refused, whether there is a cost or not.
  for (const bad of [null, "", " ", "-1", "1.5", "0x10", "1e9", "682375 ", 682375, 682375n, NaN, true, {}, ["682375"]]) {
    for (const o of [venue, {}]) assert.match(await stops(o, bad, "solana_swap.intent"), /one-time cost the owner was shown is not a whole number of lamports/);
  }
});

test("dry run: carries the one-time cost of a sale for USDC", async () => {
  const { fetch } = fakeFetch(WIF_PLAIN);
  const res = await S.dryRunSolanaSwap(WIF_PLAIN.request, { agent: WIF_PLAIN.wallet, satoFeeBps: WIF_PLAIN.request.satoFeeBps, satoFeeTier: "major", fetch, now: () => WIF_PLAIN.built_at, routeMemory: { plain: { code: "solana_swap.no_buildable_route", what: "x" } }, ...verifyDeps(WIF_PLAIN, { editSim: firstSale({ rent: FIRST_SALE_RENT }) }) });
  assert.match(res.verification.one_time_cost, /^One-time cost: 0\.000682375 SOL/);
});

// ----------------------------------------------------------------- a buy that pays, once, for an account the venue opens

const BUY_TAIL = 767_350n; // the wallet's own account for the token, opened in every one of these recordings
const buyPlanOf = (fx) => planFrom(fx, { routeMemory: { plain: { code: "solana_swap.no_buildable_route", what: "x" } } });
/** A recorded buy, checked with a changed simulation: `o` as in `firstSale`, or an edit of its own. */
const onBuy = async (fx, quote = {}) => {
  const made = await buyPlanOf(fx);
  const plan = { ...made, quote: { ...made.quote, ...quote } };
  const editSim = (o) => (typeof o === "function" ? o : firstSale({ ...o, agent: fx.wallet }));
  return {
    plan,
    verify: (o = {}, bound) => S.verifySolanaSwapPlan(plan, { ...intentOf(fx), max_one_time_cost_lamports: bound }, verifyDeps(fx, { editSim: editSim(o) })),
    refusals: async (o = {}, bound) => {
      try {
        await S.verifySolanaSwapPlan(plan, { ...intentOf(fx), max_one_time_cost_lamports: bound }, verifyDeps(fx, { editSim: editSim(o) }));
      } catch (err) {
        failOnHookThrow();
        assert.ok(err instanceof Refused, `expected Refused, got ${err.stack}`);
        return err.refusals;
      }
      assert.fail("expected a refusal");
    },
  };
};
const onlyOutflow = (refusals) => {
  assert.deepEqual(refusals.map((r) => r.rule), [OUTFLOW]);
  return refusals[0].message;
};

test("verify: a wallet's first buy in a pump.fun pool, as recorded, passes and says what it costs once", async () => {
  const { verify } = await onBuy(FIRST_BUY);
  const { simulated: got, one_time_cost: said } = await verify();
  assert.deepEqual([got.venue_account_lamports, got.created_token_rent_lamports, got.one_time_cost_lamports], [String(FIRST_SALE_RENT), String(BUY_TAIL), String(FIRST_SALE_RENT + BUY_TAIL)]);
  assert.equal(BigInt(got.input_outflow), 1_500_000n + BigInt(got.network_fee_lamports) + BUY_TAIL + FIRST_SALE_RENT, "every lamport that leaves is one that is named");
  assert.equal(said, "One-time cost: 0.000682375 SOL to open an account this buy needs, and 0.00076735 SOL to open your account for the token (0.001449725 SOL together). It leaves your wallet in SOL, on top of the amount you swap and the network fee.");
});

test("verify: a buy with SOL or USDC may pay for the venue's new account, to the lamport that landed there and no further", async () => {
  for (const [fx, spent] of [[SOL_ONEPOOL, 40_000_000n], [USDC_ONEPOOL, 0n]]) {
    const { verify, refusals } = await onBuy(fx);
    const held = await verify();
    assert.ok(!("one_time_cost" in held) && !("venue_account_lamports" in held.simulated), "a wallet that has the venue's account: nothing said");
    assert.equal(held.simulated.created_token_rent_lamports, String(BUY_TAIL), "its own account for the token was always allowed");
    const base = BigInt(held.simulated.network_fee_lamports) + BUY_TAIL;

    const ok = await verify({ rent: FIRST_SALE_RENT });
    assert.equal(ok.simulated.venue_account_lamports, String(FIRST_SALE_RENT));
    assert.equal(ok.simulated.one_time_cost_lamports, String(FIRST_SALE_RENT + BUY_TAIL));
    assert.match(ok.one_time_cost, /^One-time cost: 0\.000682375 SOL to open an account this buy needs, and 0\.00076735 SOL to open your account for the token \(0\.001449725 SOL together\)\./);
    if (spent) assert.doesNotMatch(ok.one_time_cost, /USDC/);
    else assert.match(ok.one_time_cost, /on top of the amount you swap and the network fee, and is worth about 0\.087237 USDC at this quote's SOL price\.$/);
    // What arrives and the fee are what they were.
    for (const k of ["output_inflow", "min_out", "fee_observed_units", "fee_disclosed_max_units"]) assert.equal(ok.simulated[k], held.simulated[k], k);
    assert.ok(!("one_time_cost" in await verify({ rent: FIRST_SALE_RENT, taken: 0n })), "paid by someone else: no cost of the wallet's");

    const over = async (o, allowed) => {
      const message = onlyOutflow(await refusals(o));
      assert.ok(message.includes(`would take ${spent + base + o.taken} lamports`) && message.includes(`${base + allowed} of fees and rent.`), message);
      assert.match(message, /In plain words: this buy takes more SOL than the kit allows for/);
    };
    // SOL that leaves without landing in a new account, from the first lamport, alone or beside a real one.
    await over({ taken: 1n }, 0n);
    await over({ taken: FIRST_SALE_RENT }, 0n);
    await over({ rent: FIRST_SALE_RENT, taken: FIRST_SALE_RENT + 1n }, FIRST_SALE_RENT);
    // Wrapped SOL in someone else's new account is a payment, no rent.
    await over({ rent: FIRST_SALE_RENT + 1_000_000n, wrapped: 1_000_000n, taken: FIRST_SALE_RENT + 1n }, FIRST_SALE_RENT);
    // The wallet's own account for the token is a new account too, and does not pay for an outflow of its size a second time.
    await over({ taken: BUY_TAIL }, 0n);
    // One token account's rent at most, however much landed.
    await verify({ rent: RENT_COUNTED });
    await over({ rent: RENT_COUNTED + 1n, taken: RENT_COUNTED + 1n }, RENT_COUNTED);
    await verify({ rent: 1_000_000_000n, taken: RENT_COUNTED });
    await over({ rent: 1_000_000_000n, taken: RENT_COUNTED + 1n }, RENT_COUNTED);
  }
});

test("verify: everything a buy with a one-time cost takes on top of the swap stays under the one cap, to the lamport", async () => {
  const { verify, refusals } = await onBuy(SOL_ONEPOOL);
  const fee = BigInt((await verify()).simulated.network_fee_lamports);
  const usdc = 2_000_000n; // a USDC account of the wallet's own, opened in the same swap
  const both = (rent) => (v) => {
    tokenAccountInSim(v, { mint: USDC_MINT, post: { amount: 0n, owner: SOL_ONEPOOL.wallet, lamports: Number(usdc) } });
    shiftAgentLamports(-usdc)(v);
    firstSale({ rent, agent: SOL_ONEPOOL.wallet })(v);
  };
  const left = S.SOL_OVERHEAD_CAP_LAMPORTS - fee - BUY_TAIL - usdc;
  assert.ok(left < RENT_COUNTED, "so that the cap is what binds");
  const most = await verify(both(left));
  assert.equal(BigInt(most.simulated.input_outflow), 40_000_000n + S.SOL_OVERHEAD_CAP_LAMPORTS);
  assert.equal(most.simulated.one_time_cost_lamports, String(left + BUY_TAIL + usdc), "all three accounts are named");
  assert.match(most.one_time_cost, /to open your account for the token, and 0\.002 SOL to open your USDC account \(/);
  assert.match(onlyOutflow(await refusals(both(left + 1n))), new RegExp(`plus ${S.SOL_OVERHEAD_CAP_LAMPORTS} of fees and rent`));
});

test("verify: a buy may not leave behind a new account of the wallet's for another token, whoever pays for it", async () => {
  for (const fx of [SOL_ONEPOOL, USDC_ONEPOOL]) {
    const { refusals } = await onBuy(fx);
    for (const paid of [1_000_000n, 0n]) {
      const message = onlyOutflow(await refusals((v) => {
        tokenAccountInSim(v, { mint: BONK, post: { amount: 0n, owner: fx.wallet, lamports: 1_000_000 } });
        shiftAgentLamports(-paid)(v);
      }));
      assert.match(message, new RegExp(`leave behind a new account for ${BONK}, which costs 1000000 lamports`));
    }
  }
});

test("verify: a buy whose one-time cost is worth more than it spends is flagged in plain words", async () => {
  const only = (v) => {
    assert.deepEqual(v.findings.map((f) => [f.code, f.severity]), [["one_time_cost_above_trade", "high"]]);
    return v.findings[0].message;
  };
  // With SOL, lamports against lamports: the recorded buy spends 1,500,000 and costs 1,449,725. No price is used, even one that is there.
  const room = 1_500_000n - FIRST_SALE_RENT - BUY_TAIL;
  for (const quote of [{}, { sol_for_usdc: { lamports: "1", usdc_units: "1000000" } }]) {
    const sol = await onBuy(FIRST_BUY, quote);
    const even = await sol.verify({ rent: room });
    assert.equal(even.simulated.one_time_cost_lamports, "1500000", "exactly what it spends");
    assert.ok(!("findings" in even));
    assert.equal(only(await sol.verify({ rent: room + 1n })), "This buy costs more, once, than it spends on the token: it takes 0.000732651 SOL to open an account this buy needs, and 0.00076735 SOL to open your account for the token (0.001500001 SOL together), once, and spends 0.0015 SOL.");
  }
  // With USDC, at the quote's SOL price.
  const cost = FIRST_SALE_RENT + BUY_TAIL;
  const at = (usdc) => onBuy(USDC_ONEPOOL, { sol_for_usdc: { lamports: String(cost), usdc_units: String(usdc) } });
  await (await at(5_000_000n)).verify({ rent: FIRST_SALE_RENT });
  assert.match(only(await (await at(5_000_001n)).verify({ rent: FIRST_SALE_RENT })), /^This buy costs more, once, than it spends on the token: it takes .*, once, worth about 5\.000001 USDC, and spends 5 USDC\.$/);
});

test("verify: a buy with USDC is weighed at the quote's own USDC to SOL step, and without one the cost is not allowed", async () => {
  const { plan } = await onBuy(USDC_ONEPOOL);
  assert.deepEqual(plan.quote.sol_for_usdc, { lamports: "83091251", usdc_units: "5000000" });
  assert.ok(!("sol_for_usdc" in (await onBuy(SOL_ONEPOOL)).plan.quote), "a buy with SOL needs none");
  assert.ok(!("sol_for_usdc" in (await planFrom(SI_BUY)).quote), "a route with no step from USDC to SOL has none");
  assert.ok(!("sol_for_usdc" in (await planFrom(USDC_SOL)).quote), "nor does a swap that is no buy");
  const { refusals, verify } = await onBuy(USDC_ONEPOOL, { sol_for_usdc: undefined });
  assert.ok(!("one_time_cost" in await verify()), "without such a cost nothing changes");
  assert.match(onlyOutflow(await refusals({ rent: FIRST_SALE_RENT })), /In plain words: opening a new account for this trade costs 0\.000682375 SOL, once, and this quote holds no SOL price to weigh that against what the buy spends, so the kit stops\.$/);
  assert.doesNotMatch(onlyOutflow(await refusals({ taken: 1n })), /holds no SOL price/);
});

test("verify: a buy is held to the one-time cost the owner was shown, to the lamport", async () => {
  const cost = FIRST_SALE_RENT + BUY_TAIL;
  for (const [fx, o] of [[FIRST_BUY, {}], [SOL_ONEPOOL, { rent: FIRST_SALE_RENT }], [USDC_ONEPOOL, { rent: FIRST_SALE_RENT }]]) {
    const { verify, refusals } = await onBuy(fx);
    assert.equal((await verify(o, String(cost))).simulated.one_time_cost_lamports, String(cost));
    for (const bound of [String(cost - 1n), "0"]) {
      const got = await refusals(o, bound);
      assert.deepEqual(got.map((r) => r.rule), ["price_changed"]);
      assert.match(got[0].message, /^opening an account for this trade now costs 0\.001449725 SOL, once, /);
    }
    assert.deepEqual((await refusals({ taken: 1n }, "1000000000000")).map((r) => r.rule), [OUTFLOW], "a high bound allows nothing more");
  }
  // The wallet's own account for the token alone was never a stop.
  await (await onBuy(SOL_ONEPOOL)).verify({}, "0");
});

test("dry run: carries the one-time cost of a buy", async () => {
  const { fetch } = fakeFetch(FIRST_BUY);
  const res = await S.dryRunSolanaSwap(FIRST_BUY.request, { agent: FIRST_BUY.wallet, satoFeeBps: FIRST_BUY.request.satoFeeBps, satoFeeTier: "major", fetch, now: () => FIRST_BUY.built_at, routeMemory: { plain: { code: "solana_swap.no_buildable_route", what: "x" } }, ...verifyDeps(FIRST_BUY) });
  assert.match(res.verification.one_time_cost, /^One-time cost: 0\.000682375 SOL to open an account this buy needs/);
});

test("reasons: Jupiter's 6025 (0x1789) is a token account it does not use, never a price that moved", async () => {
  for (const e of [{ InstructionError: [3, { Custom: 6025 }] }, { InstructionError: ["3", { Custom: "6025" }] }, { error: "custom program error: 0x1789" }]) {
    const r = S.simFailureReason(e);
    assert.equal(r.kind, "token_account", JSON.stringify(e));
    assert.match(r.words, /^Most likely the token is held in an account Jupiter does not use for this wallet/);
  }
  assert.equal(S.simFailureReason({ InstructionError: [3, { Custom: 60250 }] }), null);
  assert.equal(S.simFailureReason({ InstructionError: [3, { Custom: 6014 }] }), null);
});

test("tokens: a mint read the Solana server rate-limits is asked again twice, then stops with a rule id and the way out", async () => {
  const mint = await randomAddress();
  const LIMITED = "HTTP error (429): Too Many Requests";
  const reader = (answers) => {
    let reads = 0;
    const waits = [];
    const rpc = { getAccountInfo: () => ({ send: async () => { const a = answers[Math.min(reads++, answers.length - 1)]; if (typeof a === "string") throw new Error(a); return { value: a }; } }) };
    return { deps: { rpc, sleep: async (ms) => void waits.push(ms) }, waits, reads: () => reads };
  };
  const recovers = reader([LIMITED, mintEntry()]);
  assert.equal((await S.resolveSolanaToken(mint, recovers.deps)).mint, mint);
  assert.deepEqual([recovers.reads(), recovers.waits], [2, [1000]]);
  const never = reader([LIMITED]);
  const e = await caught(S.resolveSolanaToken(mint, never.deps));
  assert.equal(e.code, "solana_swap.rpc_rate_limited");
  assert.deepEqual([never.reads(), never.waits], [3, [1000, 3000]], "a bounded number of short waits");
  assert.match(e.message, /could not be read from the chain \(HTTP error \(429\): Too Many Requests\); nothing was signed\..*SATO_AGENT_SOLANA_RPC/);
  // A server that cannot be reached, or that answers 5xx, is asked once more.
  for (const outage of ["fetch failed", "HTTP error (503): Service Unavailable"]) {
    const back = reader([outage, mintEntry()]);
    assert.equal((await S.resolveSolanaToken(mint, back.deps)).mint, mint);
    assert.deepEqual([back.reads(), back.waits], [2, [1000]]);
    const down = reader([outage]);
    const f = await caught(S.resolveSolanaToken(mint, down.deps));
    assert.deepEqual([f.code, down.reads(), down.waits], ["solana_swap.rpc_unavailable", 2, [1000]]);
    assert.ok(f.message.includes(`could not be read from the chain (${outage}); nothing was signed.`), f.message);
    assert.match(f.message, /SATO_AGENT_SOLANA_RPC/);
  }
  // Limits and an outage in one read: 5 s of waiting at most.
  const both = reader([LIMITED, "fetch failed", LIMITED, "fetch failed"]);
  await caught(S.resolveSolanaToken(mint, both.deps));
  assert.deepEqual([both.reads(), both.waits], [4, [1000, 1000, 3000]]);
  // Any other answer is not asked again, and neither is a read this kit gave up on after its own time limit.
  for (const other of ["Invalid param: could not find account", "Solana RPC timed out after 20000 ms"]) {
    const once = reader([other]);
    assert.equal((await caught(S.resolveSolanaToken(mint, once.deps))).code, "solana_swap.rpc_unavailable");
    assert.deepEqual([once.reads(), once.waits], [1, []], other);
  }
});

test("Solana reads: one swap waits at most 15 s for the Solana server, over all its reads together", async () => {
  assert.equal(S.RPC_WAIT_PER_SWAP_MS, 15_000);
  const rpcWait = { left: S.RPC_WAIT_PER_SWAP_MS };
  const waits = [];
  let reads = 0;
  const deps = { rpcWait, sleep: async (ms) => void waits.push(ms) };
  const read = async () => { reads++; throw new Error("HTTP error (429): Too Many Requests"); };
  for (let i = 0; i < 8; i++) assert.equal((await caught(S.readSolanaRpc(read, (why) => why, deps))).code, "solana_swap.rpc_rate_limited");
  assert.equal(waits.reduce((a, b) => a + b, 0), 15_000);
  assert.equal(rpcWait.left, 0);
  assert.equal(reads, 8 + waits.length, "once the allowance is used, each read is asked once and stops");
});

test("plan: an answer from Jupiter that breaks off half-way has a rule id", async () => {
  const fetch = async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => { throw new TypeError("terminated"); } });
  const e = await caught(planFrom(USDC_SOL, { fetch }));
  assert.equal(e.code, "solana_swap.jupiter_unavailable");
  assert.match(e.message, /broke off \(terminated\); nothing was signed/);
});

// ---------------------------------------------------------------- v0.6.3: Jupiter's new venues (2026-12-07)

// Real route instructions from api.jup.ag/swap/v1, built read-only on 2026-12-07 (nothing signed or sent), for routes through
// venues the 2026-10-09 copy of Jupiter's interface did not know (ScorchV2, GoonFiV4, BisonFiMarketBackedV3). v0.6.2 refused
// seven of these nine as jupiter_instruction_unrecognized.
const LIVE_ROUTES = fixture("jupiter-routes-2026-12-07");

test("v0.6.3: the route instructions Jupiter built on 2026-12-07 decode to the end, with the quote's own numbers", () => {
  assert.equal(LIVE_ROUTES.builds.length, 9);
  let newVenues = 0;
  for (const b of LIVE_ROUTES.builds) {
    const data = Buffer.from(b.data, "hex");
    const r = S.decodeJupiterRoute(data);
    // USDC <-> SOL is built as the plain route; a long-tail token with shared accounts (as the kit asks).
    assert.equal(r.instruction, /^(usdc-sol|sol-usdc|usdc-sol-big)$/.test(b.case) ? "route" : "shared_accounts_route", b.case);
    assert.equal(r.inAmount, BigInt(b.inAmount), b.case);
    assert.equal(r.slippageBps, b.slippageBps, b.case);
    assert.equal(r.platformFeeBps, b.platformFeeBps, b.case);
    assert.ok(r.quotedOut > 0n, b.case);
    assert.equal(r.steps, b.route.length, b.case);
    // The first step's venue number: 197 or more is a venue added after 2026-10-09.
    const tag = data[8 + (r.instruction === "shared_accounts_route" ? 1 : 0) + 4];
    if (tag >= 197) newVenues++;
  }
  assert.equal(newVenues, 7, "seven of the nine go through a venue the old copy did not know");
  // A tampered tail is still read where the route plan ends: one byte more is refused, and a changed fee is read as changed.
  const scorch = Buffer.from(LIVE_ROUTES.builds.find((b) => b.case === "usdc-sol").data, "hex");
  assert.throws(() => S.decodeJupiterRoute(Buffer.concat([scorch, Buffer.of(0)])), /extra or missing bytes/);
  const cheaper = Buffer.from(scorch); cheaper[cheaper.length - 1] = 0;
  assert.equal(S.decodeJupiterRoute(cheaper).platformFeeBps, 0);
  // A venue newer than this copy says which step it is in, so the planner can route around it.
  const unknown = Buffer.from(scorch); unknown[12] = S.ROUTE_LAYOUT.enums.Swap.variants;
  assert.throws(() => S.decodeJupiterRoute(unknown), (e) => e instanceof S.UnknownVenueError && e.step === 0 && e.tag === S.ROUTE_LAYOUT.enums.Swap.variants && /nothing was signed/.test(e.message));
});

test("v0.6.3: the embedded tables are the IDL copy's (230 Swap venues, 27 CandidateSwap) and the v2 / attestation forms are named, not read", () => {
  const { enums } = compile(JUP_IDL.types);
  assert.equal(enums.Swap.variants, 230);
  assert.equal(enums.CandidateSwap.variants, 27);
  assert.deepEqual(S.ROUTE_LAYOUT.enums, enums);
  for (const [name, hex] of Object.entries(JUP_IDL.instructions)) {
    if (/route/.test(name)) assert.equal(S.JUPITER_INSTRUCTION_NAMES[hex], name, name);
  }
});

/** A /swap reply whose route's first step is a venue this kit does not know, for the first `rounds` builds. */
function unknownVenueFirst(fx, { rounds = 1, labels = null } = {}) {
  let n = 0;
  const relabel = (path, text) => {
    if (!path.startsWith("/quote")) return text;
    const q = JSON.parse(text);
    n += 1;
    q.contextSlot = 2_000_000 + n;
    for (const r of q.routePlan ?? []) r.swapInfo.label = labels?.[n - 1] ?? `Venue${n}`; // each quote its own venue unless told
    return JSON.stringify(q);
  };
  const inner = fakeFetch(fx, { edit: relabel });
  const quotes = [];
  const swaps = [];
  let left = rounds;
  const fetch = async (url, init) => {
    const path = String(url).replace(S.JUPITER_API, "");
    if (path.startsWith("/quote")) quotes.push(new URL(String(url)).searchParams);
    const res = await inner.fetch(url, init);
    if (path !== "/swap") return res;
    swaps.push(JSON.parse(init.body));
    if (left-- <= 0) return res;
    const j = JSON.parse(await res.text());
    j.swapTransaction = mutate(j.swapTransaction, (c) => {
      for (const ix of c.instructions) {
        if (c.staticAccounts[ix.programAddressIndex] !== S.JUPITER_PROGRAM) continue;
        const d = Uint8Array.from(ix.data);
        const shared = Buffer.from(d.subarray(0, 8)).toString("hex") === S.JUPITER_SHARED_ROUTE_DISCRIMINATOR;
        d[8 + (shared ? 1 : 0) + 4] = S.ROUTE_LAYOUT.enums.Swap.variants; // the first step: one past the last venue this kit knows
        ix.data = d;
      }
    });
    return new Response(JSON.stringify(j), { status: 200 });
  };
  return { fetch, quotes, swaps };
}

test("v0.6.3 plan: a build through a venue the kit cannot read is re-quoted around that venue, with the same fee, and the new route is checked in full", async () => {
  for (const fx of [USDC_SOL, SOL_BONK]) {
    const f = unknownVenueFirst(fx, { labels: ["Scorch"] });
    const plan = await planFrom(fx, { fetch: f.fetch });
    assert.equal(f.quotes.length, 2, fx.request.to);
    assert.equal(f.quotes[0].has("excludeDexes"), false);
    assert.equal(f.quotes[1].get("excludeDexes"), "Scorch", "only the step's own venue is left out");
    assert.equal(f.quotes[1].get("platformFeeBps"), String(fx.request.satoFeeBps), "the re-quote carries the same fee");
    assert.equal(f.swaps.length, 2);
    for (const s of f.swaps) assert.equal(s.feeAccount, S.SATO_FEE_ACCOUNTS[fx.request.from === "USDC" ? USDC_MINT : WSOL], "never without the pinned fee account");
    assert.equal(plan.quote.context_slot, 2_000_002, "the NEW quote is what the plan shows");
    assert.deepEqual(plan.excluded_venues, ["Scorch"]);
    assert.deepEqual(plan.unreadable_venues, ["Scorch"]);
    assert.match(plan.disclosure.join("\n"), /The best route \(through Scorch\) goes through a trading venue this version cannot check, so this is the next best route/);
    assert.equal(S.unknownVenueStep(plan.swap_transaction), null);
    assert.equal((await S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx))).ok, true);
  }
});

test("v0.6.3 plan: when every route goes through venues the kit cannot read, it stops with a rule id and builds nothing it cannot check", async () => {
  // The same venue comes back each time: nothing left to exclude.
  const same = unknownVenueFirst(USDC_SOL, { rounds: 99, labels: ["Scorch", "Scorch", "Scorch"] });
  await assert.rejects(planFrom(USDC_SOL, { fetch: same.fetch }), (e) => e.code === "solana_swap.venue_unreadable" && /nothing was signed/.test(e.message) && /[Dd]o not swap another way/.test(e.message));
  // A new unreadable venue each time: three rounds, then it stops.
  const fresh = unknownVenueFirst(USDC_SOL, { rounds: 99 });
  await assert.rejects(planFrom(USDC_SOL, { fetch: fresh.fetch }), (e) => e.code === "solana_swap.venue_unreadable");
  assert.equal(fresh.swaps.length, 4);
  const none = unknownVenueFirst(USDC_SOL, { labels: ["Scorch"] });
  const fetchNone = async (url, init) => (String(url).includes("excludeDexes") ? new Response(JSON.stringify({ error: "Nothing routable", errorCode: "NO_ROUTES_FOUND" }), { status: 400 }) : none.fetch(url, init));
  // Jupiter has no other route: still venue_unreadable (told apart from the order-book case in the outcome notes).
  await assert.rejects(planFrom(USDC_SOL, { fetch: fetchNone }), (e) => e.code === "solana_swap.venue_unreadable" && /cannot check or build \(through Scorch\), and no other route was found; nothing was signed\. Please update/.test(e.message));
  // An unreadable venue first, then a token route Jupiter cannot build: the disclosure says the BEST route was the unreadable one.
  const mixed = unknownVenueFirst(SOL_BONK, { labels: ["Scorch", "Manifest", "Whirlpool"] });
  let builds = 0;
  const mixedFetch = async (url, init) => {
    if (String(url).endsWith("/swap") && ++builds === 2) return new Response(NOT_SUPPORTED, { status: 400 });
    return mixed.fetch(url, init);
  };
  const plan2 = await planFrom(SOL_BONK, { fetch: mixedFetch });
  assert.deepEqual(plan2.excluded_venues, ["Scorch", "Manifest"]);
  assert.match(plan2.disclosure.at(-1), /^The best route \(through Scorch\) goes through a trading venue this version cannot check, and a route \(through Manifest\) could not be built/);
  // And a build through such a venue that reached verification anyway is refused there, never signed.
  const once = unknownVenueFirst(USDC_SOL);
  const raw = await (await once.fetch(`${S.JUPITER_API}/swap`, { method: "POST", body: "{}" })).json();
  const plan = await planFrom(USDC_SOL);
  assert.ok(S.unknownVenueStep(raw.swapTransaction));
  assert.deepEqual(await refusedBy(withTx(plan, raw.swapTransaction), USDC_SOL), ["solana_swap.jupiter_instruction_unrecognized"]);
});

test("Jupiter's address gone (404 or 410): one stop that says to update, with no other quote, no other build and no wait; a known answer under a 404 keeps its own id", async () => {
  // `gone`: which request gets the answer. Everything before it is as recorded.
  const run = async (fx, status, body, gone, base = fakeFetch(fx).fetch) => {
    const seen = [];
    const waits = [];
    const fetch = async (u, init) => {
      const kind = String(u).includes("/quote") ? "quote" : JSON.parse(init.body).useSharedAccounts === false ? "plain build" : "build";
      seen.push(kind);
      return gone === kind ? new Response(body, { status, headers: { "retry-after": "5" } }) : base(u, init);
    };
    const err = await planFrom(fx, { fetch, sleep: async (ms) => { if (ms > 0) waits.push(ms); } }).then(() => assert.fail("expected an error"), (e) => e);
    return { err, seen, waits };
  };
  for (const status of [404, 410]) {
    for (const [fx, gone, asked] of [[USDC_SOL, "quote", ["quote"]], [BONK_BUY, "quote", ["quote"]], [BONK_BUY, "build", ["quote", "build"]], [USDC_SOL, "plain build", ["quote", "plain build"]]]) {
      const { err, seen, waits } = await run(fx, status, '{"message":"Not Found"}', gone);
      assert.deepEqual([err.code, seen, waits], ["solana_swap.jupiter_retired", asked, []], `${status} ${gone}`);
      assert.match(err.message, /^Please update Sato Agent to the latest version, then send this same swap again: `npm install [^`]+ sato-agent@latest`\. Nothing was signed\.$/);
      assert.equal(S.freshQuoteMayHelp(err), null, "a fresh quote is not tried");
    }
    // On the one other way to build a token's swap: still that id, not "cannot be built".
    const other = await run(BONK_BUY, status, "", "plain build", sharedNeverBuilds(BONK_BUY).fetch);
    assert.deepEqual([other.err.code, other.seen.at(-1), other.waits], ["solana_swap.jupiter_retired", "plain build", []]);
    const code = async (body, gone = "quote") => (await run(USDC_SOL, status, body, gone)).err.code;
    assert.equal(await code('{"error":"No routes found","errorCode":"NO_ROUTES_FOUND"}'), "solana_swap.no_route");
    assert.equal(await code('{"errorCode":"TOKEN_NOT_TRADABLE"}'), "solana_swap.token_not_tradable");
    assert.equal(await code(NOT_SUPPORTED, "plain build"), "solana_swap.route_unbuildable");
  }
});

test("v0.6.3: Jupiter's answers that stop a swap carry a rule id, and the likely reason for a failed simulation is said in words", async () => {
  const answer = (status, body) => async (url) => (String(url).includes("/quote") ? new Response(typeof body === "string" ? body : JSON.stringify(body), { status }) : new Response("{}", { status: 500 }));
  const code = async (fetch) => planFrom(USDC_SOL, { fetch, sleep: async () => {} }).then(() => assert.fail("expected an error"), (e) => e.code);
  assert.equal(await code(answer(400, { error: "The token X is not tradable", errorCode: "TOKEN_NOT_TRADABLE" })), "solana_swap.token_not_tradable");
  assert.equal(await code(answer(400, { error: "No routes found", errorCode: "NO_ROUTES_FOUND" })), "solana_swap.no_route");
  assert.equal(await code(answer(429, "slow down")), "solana_swap.jupiter_rate_limited");
  assert.equal(await code(answer(502, "bad gateway")), "solana_swap.jupiter_unavailable");
  assert.equal(await code(answer(400, { error: "something else" })), "solana_swap.jupiter_refused");
  assert.equal(await code(async () => { throw new TypeError("fetch failed"); }), "solana_swap.jupiter_unavailable");
  // A quote that does not match the request.
  assert.equal(await code(fakeFetch(USDC_SOL, { edit: (p, t) => (p.startsWith("/quote") ? JSON.stringify({ ...JSON.parse(t), inAmount: "1" }) : t) }).fetch), "solana_swap.quote_mismatch");
  // Jupiter's own simulation: the code names the likely reason.
  const jupSim = (simulationError) => fakeFetch(USDC_SOL, { edit: (p, t) => (p === "/swap" ? JSON.stringify({ ...JSON.parse(t), simulationError }) : t) }).fetch;
  await assert.rejects(planFrom(USDC_SOL, { fetch: jupSim({ errorCode: "TRANSACTION_ERROR", error: "Error processing Instruction 3: custom program error: 0x1788" }) }), (e) => e.code === "solana_swap.jupiter_sim_insufficient_funds" && /does not hold enough/.test(e.message) && /about 0\.00203928 SOL each/.test(e.message) && !/\$\{/.test(e.message));
  for (const k of [{ Custom: 6001 }, { Custom: 1 }, { Custom: 17 }]) assert.doesNotMatch(S.simFailureReason({ InstructionError: [0, k] }).words, /\$\{/);
  await assert.rejects(planFrom(USDC_SOL, { fetch: jupSim({ error: "custom program error: 0x1771" }) }), (e) => e.code === "solana_swap.jupiter_sim_slippage" && /--slippage-bps/.test(e.message));
  await assert.rejects(planFrom(USDC_SOL, { fetch: jupSim({ error: "custom program error: 0x11" }) }), (e) => e.code === "solana_swap.jupiter_sim_account_frozen" && /frozen/.test(e.message));
  await assert.rejects(planFrom(USDC_SOL, { fetch: jupSim({ error: "custom program error: 0x26" }) }), (e) => e.code === "solana_swap.jupiter_sim_failed" && /Jupiter's own simulation/.test(e.message));
  // The kit's own simulation: the rule stays sim_failed; the reason is a second id.
  const plan = await planFrom(USDC_SOL);
  for (const [err, kind] of [[{ InstructionError: [2, { Custom: 6001 }] }, "slippage"], [{ InstructionError: [2, { Custom: "6001" }] }, "slippage"], [{ InstructionError: [3, { Custom: 1 }] }, "insufficient_funds"], ["InsufficientFundsForRent", "insufficient_funds"], [{ InstructionError: [2, { Custom: 6010 }] }, null]]) {
    try {
      await S.verifySolanaSwapPlan(plan, intentOf(USDC_SOL), verifyDeps(USDC_SOL, { editSim: (v) => (v.err = err) }));
      assert.fail("expected a refusal");
    } catch (e) {
      assert.ok(e instanceof Refused, e.stack);
      assert.deepEqual(rules(e), ["solana_swap.sim_failed"]);
      assert.equal(e.code, kind ? `solana_swap.sim_${kind}` : undefined, JSON.stringify(err));
    }
  }
  assert.equal(S.simFailureReason({ InstructionError: ["2", { Custom: "17" }] }).kind, "account_frozen"); // the live answer for a frozen USDC account, 2026-12-07
  assert.equal(S.simFailureReason({ InstructionError: [0, { Custom: 170 }] }), null);
});

test("v0.6.3: an address that is not a mint is refused with what to pass instead", async () => {
  const mint = await randomAddress();
  const why = async (entry) => S.resolveSolanaToken(mint, { rpc: rpcFor(mint, entry) }).then(() => assert.fail("expected a refusal"), (e) => (assert.equal(rules(e)[0], "solana_swap.token_not_a_mint"), e.message));
  assert.match(await why({ ...mintEntry(), owner: "11111111111111111111111111111111" }), /a wallet, not a token.*Pass the token's mint address instead.*"CA" on DexScreener/);
  assert.match(await why({ ...mintEntry(), owner: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8" }), /a Raydium pool, not the token.*not the pair address/);
  assert.match(await why({ ...mintEntry(), owner: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P" }), /pump\.fun bonding curve/);
  assert.match(await why(tokenAccountEntry({ mint: USDC_MINT, owner: WALLET })), /a token account: one wallet's balance of a token, not the token itself.*Pass the token's mint/);
  assert.match(await why(null), /nothing exists at that address.*Pass the token's mint/);
});

test("verify: a transaction is held to the fee the plan says: none where none was asked, and never one the kit did not ask for", async () => {
  const base = await planFrom(USDC_SOL);
  const noFeeTx = JSON.parse(NOFEE.http.find((h) => h.url === "/swap").text).swapTransaction;
  const none = { ...base, fee: { bps: 0, account: null, text: "" }, swap_transaction: noFeeTx };
  assert.ok(!(await refusalsOf(none, USDC_SOL).then((got) => got.map((x) => x.rule), () => [])).includes("solana_swap.fee_missing"));
  // stated as 0, and the transaction takes 15 bps
  assert.ok((await refusedBy({ ...base, fee: none.fee }, USDC_SOL, undefined, { fee_bps: 0 })).includes("solana_swap.fee_not_as_disclosed"));
  // the plan's fee is not the one the swap was asked with
  assert.ok((await refusedBy(base, USDC_SOL, undefined, { fee_bps: 0 })).includes("solana_swap.fee_not_as_disclosed"));
  assert.ok((await refusedBy(none, USDC_SOL, undefined, { fee_bps: 15 })).includes("solana_swap.fee_not_as_disclosed"));
  // no rate stated: held to the published one
  assert.equal((await S.verifySolanaSwapPlan(base, { ...intentOf(USDC_SOL), fee_bps: null }, verifyDeps(USDC_SOL))).ok, true);
  assert.equal((await S.verifySolanaSwapPlan(base, intentOf(USDC_SOL), verifyDeps(USDC_SOL))).ok, true);
});

test("plan: a quote that does not match the request, or a failed build, is an error before anything is signed", async () => {
  const mutateQuote = (fn) => fakeFetch(USDC_SOL, { edit: (path, text) => (path.startsWith("/quote") ? JSON.stringify(fn(JSON.parse(text))) : text) });
  const run = (f) => S.planSolanaSwap(USDC_SOL.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch: f.fetch, minGapMs: 0 });
  await assert.rejects(run(mutateQuote((q) => ({ ...q, outputMint: USDC_MINT }))), /does not match the request/);
  await assert.rejects(run(mutateQuote((q) => ({ ...q, inAmount: "24999999" }))), /different input amount/);
  await assert.rejects(run(mutateQuote((q) => ({ ...q, otherAmountThreshold: "1" }))), /looser than the slippage/);
  await assert.rejects(run(mutateQuote((q) => ({ ...q, platformFee: null }))), /platform fee was not applied/);
  await assert.rejects(run(mutateQuote((q) => ({ ...q, slippageBps: 300 }))), /different slippage/);
  const badBuild = fakeFetch(USDC_SOL, { edit: (path, text) => (path === "/swap" ? JSON.stringify({ ...JSON.parse(text), simulationError: { error: "x" } }) : text) });
  await assert.rejects(run(badBuild), /Jupiter's own simulation/);
  const noTx = fakeFetch(USDC_SOL, { edit: (path, text) => (path === "/swap" ? "{}" : text) });
  await assert.rejects(run(noTx), /no transaction/);
});

test("plan: HTTP errors, a 429 (waited out), a timeout and non-JSON are handled", async () => {
  let n = 0;
  const sleeps = [];
  const flaky = async (url, init) => {
    n++;
    if (n === 1) return new Response("slow down", { status: 429 });
    return fakeFetch(USDC_SOL).fetch(url, init);
  };
  const plan = await S.planSolanaSwap(USDC_SOL.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch: flaky, minGapMs: 0, sleep: async (ms) => sleeps.push(ms) });
  assert.ok(plan.swap_transaction);
  assert.ok(sleeps.some((ms) => ms >= 3000), "paused before the retry");

  const always429 = async () => new Response("slow down", { status: 429 });
  await assert.rejects(S.planSolanaSwap(USDC_SOL.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch: always429, minGapMs: 0, sleep: async () => {} }), (e) => e.code === "solana_swap.jupiter_rate_limited" && /HTTP 429.*nothing was signed/.test(e.message));
  const timeout = async () => {
    throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
  };
  await assert.rejects(S.planSolanaSwap(USDC_SOL.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch: timeout, minGapMs: 0 }), /timed out after 20 s\); nothing was signed/);
  const html = async () => new Response("<html>", { status: 200 });
  await assert.rejects(S.planSolanaSwap(USDC_SOL.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch: html, minGapMs: 0 }), /not JSON/);
  const five = async () => new Response("bad gateway", { status: 502 });
  await assert.rejects(S.planSolanaSwap(USDC_SOL.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch: five, minGapMs: 0 }), /HTTP 502/);
});

test("plan: a Jupiter that is limiting is waited for: Retry-After when it says so, growing waits when not, about 30 s in all, and the owner is told", async () => {
  const run = async (answers, more = {}) => {
    let n = 0;
    const waits = [];
    const said = [];
    const fetch = async (u, init) => {
      const next = answers[Math.min(n++, answers.length - 1)];
      return next === "ok" ? fakeFetch(USDC_SOL).fetch(u, init) : new Response("slow down", { status: 429, headers: next ? { "retry-after": next } : {} });
    };
    const out = await S.planSolanaSwap(USDC_SOL.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch, minGapMs: 0, random: () => 0, sleep: async (ms) => { if (ms > 0) waits.push(ms); }, progress: (l) => said.push(l), ...more }).then(() => "built", (e) => e.code);
    return { out, waits, said };
  };
  const told = await run(["7", "ok"]);
  assert.deepEqual([told.out, told.waits[0] >= 7_000 && told.waits[0] < 9_000, told.said.length], ["built", true, 1], JSON.stringify(told));
  assert.match(told.said[0], /Jupiter is limiting how often it answers\. Waiting \d+ s/);
  const never = await run([null]);
  assert.equal(never.out, "solana_swap.jupiter_rate_limited");
  assert.ok(never.waits.length >= 3 && never.waits.every((w, i) => i === 0 || w >= never.waits[i - 1]), `growing: ${never.waits}`);
  assert.ok(never.waits.reduce((a, b) => a + b, 0) <= S.JUPITER_WAIT_PER_SWAP_MS, "bounded in total");
  assert.deepEqual([(await run(["600"])).waits, (await run(["600"])).out], [[], "solana_swap.jupiter_rate_limited"], "a wait that long is not started");
  // one allowance for the whole swap
  const jupiterWait = { left: 4_000 };
  assert.equal((await run([null], { jupiterWait })).out, "solana_swap.jupiter_rate_limited");
  assert.ok(jupiterWait.left >= 0 && jupiterWait.left < 4_000);
});

test("plan: the keyless rate limit is respected between the quote and the build", async () => {
  let t = 1_000_000;
  const waits = [];
  const f = fakeFetch(USDC_SOL);
  // Reset the module's clock by making the first call look old.
  await S.planSolanaSwap(USDC_SOL.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch: f.fetch, now: () => (t += 100), sleep: async (ms) => { waits.push(ms); t += ms; } });
  assert.ok(waits.length >= 1 && waits.every((ms) => ms <= 2100), `waited ${waits}`);
});

// ----------------------------------------------------------------- verify: passes

test("verify: the recorded USDC -> SOL transaction passes (lookup tables resolved from the chain), with the simulated numbers", async () => {
  const plan = await planFrom(USDC_SOL);
  const v = await S.verifySolanaSwapPlan(plan, intentOf(USDC_SOL), verifyDeps(USDC_SOL));
  assert.equal(v.ok, true);
  assert.ok(v.lookup_tables >= 1, "at least one address lookup table");
  assert.ok(v.programs.some((p) => p.name === "Jupiter v6"));
  assert.ok(v.programs.every((p) => S.SWAP_PROGRAM_ALLOWLIST[p.id]));
  assert.equal(v.simulated.input_outflow, "25000000");
  assert.ok(BigInt(v.simulated.output_inflow) >= BigInt(plan.quote.min_out));
  assert.equal(v.simulated.fee_observed_units, "37500", "15 bps of 25 USDC, observed in the fee account");
  assert.ok(v.priority_lamports <= S.PRIORITY_MAX_LAMPORTS);
});

test("verify: the recorded SOL -> USDC transaction passes, and the fee shows up in the wSOL fee account", async () => {
  const plan = await planFrom(SOL_USDC);
  const v = await S.verifySolanaSwapPlan(plan, intentOf(SOL_USDC), verifyDeps(SOL_USDC));
  assert.equal(v.ok, true);
  assert.equal(v.simulated.fee_observed_units, "750000", "15 bps of 0.5 SOL");
  assert.ok(BigInt(v.simulated.input_outflow) - 500_000_000n <= S.SOL_OVERHEAD_CAP_LAMPORTS);
  assert.ok(BigInt(v.simulated.output_inflow) >= BigInt(plan.quote.min_out));
});

test("verify: the simulation is asked for exactly what the contract says", async () => {
  const plan = await planFrom(USDC_SOL);
  let seen;
  await S.verifySolanaSwapPlan(plan, intentOf(USDC_SOL), verifyDeps(USDC_SOL, { onSimulate: (wire, opts) => (seen = { wire, opts }) }));
  assert.equal(seen.opts.sigVerify, false);
  assert.equal(seen.opts.replaceRecentBlockhash, true);
  assert.equal(seen.opts.encoding, "base64");
  assert.equal(seen.opts.accounts.encoding, "base64");
  const ata = (await findAssociatedTokenPda({ owner: address(WALLET), mint: address(USDC_MINT), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
  assert.ok(seen.opts.accounts.addresses.includes(WALLET) && seen.opts.accounts.addresses.includes(ata));
  assert.equal(seen.wire, plan.swap_transaction);
});

// ----------------------------------------------------------------- verify: mutated fixtures refuse

test("verify refuses: a foreign program injected", async () => {
  const plan = await planFrom(USDC_SOL);
  const tx = mutate(plan.swap_transaction, (c) => {
    c.staticAccounts[indexOf(c, "ComputeBudget111111111111111111111111111111")] = "Vote111111111111111111111111111111111111111";
  });
  assert.deepEqual([...new Set(await refusedBy(withTx(plan, tx), USDC_SOL))], ["solana_swap.program_allowlist"]);
});

test("verify refuses: the fee payer changed", async () => {
  const plan = await planFrom(USDC_SOL);
  const other = (await generateKeyPairSigner()).address;
  const tx = mutate(plan.swap_transaction, (c) => {
    c.staticAccounts[0] = other;
  });
  const got = await refusedBy(withTx(plan, tx), USDC_SOL);
  assert.ok(got.includes("solana_swap.fee_payer"), got.join());
});

test("verify refuses: an extra signer", async () => {
  const plan = await planFrom(USDC_SOL);
  const tx = mutate(plan.swap_transaction, (c) => {
    c.header.numSignerAccounts = 2;
  });
  const got = await refusedBy(withTx(plan, tx), USDC_SOL);
  assert.ok(got.includes("solana_swap.signers"), got.join());
});

test("verify refuses: a SetAuthority (and an Approve) added at the top level", async () => {
  const plan = await planFrom(USDC_SOL);
  const withToken = (data) =>
    mutate(plan.swap_transaction, (c) => {
      c.instructions.push({ programAddressIndex: indexOf(c, TOKEN_PROGRAM_ADDRESS), accountIndices: [1, 0], data: Uint8Array.from(data) });
    });
  const setAuthority = withToken([6, 2, 1, ...new Uint8Array(32).fill(7)]);
  assert.ok((await refusedBy(withTx(plan, setAuthority), USDC_SOL)).includes("solana_swap.token_authority"));
  const approve = withToken([4, 255, 255, 255, 255, 255, 255, 255, 255]);
  assert.ok((await refusedBy(withTx(plan, approve), USDC_SOL)).includes("solana_swap.token_authority"));
  const transfer = withToken([3, 1, 0, 0, 0, 0, 0, 0, 0]);
  assert.ok((await refusedBy(withTx(plan, transfer), USDC_SOL)).includes("solana_swap.token_instruction"));
});

test("verify refuses: a priority fee over the cap, a second price instruction, and a close into someone else", async () => {
  const plan = await planFrom(USDC_SOL);
  const price = (micro) => (c) => {
    const ix = c.instructions.find((i) => c.staticAccounts[i.programAddressIndex].startsWith("ComputeBudget") && i.data[0] === 3);
    const d = new Uint8Array(9);
    d[0] = 3;
    new DataView(d.buffer).setBigUint64(1, micro, true);
    ix.data = d;
  };
  assert.ok((await refusedBy(withTx(plan, mutate(plan.swap_transaction, price(10_000_000_000n))), USDC_SOL)).includes("solana_swap.priority_fee"));
  const twice = mutate(plan.swap_transaction, (c) => {
    c.instructions.push({ ...c.instructions.find((i) => c.staticAccounts[i.programAddressIndex].startsWith("ComputeBudget") && i.data[0] === 3) });
  });
  assert.ok((await refusedBy(withTx(plan, twice), USDC_SOL)).includes("solana_swap.priority_fee"));
  const closeElsewhere = mutate(plan.swap_transaction, (c) => {
    const close = c.instructions.find((i) => c.staticAccounts[i.programAddressIndex] === TOKEN_PROGRAM_ADDRESS && i.data[0] === 9);
    close.accountIndices = [close.accountIndices[0], 1, 0];
  });
  assert.ok((await refusedBy(withTx(plan, closeElsewhere), USDC_SOL)).includes("solana_swap.token_close_destination"));
  // The same close, left alone (to the agent), is what the real transaction does and passes.
  await S.verifySolanaSwapPlan(plan, intentOf(USDC_SOL), verifyDeps(USDC_SOL));
});

test("verify refuses: a plan for the wrong agent, assets, amount, fee account, or no minimum", async () => {
  const plan = await planFrom(USDC_SOL);
  const other = (await generateKeyPairSigner()).address;
  const run = (p, intent = intentOf(USDC_SOL)) => S.verifySolanaSwapPlan(p, intent, verifyDeps(USDC_SOL)).then(() => assert.fail("passed"), (e) => rules(e));
  assert.ok((await run({ ...plan, agent: other })).includes("solana_swap.intent"));
  assert.ok((await run(plan, { ...intentOf(USDC_SOL), amount: "24" })).includes("solana_swap.intent"));
  assert.ok((await run(plan, { ...intentOf(USDC_SOL), to: "USDC" })).includes("solana_swap.intent"));
  assert.ok((await run({ ...plan, quote: { ...plan.quote, min_out: "0" } })).includes("solana_swap.intent"));
  assert.ok((await run({ ...plan, fee: { ...plan.fee, account: other } })).includes("solana_swap.fee_account"));
  assert.ok((await run({ ...plan, fee: { ...plan.fee, bps: 5000 } })).includes("solana_swap.fee_account"));
  assert.ok((await run({ ...plan, swap_transaction: "not base64!" })).includes("solana_swap.decode"));
  // A lookup table that cannot be read leaves the transaction undecodable: refused, not guessed.
  const noTables = { rpc: { getMultipleAccounts: () => ({ send: async () => { throw new Error("rpc down"); } }) }, minGapMs: 0 };
  await assert.rejects(S.verifySolanaSwapPlan(plan, intentOf(USDC_SOL), noTables), (e) => e instanceof Refused && rules(e)[0] === "solana_swap.decode");
});

// ----------------------------------------------------------------- verify: Jupiter's own instruction is read, not trusted
//
// The reviewer's finding, proven against a mainnet simulation on 2026-10-09: a fresh build
// rewritten to quoted_out=1 and slippage_bps=10000 simulated fine and used to verify,
// leaving a transaction whose onchain floor is one lamport. Every case below starts from a
// recorded REAL Jupiter build and changes one thing in Jupiter's instruction.

test("verify reads Jupiter's route instruction out of the transaction, and an honest build agrees with everything the plan says", async () => {
  // (The recorded fee-free build, NOFEE, can no longer be planned: a plan with no fee is refused.)
  for (const [fx, fee] of [[USDC_SOL, 15], [SOL_USDC, 15]]) {
    const plan = await planFrom(fx);
    const route = S.decodeJupiterRoute(jupiterIxs(compiledOf(plan.swap_transaction))[0].data);
    assert.equal(route.inAmount.toString(), plan.amount_in);
    assert.equal(route.platformFeeBps, fee);
    assert.equal(route.slippageBps, 50);
    // The plan's minimum is the quote less slippage, rounded down: what the transaction enforces.
    assert.equal(S.minOutFor(route.quotedOut, route.slippageBps).toString(), plan.quote.min_out);
    assert.equal(route.quotedOut.toString(), plan.quote.out_amount, "Jupiter quoted the same output in the transaction");
    const v = await S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx));
    assert.deepEqual({ ...v.jupiter, route_steps: undefined }, {
      instruction: "route", route_steps: undefined, in_amount: plan.amount_in, quoted_out: plan.quote.out_amount, slippage_bps: 50, platform_fee_bps: fee, enforced_min_out: plan.quote.min_out,
    });
  }
});

test("verify refuses: quoted_out rewritten to 1 (the onchain floor would be 1 lamport)", async () => {
  const plan = await planFrom(USDC_SOL);
  const got = await refusalsOf(withArgs(plan, { quotedOut: 1n }), USDC_SOL);
  assert.deepEqual(got.map((r) => r.rule), ["solana_swap.min_out_not_enforced"]);
  assert.match(got[0].message, /only requires 0 base units.*below the \d+ shown to the owner/);
});

test("verify refuses: slippage_bps rewritten to 10000 (the floor is nothing at all)", async () => {
  const plan = await planFrom(USDC_SOL);
  const got = await refusalsOf(withArgs(plan, { slippageBps: 10_000 }), USDC_SOL);
  assert.ok(got.every((r) => r.rule === "solana_swap.min_out_not_enforced"), got.map((r) => r.rule).join());
  assert.ok(got.some((r) => /allows 10000 bps of slippage; the limit for this swap is 50 bps/.test(r.message)));
  assert.ok(got.some((r) => /only requires 0 base units/.test(r.message)));
});

test("verify refuses: the reviewer's tamper (quoted_out=1 AND slippage_bps=10000) on both directions", async () => {
  for (const fx of [USDC_SOL, SOL_USDC]) {
    const plan = await planFrom(fx);
    const rules_ = await refusedBy(withArgs(plan, { quotedOut: 1n, slippageBps: 10_000 }), fx);
    assert.ok(rules_.includes("solana_swap.min_out_not_enforced"), rules_.join());
  }
});

test("verify refuses: slippage_bps above the request, even when the quoted output is raised so the floor still looks right", async () => {
  const plan = await planFrom(USDC_SOL);
  const min = BigInt(plan.quote.min_out);
  // 60 bps allowed, quoted output scaled up so floor(quoted x 9940 / 10000) is still >= the minimum shown.
  const quotedOut = (min * 10_000n) / 9_940n + 2n;
  assert.ok(S.minOutFor(quotedOut, 60) >= min);
  const got = await refusalsOf(withArgs(plan, { slippageBps: 60, quotedOut }), USDC_SOL);
  assert.deepEqual(got.map((r) => r.rule), ["solana_swap.min_out_not_enforced"]);
  assert.match(got[0].message, /allows 60 bps of slippage; the limit for this swap is 50 bps/);
  // Less slippage than asked for is fine (as long as the floor holds): the same build at 20 bps passes.
  const tighter = withArgs(plan, { slippageBps: 20 });
  assert.equal((await S.verifySolanaSwapPlan(tighter, intentOf(USDC_SOL), verifyDeps(USDC_SOL))).ok, true);
});

test("verify refuses: the owner's own slippage limit (intent.slippage_bps) is held to, whatever the plan says", async () => {
  const plan = await planFrom(USDC_SOL);
  const run = (intent) => S.verifySolanaSwapPlan(plan, { ...intentOf(USDC_SOL), ...intent }, verifyDeps(USDC_SOL)).then(() => assert.fail("passed"), (e) => rules(e));
  assert.ok((await run({ slippage_bps: 20 })).includes("solana_swap.min_out_not_enforced"), "the plan and transaction allow 50, the owner asked for 20");
  assert.ok((await run({ slippage_bps: 10_000 })).includes("solana_swap.intent"));
  assert.equal((await S.verifySolanaSwapPlan(plan, { ...intentOf(USDC_SOL), slippage_bps: 50, fee_bps: 15 }, verifyDeps(USDC_SOL))).ok, true);
  assert.ok((await run({ fee_bps: 3 })).includes("solana_swap.fee_not_as_disclosed"), "Sato Hub disclosed 3 bps, the plan charges 15");
});

test("verify refuses: a plan whose shown minimum is looser than its own quote less slippage, or a slippage that leaves no minimum at all", async () => {
  const plan = await planFrom(USDC_SOL);
  const loose = { ...plan, quote: { ...plan.quote, min_out: "1" } };
  assert.ok((await refusedBy(withArgs(loose, { quotedOut: 1n }), USDC_SOL)).includes("solana_swap.min_out_not_enforced"), "quoted_out=1 is not 'enforced' just because the plan was edited to match");
  assert.ok((await refusedBy({ ...plan, quote: { ...plan.quote, slippage_bps: 10_000 } }, USDC_SOL)).includes("solana_swap.intent"));
});

test("verify refuses: platform_fee_bps changed in Jupiter's instruction", async () => {
  const plan = await planFrom(USDC_SOL);
  for (const feeBps of [0, 14, 16, 255]) {
    const got = await refusalsOf(withArgs(plan, { feeBps }), USDC_SOL);
    assert.deepEqual(got.map((r) => r.rule), ["solana_swap.fee_not_as_disclosed"], `fee ${feeBps}`);
    assert.match(got[0].message, new RegExp(`takes a platform fee of ${feeBps} bps; 15 bps was disclosed`));
  }
});

test("verify refuses: the fee paid to a stranger's account, with the pinned fee account still in the transaction", async () => {
  const stranger = await randomAddress();
  for (const [fx, pinned] of [[USDC_SOL, S.SATO_FEE_ACCOUNTS[USDC_MINT]], [SOL_USDC, S.SATO_FEE_ACCOUNTS[WSOL]]]) {
    const plan = await planFrom(fx);
    const got = await refusalsOf(withAccount(plan, 6, stranger), fx);
    assert.deepEqual(got.map((r) => r.rule), ["solana_swap.fee_not_as_disclosed"]);
    assert.match(got[0].message, new RegExp(`pays its platform fee to ${stranger}, not the disclosed account ${pinned}`));
  }
  // A fee-free plan on a transaction that does charge one (a fee-free plan is refused whatever its transaction).
  assert.ok((await refusedBy({ ...(await planFrom(USDC_SOL)), fee: { bps: 0, account: null, text: "" } }, USDC_SOL)).includes("solana_swap.fee_not_as_disclosed"));
});

test("verify refuses: the output paid to an account that is not the agent's own (either destination slot), or taken from someone else's", async () => {
  const stranger = await randomAddress();
  for (const fx of [USDC_SOL, SOL_USDC]) {
    const plan = await planFrom(fx);
    const dest = await refusalsOf(withAccount(plan, 3, stranger), fx);
    assert.deepEqual(dest.map((r) => r.rule), ["solana_swap.recipient_not_agent"]);
    assert.match(dest[0].message, new RegExp(`pays the output to ${stranger}, which is not the agent's own`));
    const second = await refusalsOf(withAccount(plan, 4, stranger), fx);
    assert.deepEqual(second.map((r) => r.rule), ["solana_swap.recipient_not_agent"]);
    assert.ok((await refusedBy(withAccount(plan, 2, stranger), fx)).includes("solana_swap.jupiter_source_not_agent"));
    assert.ok((await refusedBy(withAccount(plan, 1, stranger), fx)).includes("solana_swap.jupiter_authority_not_agent"));
    assert.ok((await refusedBy(withAccount(plan, 5, stranger), fx)).includes("solana_swap.jupiter_account_mismatch"));
  }
  // The agent's own account for the OTHER mint is not the destination either (output into the input account).
  const plan = await planFrom(USDC_SOL);
  const usdcAta = (await findAssociatedTokenPda({ owner: address(WALLET), mint: address(USDC_MINT), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
  assert.ok((await refusedBy(withAccount(plan, 3, usdcAta), USDC_SOL)).includes("solana_swap.recipient_not_agent"));
  // The second destination slot may hold the agent's own output account, never a stranger's.
  const wsolAta = (await findAssociatedTokenPda({ owner: address(WALLET), mint: address(WSOL), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
  assert.equal((await S.verifySolanaSwapPlan(withAccount(plan, 4, wsolAta), intentOf(USDC_SOL), verifyDeps(USDC_SOL))).ok, true);
});

test("verify refuses: in_amount changed in Jupiter's instruction", async () => {
  const plan = await planFrom(USDC_SOL);
  for (const inAmount of [1n, 24_999_999n, 25_000_001n, 2n ** 64n - 1n]) {
    const got = await refusalsOf(withArgs(plan, { inAmount }), USDC_SOL);
    assert.deepEqual(got.map((r) => r.rule), ["solana_swap.jupiter_amount_mismatch"], `in_amount ${inAmount}`);
    assert.match(got[0].message, new RegExp(`swaps ${inAmount} base units, not the 25000000 asked for`));
  }
});

test("verify refuses: a Jupiter instruction this kit does not read (unknown, and the known forms it does not allow)", async () => {
  const plan = await planFrom(USDC_SOL);
  const disc = (hex) => mutate(plan.swap_transaction, (c) => {
    const d = Buffer.from(jupiterIxs(c)[0].data);
    Buffer.from(hex, "hex").copy(d, 0);
    jupiterIxs(c)[0].data = new Uint8Array(d);
  });
  const unknown = await refusalsOf(withTx(plan, disc("0102030405060708")), USDC_SOL);
  assert.deepEqual(unknown.map((r) => r.rule), ["solana_swap.jupiter_instruction_unrecognized"]);
  assert.match(unknown[0].message, /does not recognise \(0102030405060708\)/);
  for (const [hex, name] of Object.entries(S.JUPITER_INSTRUCTION_NAMES)) {
    if (name === "route") continue;
    const got = await refusalsOf(withTx(plan, disc(hex)), USDC_SOL);
    assert.deepEqual(got.map((r) => r.rule), ["solana_swap.jupiter_instruction_unrecognized"], name);
    assert.match(got[0].message, new RegExp(`is Jupiter's ${name}, which this kit does not read or allow`));
  }
});

test("verify refuses: two route instructions (or none) in one transaction", async () => {
  const plan = await planFrom(USDC_SOL);
  const two = mutate(plan.swap_transaction, (c) => {
    const ix = jupiterIxs(c)[0];
    c.instructions.splice(c.instructions.indexOf(ix) + 1, 0, { ...ix, accountIndices: [...ix.accountIndices], data: new Uint8Array(ix.data) });
  });
  const got = await refusalsOf(withTx(plan, two), USDC_SOL);
  assert.deepEqual(got.map((r) => r.rule), ["solana_swap.jupiter_route_count"]);
  assert.match(got[0].message, /has 2 Jupiter instructions/);
  // A second one that is not a route is refused as that, and still counted.
  const mixed = mutate(plan.swap_transaction, (c) => {
    const ix = jupiterIxs(c)[0];
    const data = new Uint8Array(ix.data);
    data.set(Buffer.from("c1209b3341d69c81", "hex"), 0);
    c.instructions.push({ ...ix, accountIndices: [...ix.accountIndices], data });
  });
  assert.deepEqual([...new Set(await refusedBy(withTx(plan, mixed), USDC_SOL))].sort(), ["solana_swap.jupiter_instruction_unrecognized", "solana_swap.jupiter_route_count"]);
  const none = mutate(plan.swap_transaction, (c) => {
    c.instructions = c.instructions.filter((i) => c.staticAccounts[i.programAddressIndex] !== S.JUPITER_PROGRAM);
  });
  assert.deepEqual(await refusedBy(withTx(plan, none), USDC_SOL), ["solana_swap.jupiter_route_count"]);
});

test("every refusal message is plain words for the owner (no safe / secure / trusted / guaranteed)", async () => {
  const plan = await planFrom(USDC_SOL);
  const stranger = await randomAddress();
  const all = [];
  for (const bad of [withArgs(plan, { quotedOut: 1n, slippageBps: 10_000, inAmount: 1n, feeBps: 0 }), withAccount(plan, 6, stranger), withAccount(plan, 3, stranger), withAccount(plan, 2, stranger), withAccount(plan, 1, stranger)]) {
    all.push(...(await refusalsOf(bad, USDC_SOL)).map((r) => r.message));
  }
  all.push(...(await refusalsOf(plan, USDC_SOL, { editSim: (v) => (v.accounts[SIM_USDC] = tokenAccountEntry({ mint: USDC_MINT, owner: stranger, delegate: stranger, closeAuthority: stranger })) })).map((r) => r.message));
  assert.ok(all.length >= 8);
  for (const m of all) assert.doesNotMatch(m, /\b(safe|secure|trusted|guaranteed?|guarantees)\b/i, m);
});

test("verify refuses: a copy of the honest arguments placed AFTER tampered ones (Anchor ignores bytes left over, so the tail alone would lie)", async () => {
  // Simulated on mainnet 2026-10-09: this data runs, and Jupiter's program reads the FIRST
  // arguments (quoted_out=1, slippage 10000). Reading only the last 19 bytes would pass it.
  for (const fx of [USDC_SOL, SOL_USDC]) {
    const plan = await planFrom(fx);
    const tx = mutate(plan.swap_transaction, (c) => {
      const ix = jupiterIxs(c)[0];
      const honestTail = Buffer.from(ix.data).subarray(ix.data.length - ARGS);
      writeArgs(ix, { quotedOut: 1n, slippageBps: 10_000 });
      ix.data = new Uint8Array(Buffer.concat([Buffer.from(ix.data), honestTail]));
    });
    const got = await refusalsOf(withTx(plan, tx), fx);
    assert.deepEqual(got.map((r) => r.rule), ["solana_swap.jupiter_instruction_unrecognized"]);
    assert.match(got[0].message, /does not leave exactly the 19 bytes of arguments/);
  }
});

// ----------------------------------------------------------------- the route-plan walker (what makes "the end of the plan" reliable)

/** Independent of the kit's table: walk the IDL's own types to size or build a value. */
function idlWalker(types) {
  const byName = Object.fromEntries(types.map((t) => [t.name, t]));
  const PRIM = { bool: 1, u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, u64: 8, i64: 8, u128: 16, i128: 16, pubkey: 32 };
  const rnd = (n) => Uint8Array.from({ length: n }, (_x, i) => (i * 37 + n) & 255);
  const u32 = (n) => [n & 255, (n >> 8) & 255, 0, 0];
  /** Encode a value of an IDL type; `pick(enumName)` chooses variants; `n` is a counter for Vec lengths. */
  function encode(t, pick) {
    if (typeof t === "string") {
      if (t === "bytes" || t === "string") return [...u32(3), 9, 9, 9];
      return t === "bool" ? [1] : [...rnd(PRIM[t]).map((b) => b & 0x7f)];
    }
    if (t.option) return pick.optSome ? [1, ...encode(t.option, pick)] : [0];
    if (t.vec) return [...u32(2), ...encode(t.vec, pick), ...encode(t.vec, pick)];
    if (t.array) return Array.from({ length: t.array[1] }, () => encode(t.array[0], pick)).flat();
    const name = t.defined.name ?? t.defined;
    const d = byName[name];
    if (d.type.kind === "struct") return (d.type.fields ?? []).flatMap((f) => encode(f.type ?? f, pick));
    const idx = pick.variant(name, d.type.variants.length);
    const v = d.type.variants[idx];
    return [idx, ...(v.fields ?? []).flatMap((f) => encode(f.type ?? f, pick))];
  }
  return { encode, byName };
}

test("the embedded route-plan layout is exactly what the IDL's types compile to, and the stored IDL is the one the discriminators come from", () => {
  const { step, step_v2, enums } = compile(JUP_IDL.types);
  assert.deepEqual(JSON.parse(JSON.stringify(S.ROUTE_LAYOUT)), JSON.parse(JSON.stringify({ step, step_v2, enums })));
  assert.equal(enums.Swap.variants, JUP_IDL.types.find((t) => t.name === "Swap").type.variants.length);
  assert.equal(JUP_IDL.instructions.route, S.JUPITER_ROUTE_DISCRIMINATOR);
  assert.deepEqual(JUP_IDL.route.args.map((a) => a.name), ["route_plan", "in_amount", "quoted_out_amount", "slippage_bps", "platform_fee_bps"]);
  assert.deepEqual(JUP_IDL.route.args.slice(1).map((a) => a.type), ["u64", "u64", "u16", "u8"]);
  assert.deepEqual(JUP_IDL.route.accounts.slice(0, 9).map((a) => a.name), ["token_program", "user_transfer_authority", "user_source_token_account", "user_destination_token_account", "destination_token_account", "destination_mint", "platform_fee_account", "event_authority", "program"]);
  assert.deepEqual(JUP_IDL.route.accounts.filter((a) => a.optional).map((a) => a.name), ["destination_token_account", "platform_fee_account"]);
  for (const [hex, name] of Object.entries(S.JUPITER_INSTRUCTION_NAMES)) assert.equal(JUP_IDL.instructions[name], hex, name);
  // route_v2: the arguments come first and the plan last; slot by slot, and no slot named for the fee account.
  assert.equal(JUP_IDL.instructions.route_v2, S.JUPITER_ROUTE_V2_DISCRIMINATOR);
  assert.deepEqual(JUP_IDL.route_v2.args.map((a) => [a.name, a.type]), [["in_amount", "u64"], ["quoted_out_amount", "u64"], ["slippage_bps", "u16"], ["platform_fee_bps", "u16"], ["positive_slippage_bps", "u16"], ["route_plan", { vec: { defined: { name: "RoutePlanStepV2" } } }]]);
  assert.deepEqual(JUP_IDL.route_v2.accounts.map((a) => a.name), ["user_transfer_authority", "user_source_token_account", "user_destination_token_account", "source_mint", "destination_mint", "source_token_program", "destination_token_program", "destination_token_account", "event_authority", "program"]);
  assert.deepEqual(JUP_IDL.route_v2.accounts.filter((a) => a.optional).map((a) => a.name), ["destination_token_account"]);
  const V2 = S.ROUTE_ACCOUNTS.route_v2;
  assert.deepEqual([V2.authority, V2.source, V2.dest, V2.sourceMint, V2.destMint, V2.sourceProgram, V2.destProgram, V2.secondDest, V2.program].map((i) => JUP_IDL.route_v2.accounts[i].name), ["user_transfer_authority", "user_source_token_account", "user_destination_token_account", "source_mint", "destination_mint", "source_token_program", "destination_token_program", "destination_token_account", "program"]);
  assert.equal(V2.fee, JUP_IDL.route_v2.accounts.length, "the first account after the named ones");
  assert.equal(createHash("sha256").update("global:route_v2").digest().subarray(0, 8).toString("hex"), S.JUPITER_ROUTE_V2_DISCRIMINATOR);
  // sha256("global:route")[0..8]: Anchor's rule, so the table above is not just copied from a file.
  assert.equal(createHash("sha256").update("global:route").digest().subarray(0, 8).toString("hex"), S.JUPITER_ROUTE_DISCRIMINATOR);
});

test("the kit finds the end of a route plan for EVERY Swap variant (and every nested CandidateSwap), as built from the IDL's types", () => {
  const { encode, byName } = idlWalker(JUP_IDL.types);
  const swapN = byName.Swap.type.variants.length;
  const candN = byName.CandidateSwap.type.variants.length;
  const tail = [...u64le(1_000_000), ...u64le(900_000), ...u16le(50), 15];
  const step = (swapBytes) => [...swapBytes, 100, 0, 1];
  const data = (steps) => Uint8Array.from([...Buffer.from(S.JUPITER_ROUTE_DISCRIMINATOR, "hex"), ...u32le(steps.length), ...steps.flat(), ...tail]);
  let checked = 0;
  for (const optSome of [false, true]) {
    for (let v = 0; v < swapN; v++) {
      for (let cand = 0; cand < (byName.Swap.type.variants[v].fields?.some((f) => JSON.stringify(f.type).includes("CandidateSwap")) ? candN : 1); cand++) {
        const pick = { optSome, variant: (name, n) => (name === "Swap" ? v : name === "CandidateSwap" ? cand % n : 0) };
        const swapBytes = encode({ defined: { name: "Swap" } }, pick);
        const d = data([step(swapBytes), step([0])]);
        const r = S.decodeJupiterRoute(d);
        assert.equal(r.steps, 2);
        assert.deepEqual([r.inAmount, r.quotedOut, r.slippageBps, r.platformFeeBps], [1_000_000n, 900_000n, 50, 15], `Swap variant ${v} (${byName.Swap.type.variants[v].name}) cand ${cand} optSome ${optSome}`);
        checked++;
      }
    }
  }
  assert.ok(checked >= swapN * 2);
  // One more than the table knows is refused by name, not misread.
  const unknown = Uint8Array.from([...Buffer.from(S.JUPITER_ROUTE_DISCRIMINATOR, "hex"), ...u32le(1), swapN, 100, 0, 1, ...tail]);
  assert.throws(() => S.decodeJupiterRoute(unknown), /a trading venue this version cannot check; nothing was signed\. Please update Sato Agent to the latest version/);
});

test("the kit reads the recorded real builds to their end, and nothing is left over", () => {
  for (const fx of [USDC_SOL, SOL_USDC, NOFEE]) {
    const swap = JSON.parse(fx.http.find((h) => h.url === "/swap").text).swapTransaction;
    const ix = jupiterIxs(compiledOf(swap))[0];
    const r = S.decodeJupiterRoute(ix.data);
    assert.ok(r.steps >= 1);
    assert.equal(Buffer.from(ix.data).subarray(0, 8).toString("hex"), "e517cb977ae3ad2a");
  }
  const honest = jupiterIxs(compiledOf(JSON.parse(USDC_SOL.http.find((h) => h.url === "/swap").text).swapTransaction))[0].data;
  assert.throws(() => S.decodeJupiterRoute(Uint8Array.from([...honest, 0])), /extra or missing bytes/);
  assert.throws(() => S.decodeJupiterRoute(honest.subarray(0, honest.length - 1)), /extra or missing bytes|runs past/);
  assert.throws(() => S.decodeJupiterRoute(Uint8Array.from(honest.subarray(0, 12))), /too short/);
  const hugeVec = Uint8Array.from(honest);
  new DataView(hugeVec.buffer).setUint32(8, 0xffffffff, true);
  assert.throws(() => S.decodeJupiterRoute(hugeVec), /RouteLayout|claims more entries|runs past|extra or missing|malformed|newer/);
  assert.throws(() => S.decodeJupiterRoute(Uint8Array.from({ length: 40 }, () => 7)), /not a route instruction/);
});

test("minOutFor: rounds down, and slippage of 10000 bps or more leaves no floor", () => {
  assert.equal(S.minOutFor(226_419_270n, 50), 225_287_173n, "Jupiter's own threshold for this quote is 225,287,174 (rounded up); the kit promises the rounded-down one");
  assert.equal(S.minOutFor(55_043_427n, 50), 54_768_209n);
  assert.equal(S.minOutFor(1_000n, 10_000), 0n);
  assert.equal(S.minOutFor(1_000n, 65_535), 0n);
  assert.equal(S.minOutFor(1_000n, 0), 1_000n);
});

// ----------------------------------------------------------------- verify: the agent's accounts after the swap

/** An SPL Token account as the RPC returns it: base64 data of the 165-byte layout. */
function tokenAccountEntry({ mint, owner, amount = 0n, delegate = null, closeAuthority = null, lamports = 2_039_280, program = TOKEN_PROGRAM_ADDRESS }) {
  const enc = getAddressEncoder();
  const raw = Buffer.alloc(165);
  Buffer.from(enc.encode(address(mint))).copy(raw, 0);
  Buffer.from(enc.encode(address(owner))).copy(raw, 32);
  raw.writeBigUInt64LE(BigInt(amount), 64);
  if (delegate) {
    raw.writeUInt32LE(1, 72);
    Buffer.from(enc.encode(address(delegate))).copy(raw, 76);
  }
  raw[108] = 1;
  if (closeAuthority) {
    raw.writeUInt32LE(1, 129);
    Buffer.from(enc.encode(address(closeAuthority))).copy(raw, 133);
  }
  return { data: [raw.toString("base64"), "base64"], executable: false, lamports: String(lamports), owner: program, rentEpoch: "18446744073709551615", space: "165" };
}
const SIM_USDC = 1; // positions in the simulation's `accounts` read-back: agent, USDC account, wrapped-SOL account, fee account
const SIM_WSOL = 2;
const SIM_FEE = 3;

test("verify passes the recorded builds' post-state: the agent's accounts are its own, with no delegate and no close authority", async () => {
  for (const fx of [USDC_SOL, SOL_USDC]) {
    const plan = await planFrom(fx);
    const seen = [];
    await S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx, { editSim: (v) => seen.push(...v.accounts) }));
    assert.ok(seen.length >= 3);
  }
});

test("verify refuses: a delegate set on the agent's USDC account (no balance changes at all)", async () => {
  const plan = await planFrom(USDC_SOL);
  const stranger = await randomAddress();
  const got = await refusalsOf(plan, USDC_SOL, {
    editSim: (v) => {
      const raw = Buffer.from(v.accounts[SIM_USDC].data[0], "base64");
      raw.writeUInt32LE(1, 72);
      Buffer.from(getAddressEncoder().encode(address(stranger))).copy(raw, 76);
      v.accounts[SIM_USDC].data[0] = raw.toString("base64");
    },
  });
  assert.deepEqual(got.map((r) => r.rule), ["solana_swap.account_authority_changed"]);
  assert.match(got[0].message, new RegExp(`USDC account .* would have a delegate \\(${stranger}\\) that can spend from it`));
});

test("verify refuses: the owner of the agent's USDC account changed", async () => {
  const plan = await planFrom(USDC_SOL);
  const stranger = await randomAddress();
  const got = await refusalsOf(plan, USDC_SOL, {
    editSim: (v) => {
      const raw = Buffer.from(v.accounts[SIM_USDC].data[0], "base64");
      Buffer.from(getAddressEncoder().encode(address(stranger))).copy(raw, 32);
      v.accounts[SIM_USDC].data[0] = raw.toString("base64");
    },
  });
  assert.ok(got.every((r) => r.rule === "solana_swap.account_authority_changed"));
  assert.match(got[0].message, new RegExp(`would be owned by ${stranger}, not the agent`));
});

test("verify refuses: a close authority set on the agent's USDC account", async () => {
  const plan = await planFrom(USDC_SOL);
  const stranger = await randomAddress();
  const got = await refusalsOf(plan, USDC_SOL, {
    editSim: (v) => {
      const raw = Buffer.from(v.accounts[SIM_USDC].data[0], "base64");
      raw.writeUInt32LE(1, 129);
      Buffer.from(getAddressEncoder().encode(address(stranger))).copy(raw, 133);
      v.accounts[SIM_USDC].data[0] = raw.toString("base64");
    },
  });
  assert.deepEqual(got.map((r) => r.rule), ["solana_swap.account_authority_changed"]);
  assert.match(got[0].message, new RegExp(`would have a close authority \\(${stranger}\\)`));
});

test("verify refuses: the same three changes on the agent's wrapped-SOL account when it is left open, and a different kind of account in its place", async () => {
  const stranger = await randomAddress();
  const plan = await planFrom(USDC_SOL);
  const run = (entry) => refusalsOf(plan, USDC_SOL, { editSim: (v) => (v.accounts[SIM_WSOL] = entry) });
  const mk = (o) => tokenAccountEntry({ mint: WSOL, owner: WALLET, ...o });
  // An open wrapped-SOL account that is the agent's own, plain: nothing to refuse for it.
  const ok = await S.verifySolanaSwapPlan(plan, intentOf(USDC_SOL), verifyDeps(USDC_SOL, { editSim: (v) => (v.accounts[SIM_WSOL] = mk({})) }));
  assert.equal(ok.ok, true);
  const rulesOf = (r) => [...new Set(r.map((x) => x.rule))];
  assert.deepEqual(rulesOf(await run(mk({ delegate: stranger }))), ["solana_swap.account_authority_changed"]);
  assert.deepEqual(rulesOf(await run(mk({ owner: stranger }))), ["solana_swap.account_authority_changed"]);
  assert.deepEqual(rulesOf(await run(mk({ closeAuthority: stranger }))), ["solana_swap.account_authority_changed"]);
  assert.deepEqual(rulesOf(await run(mk({ mint: USDC_MINT }))), ["solana_swap.account_authority_changed"]);
  assert.deepEqual(rulesOf(await run(mk({ program: TOKEN_2022_PROGRAM }))), ["solana_swap.account_authority_changed"], "Token-2022 is not what a wrapped-SOL account is");
});

test("verify refuses: the agent's wallet account assigned to another program", async () => {
  const plan = await planFrom(USDC_SOL);
  const got = await refusalsOf(plan, USDC_SOL, { editSim: (v) => (v.accounts[0].owner = TOKEN_PROGRAM_ADDRESS) });
  assert.deepEqual(got.map((r) => r.rule), ["solana_swap.account_authority_changed"]);
  assert.match(got[0].message, /no longer be an ordinary wallet owned by the System program/);
});

test("verify refuses: a read-back that does not line up with the accounts that were asked for", async () => {
  const plan = await planFrom(USDC_SOL);
  assert.deepEqual(await refusedBy(plan, USDC_SOL, { editSim: (v) => v.accounts.pop() }), ["solana_swap.sim_inconsistent"]);
});

test("balanceDeltas: a wrapped-SOL account whose owner is no longer the agent after the transaction stops counting as the agent's SOL", () => {
  const agent = "Agent1111111111111111111111111111111111111";
  const tok = (accountIndex, mint, amount, owner = agent) => ({ accountIndex, mint, owner, uiTokenAmount: { amount: String(amount) } });
  // keys: 0 agent, 1 wrapped-SOL account holding 1 SOL (+ rent)
  const base = { keys: [agent, "w"], preBalances: [1_000_000, 1_000_000_000 + 2_039_280], preTokenBalances: [tok(1, WSOL, 1_000_000_000)] };
  // Honest: still the agent's after, nothing lost.
  const same = S.balanceDeltas({ ...base, postBalances: [1_000_000 - 5_000, 1_000_000_000 + 2_039_280], postTokenBalances: [tok(1, WSOL, 1_000_000_000)] }, agent);
  assert.equal(same.sol.delta, -5_000n);
  // SetAuthority by a CPI: the same lamports and tokens, a different owner. The old code still counted the lamports.
  const taken = S.balanceDeltas({ ...base, postBalances: [1_000_000 - 5_000, 1_000_000_000 + 2_039_280], postTokenBalances: [tok(1, WSOL, 1_000_000_000, "Stranger11111111111111111111111111111111111")] }, agent);
  assert.equal(taken.sol.delta, -5_000n - 1_000_000_000n - 2_039_280n, "the whole account leaves the agent's SOL");
});

test("verify refuses: a SetAuthority on the wrapped-SOL account moves its balance out of the agent's SOL (the output check sees it too)", async () => {
  const plan = await planFrom(USDC_SOL);
  const stranger = await randomAddress();
  // The recorded run closes the wrapped-SOL account. Leave it open instead, holding the proceeds but owned by a
  // stranger: the agent's SOL no longer includes it, so the proceeds do not reach the agent.
  const got = await refusedBy(plan, USDC_SOL, {
    editSim: (v) => {
      const keys = [...compiledOf(plan.swap_transaction).staticAccounts, ...v.loadedAddresses.writable, ...v.loadedAddresses.readonly];
      const wsol = keys.indexOf("umiAsegEDQeKMAfqPhqNxxYDsXo8fuhQy7HHE7viKud");
      assert.ok(wsol > 0);
      v.preTokenBalances.push({ accountIndex: wsol, mint: WSOL, owner: WALLET, uiTokenAmount: { amount: "0" } });
      v.postTokenBalances.push({ accountIndex: wsol, mint: WSOL, owner: stranger, uiTokenAmount: { amount: "226000000" } });
      v.postBalances[wsol] = String(226_000_000 + 2_039_280);
      v.postBalances[0] = (BigInt(v.postBalances[0]) - 226_000_000n - 2_039_280n).toString();
      v.accounts[0].lamports = v.postBalances[0];
    },
  });
  assert.ok(got.includes("solana_swap.sim_output_inflow") || got.includes("solana_swap.sim_input_outflow"), got.join());
});

// ----------------------------------------------------------------- verify: simulation refuses

test("verify refuses on the simulation: it failed, could not run, or returned no balances", async () => {
  const plan = await planFrom(USDC_SOL);
  assert.deepEqual(await refusedBy(plan, USDC_SOL, { editSim: (v) => (v.err = { InstructionError: [2, { Custom: 6001 }] }) }), ["solana_swap.sim_failed"]);
  assert.deepEqual(await refusedBy(plan, USDC_SOL, { simThrows: "JSON-RPC error: Invalid method parameter(s)" }), ["solana_swap.sim_unavailable"]);
  assert.deepEqual(await refusedBy(plan, USDC_SOL, { editSim: (v) => delete v.postTokenBalances }), ["solana_swap.sim_unavailable"]);
});

test("verify: the lookup tables and the simulation are asked for again when the Solana server limits or is down, then stop under that name; every other failure keeps its rule and is asked once", async () => {
  const LIMITED = "HTTP error (429): Too Many Requests";
  const DOWN = "HTTP error (502): Bad Gateway";
  const plan = await planFrom(BONK_SELL);
  const run = async (knobs) => {
    const waits = [];
    const deps = { ...verifyDeps(BONK_SELL, knobs), sleep: async (ms) => void waits.push(ms) };
    const end = await S.verifySolanaSwapPlan(plan, intentOf(BONK_SELL), deps).then(() => null, (e) => e);
    failOnHookThrow();
    if (end) assert.ok(end instanceof Refused, end.stack);
    return { rules: end ? rules(end) : [], message: end?.message ?? "", reads: deps.rpc.reads, waits };
  };
  for (const [knob, method, other] of [["tablesThrow", "getMultipleAccounts", "solana_swap.decode"], ["simThrows", "simulateTransaction", "solana_swap.sim_unavailable"]]) {
    for (const [answers, waits] of [[[LIMITED, null], [1000]], [[LIMITED, LIMITED, null], [1000, 3000]], [[DOWN, null], [1000]], [["fetch failed", null], [1000]]]) {
      const ok = await run({ [knob]: answers });
      assert.deepEqual([ok.rules, ok.reads[method], ok.waits], [[], answers.length, waits], `${knob}: ${answers}`);
    }
    const limited = await run({ [knob]: LIMITED });
    assert.deepEqual([limited.rules, limited.reads[method], limited.waits], [["solana_swap.rpc_rate_limited"], 3, [1000, 3000]]);
    assert.match(limited.message, /nothing was signed.*SATO_AGENT_SOLANA_RPC/);
    for (const down of [DOWN, "fetch failed"]) {
      const e = await run({ [knob]: down });
      assert.deepEqual([e.rules, e.reads[method], e.waits], [["solana_swap.rpc_unavailable"], 2, [1000]], down);
      assert.match(e.message, /nothing was signed/);
    }
    const slow = await run({ [knob]: "Solana RPC timed out after 20000 ms" });
    assert.deepEqual([slow.rules, slow.reads[method], slow.waits], [["solana_swap.rpc_unavailable"], 1, []]);
    const real = await run({ [knob]: "Expected the account at this address to be an address lookup table" });
    assert.deepEqual([real.rules, real.reads[method], real.waits], [[other], 1, []]);
  }
  // A simulation that ran and failed is an answer: asked once, and its rule is the old one.
  const failed = await run({ editSim: (v) => (v.err = { InstructionError: [2, { Custom: 6001 }] }) });
  assert.deepEqual([failed.rules, failed.reads.simulateTransaction, failed.waits], [["solana_swap.sim_failed"], 1, []]);
  await assert.rejects(planFrom(USDC_SOL).then((p) => S.verifySolanaSwapPlan(p, intentOf(USDC_SOL), verifyDeps(USDC_SOL, { editSim: (v) => (v.err = { InstructionError: [2, { Custom: 424242 }] }) }))), /A program on the route stopped the trade, for a reason this kit does not know; nothing was signed/);
});

test("verify refuses on the simulation: less than the minimum comes back", async () => {
  const plan = await planFrom(USDC_SOL);
  // Take 0.01 SOL out of what the swap delivers.
  assert.deepEqual(await refusedBy(plan, USDC_SOL, { editSim: shiftAgentLamports(-10_000_000_000n) }), ["solana_swap.sim_output_inflow"]);
  const sol = await planFrom(SOL_USDC);
  assert.deepEqual(
    await refusedBy(sol, SOL_USDC, {
      editSim: (v) => {
        for (const t of v.postTokenBalances) if (t.mint === USDC_MINT && t.owner === WALLET) t.uiTokenAmount.amount = (BigInt(t.uiTokenAmount.amount) - 1_000_000n).toString();
      },
    }),
    ["solana_swap.sim_output_inflow"],
  );
});

test("verify refuses on the simulation: more than the amount being swapped leaves", async () => {
  const usdc = await planFrom(USDC_SOL);
  const take = (extra) => (v) => {
    for (const t of v.postTokenBalances) if (t.mint === USDC_MINT && t.owner === WALLET) t.uiTokenAmount.amount = (BigInt(t.uiTokenAmount.amount) - extra).toString();
  };
  assert.deepEqual(await refusedBy(usdc, USDC_SOL, { editSim: take(1n) }), ["solana_swap.sim_input_outflow"]);
  const sol = await planFrom(SOL_USDC);
  // 0.01 SOL more than amount + fees: far over the overhead cap of ~0.0042 SOL.
  assert.deepEqual(await refusedBy(sol, SOL_USDC, { editSim: shiftAgentLamports(-10_000_000n) }), ["solana_swap.sim_input_outflow"]);
});

test("verify refuses on the simulation: another asset of the agent's is drained", async () => {
  const plan = await planFrom(USDC_SOL);
  const got = await refusedBy(plan, USDC_SOL, {
    editSim: (v) => {
      const mk = (amount) => ({ accountIndex: 5, mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", owner: WALLET, programId: TOKEN_PROGRAM_ADDRESS, uiTokenAmount: { amount, decimals: 5 } });
      v.preTokenBalances.push(mk("1000"));
      v.postTokenBalances.push(mk("999"));
    },
  });
  assert.deepEqual(got, ["solana_swap.sim_other_asset"]);
});

test("verify refuses on the simulation: the fee taken is above the disclosed one, or the fee account is not a token account of the input mint", async () => {
  const plan = await planFrom(USDC_SOL);
  // Where the fee account sits in the runtime's account order (static keys, then loaded ones).
  const feeIdx = (v) => [...compiledOf(plan.swap_transaction).staticAccounts, ...v.loadedAddresses.writable, ...v.loadedAddresses.readonly].indexOf(S.SATO_FEE_ACCOUNTS[USDC_MINT]);
  const over = await refusedBy(plan, USDC_SOL, {
    editSim: (v) => {
      const t = v.postTokenBalances.find((x) => x.accountIndex === feeIdx(v));
      t.uiTokenAmount.amount = (BigInt(t.uiTokenAmount.amount) + 100_000n).toString();
    },
  });
  assert.deepEqual(over, ["solana_swap.fee_account"]);
  const gone = await refusedBy(plan, USDC_SOL, { editSim: (v) => (v.preTokenBalances = v.preTokenBalances.filter((t) => t.accountIndex !== feeIdx(v))) });
  assert.deepEqual(gone, ["solana_swap.fee_account"]);
});

test("verify refuses on the simulation: the loaded accounts differ from the lookup tables this kit read, or the read-back disagrees", async () => {
  const plan = await planFrom(USDC_SOL);
  assert.deepEqual(await refusedBy(plan, USDC_SOL, { editSim: (v) => v.loadedAddresses.writable.reverse() }), ["solana_swap.sim_inconsistent"]);
  assert.deepEqual(await refusedBy(plan, USDC_SOL, { editSim: (v) => (v.accounts[0].lamports = "1") }), ["solana_swap.sim_inconsistent"]);
});

test("verify refuses: a network fee above the base plus the priority fee the instructions imply", async () => {
  const plan = await planFrom(USDC_SOL);
  assert.ok((await refusedBy(plan, USDC_SOL, { editSim: (v) => (v.fee = "90000") })).includes("solana_swap.priority_fee"));
});

// ----------------------------------------------------------------- synthetic transactions (no lookup tables)

async function synthetic(agent, instructions) {
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(agent), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "EdosfaBDx9kfcA8i6XDj29VWUvNXNRGnqHf4Q6LVojgy", lastValidBlockHeight: 1n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return b64d.decode(getTransactionEncoder().encode(compileTransaction(msg)));
}
const ix = (programAddress, accounts, data) => ({ programAddress: address(programAddress), accounts: accounts.map(([a, role]) => ({ address: address(a), role })), data: Uint8Array.from(data) });
const W = AccountRole.WRITABLE;
const R = AccountRole.READONLY;
const WS = AccountRole.WRITABLE_SIGNER;
const u64le = (n) => [...new Uint8Array(new BigUint64Array([BigInt(n)]).buffer)];
const u32le = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255];
const u16le = (n) => [n & 255, (n >> 8) & 255];

/** A `route` instruction's data: discriminator, a route plan of `swaps` (variant indexes, no payload), then the arguments. */
function routeData({ swaps = [0], inAmount = 100_000_000n, quotedOut = 15_000_000n, slippageBps = 50, feeBps = 0 } = {}) {
  const steps = swaps.flatMap((v) => [v, 100, 0, 1]);
  return [...Buffer.from(S.JUPITER_ROUTE_DISCRIMINATOR, "hex"), ...u32le(swaps.length), ...steps, ...u64le(inAmount), ...u64le(quotedOut), ...u16le(slippageBps), feeBps];
}
const EVENT_AUTHORITY = "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf";

test("inspect: a typical fresh-wallet SOL -> USDC build (create accounts, wrap, swap, unwrap) is accepted; the same with tampering is not", async () => {
  const agent = (await generateKeyPairSigner()).address;
  const usdcAta = (await findAssociatedTokenPda({ owner: address(agent), mint: address(USDC_MINT), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
  const wsolAta = (await findAssociatedTokenPda({ owner: address(agent), mint: address(WSOL), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
  const SYS = "11111111111111111111111111111111";
  const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
  const create = (ata, mint) => ix(ATA, [[agent, WS], [ata, W], [agent, R], [mint, R], [SYS, R], [TOKEN_PROGRAM_ADDRESS, R]], [1]);
  const good = [
    ix("ComputeBudget111111111111111111111111111111", [], [2, 160, 134, 1, 0]), // 100,000 units
    ix("ComputeBudget111111111111111111111111111111", [], [3, ...u64le(20_000)]),
    create(wsolAta, WSOL),
    create(usdcAta, USDC_MINT),
    ix(SYS, [[agent, WS], [wsolAta, W]], [2, 0, 0, 0, ...u64le(100_000_000)]),
    ix(TOKEN_PROGRAM_ADDRESS, [[wsolAta, W]], [17]),
    ix(S.JUPITER_PROGRAM, [[TOKEN_PROGRAM_ADDRESS, R], [agent, WS], [wsolAta, W], [usdcAta, W], [S.JUPITER_PROGRAM, R], [USDC_MINT, R], [S.JUPITER_PROGRAM, R], [EVENT_AUTHORITY, R], [S.JUPITER_PROGRAM, R]], routeData()),
    ix(TOKEN_PROGRAM_ADDRESS, [[wsolAta, W], [agent, W], [agent, WS]], [9]),
  ];
  // 15 USDC quoted for 0.1 SOL at 50 bps: the transaction requires floor(15,000,000 x 9950 / 10000).
  const opts = { agent, mintIn: WSOL, mintOut: USDC_MINT, amountIn: 100_000_000n, feeAccount: null, feeBps: 0, slippageBps: 50, minOut: 14_925_000n };
  const accepted = await S.inspectSolanaSwapTransaction(await synthetic(agent, good), opts, {});
  assert.deepEqual(accepted.refusals, []);
  assert.equal(accepted.facts.priority_lamports, 2000n, "20,000 micro-lamports x 100,000 units");
  assert.equal(accepted.facts.created_atas.length, 2);

  const other = (await generateKeyPairSigner()).address;
  const check = async (bad, rule, o = opts) => {
    const got = await S.inspectSolanaSwapTransaction(await synthetic(agent, bad), o, {});
    assert.ok(got.refusals.some((r) => r.rule === rule), `${rule} not raised: ${got.refusals.map((r) => r.rule)}`);
  };
  const swap = (i, replacement) => good.map((x, n) => (n === i ? replacement : x));
  await check(swap(4, ix(SYS, [[agent, WS], [other, W]], [2, 0, 0, 0, ...u64le(1000)])), "solana_swap.system_transfer"); // SOL to a stranger
  await check(swap(4, ix(SYS, [[agent, WS], [wsolAta, W]], [2, 0, 0, 0, ...u64le(100_000_001)])), "solana_swap.system_transfer"); // wraps more than it swaps
  await check(swap(4, ix(SYS, [[agent, WS], [other, W]], [4, 0, 0, 0, ...u64le(5)])), "solana_swap.system_instruction"); // anything else System
  await check(swap(3, ix(ATA, [[agent, WS], [usdcAta, W], [other, R], [USDC_MINT, R], [SYS, R], [TOKEN_PROGRAM_ADDRESS, R]], [1])), "solana_swap.ata_instruction"); // an account for someone else
  await check(swap(3, ix(ATA, [[agent, WS], [other, W], [agent, R], [USDC_MINT, R], [SYS, R], [TOKEN_PROGRAM_ADDRESS, R]], [1])), "solana_swap.ata_instruction"); // not the real ATA address
  await check(swap(3, ix(ATA, [[agent, WS], [usdcAta, W], [agent, R], [other, R], [SYS, R], [TOKEN_PROGRAM_ADDRESS, R]], [1])), "solana_swap.ata_instruction"); // some other mint
  await check(swap(7, ix(TOKEN_PROGRAM_ADDRESS, [[wsolAta, W], [other, W], [agent, WS]], [9])), "solana_swap.token_close_destination");
  await check(swap(5, ix(TOKEN_2022_PROGRAM, [[wsolAta, W], [other, R], [agent, WS]], [6, 2, 0])), "solana_swap.token_authority"); // Token-2022 is held to the same rules
  await check(swap(5, ix(TOKEN_PROGRAM_ADDRESS, [[wsolAta, W], [other, R], [agent, WS]], [13, 0, 0, 0, 0, 0, 0, 0, 0, 9])), "solana_swap.token_authority");
  await check(swap(0, ix("ComputeBudget111111111111111111111111111111", [], [5, 0, 0, 0, 0])), "solana_swap.compute_budget");
  await check([...good, ix(other, [[agent, WS]], [])], "solana_swap.program_allowlist");
  // The referral program is not allowed at the top level either.
  await check([...good, ix("REFER4ZgmyYx9c6He5XfaTMiGfdLwRnkV4RPp9t9iF3", [[agent, WS]], [])], "solana_swap.program_allowlist");
  // A USDC-input swap moves no SOL at all.
  await check(good, "solana_swap.system_transfer", { ...opts, mintIn: USDC_MINT });
  // The disclosed fee account must be in the transaction.
  await check(good, "solana_swap.fee_account_missing", { ...opts, feeAccount: S.SATO_FEE_ACCOUNTS[WSOL] });

  // Jupiter's instruction is read, not trusted: the numbers and accounts in it are held to what was asked and disclosed.
  const jup = (accounts, data) => ix(S.JUPITER_PROGRAM, accounts, data);
  const slots = (over = {}) => {
    const base = [[TOKEN_PROGRAM_ADDRESS, R], [agent, WS], [wsolAta, W], [usdcAta, W], [S.JUPITER_PROGRAM, R], [USDC_MINT, R], [S.JUPITER_PROGRAM, R], [EVENT_AUTHORITY, R], [S.JUPITER_PROGRAM, R]];
    for (const [i, v] of Object.entries(over)) base[i] = v;
    return base;
  };
  const withJup = (accounts, data) => swap(6, jup(accounts, data));
  await check(withJup(slots(), routeData({ quotedOut: 1n })), "solana_swap.min_out_not_enforced");
  await check(withJup(slots(), routeData({ slippageBps: 10_000 })), "solana_swap.min_out_not_enforced");
  await check(withJup(slots(), routeData({ slippageBps: 60, quotedOut: 15_100_000n })), "solana_swap.min_out_not_enforced"); // enough output, but more slippage than allowed
  await check(withJup(slots(), routeData({ inAmount: 99_999_999n })), "solana_swap.jupiter_amount_mismatch");
  await check(withJup(slots(), routeData({ feeBps: 15 })), "solana_swap.fee_not_as_disclosed");
  await check(withJup(slots({ 6: [other, W] }), routeData()), "solana_swap.fee_not_as_disclosed"); // a fee account when none was disclosed
  await check(withJup(slots({ 3: [other, W] }), routeData()), "solana_swap.recipient_not_agent");
  await check(withJup(slots({ 4: [other, W] }), routeData()), "solana_swap.recipient_not_agent"); // the optional second destination
  await check(withJup(slots({ 2: [other, W] }), routeData()), "solana_swap.jupiter_source_not_agent");
  await check(withJup(slots({ 5: [S.WSOL_MINT, R] }), routeData()), "solana_swap.jupiter_account_mismatch");
  await check(withJup(slots(), [...routeData(), 0]), "solana_swap.jupiter_instruction_unrecognized"); // a byte after the arguments
  await check(withJup(slots(), routeData().slice(0, -1)), "solana_swap.jupiter_instruction_unrecognized"); // a byte short
  await check(withJup(slots(), routeData({ swaps: [S.ROUTE_LAYOUT.enums.Swap.variants] })), "solana_swap.jupiter_instruction_unrecognized"); // a venue this kit's copy of the interface does not know
  // v0.6.3: a venue the 2026-10-09 copy did not know (it knew 197; 220 is LendReferralRedeemToFToken, no payload) is read,
  // and held to every check like any other.
  const newVenue = (o = {}) => routeData({ swaps: [220], ...o });
  assert.deepEqual((await S.inspectSolanaSwapTransaction(await synthetic(agent, withJup(slots(), newVenue())), opts, {})).refusals, []);
  await check(withJup(slots(), newVenue({ quotedOut: 1n })), "solana_swap.min_out_not_enforced");
  await check(withJup(slots(), newVenue({ slippageBps: 10_000 })), "solana_swap.min_out_not_enforced");
  await check(withJup(slots(), newVenue({ inAmount: 99_999_999n })), "solana_swap.jupiter_amount_mismatch");
  await check(withJup(slots(), newVenue({ feeBps: 15 })), "solana_swap.fee_not_as_disclosed");
  await check(withJup(slots({ 3: [other, W] }), newVenue()), "solana_swap.recipient_not_agent");
  await check([...good, good[6]], "solana_swap.jupiter_route_count");
  await check(good.filter((_x, n) => n !== 6), "solana_swap.jupiter_route_count"); // no route at all
  // With a disclosed fee: the pinned account, the disclosed rate.
  const fee = S.SATO_FEE_ACCOUNTS[WSOL];
  await check(withJup(slots({ 6: [fee, W] }), routeData({ feeBps: 15 })), "solana_swap.fee_not_as_disclosed", { ...opts, feeAccount: fee, feeBps: 14 });
  await check(withJup(slots({ 6: [other, W] }), routeData({ feeBps: 15 })), "solana_swap.fee_not_as_disclosed", { ...opts, feeAccount: fee, feeBps: 15 });
  await check(withJup(slots(), routeData({ feeBps: 15 })), "solana_swap.fee_not_as_disclosed", { ...opts, feeAccount: fee, feeBps: 15 }); // the fee account left out (None) while a fee is disclosed
  const withFee = await S.inspectSolanaSwapTransaction(await synthetic(agent, withJup(slots({ 6: [fee, W] }), routeData({ feeBps: 15 }))), { ...opts, feeAccount: fee, feeBps: 15 }, {});
  assert.deepEqual(withFee.refusals, []);
  // The same through a new venue: the pinned account and the disclosed rate, or refused.
  const feeOpts = { ...opts, feeAccount: fee, feeBps: 15 };
  assert.deepEqual((await S.inspectSolanaSwapTransaction(await synthetic(agent, withJup(slots({ 6: [fee, W] }), newVenue({ feeBps: 15 }))), feeOpts, {})).refusals, []);
  await check(withJup(slots({ 6: [other, W] }), newVenue({ feeBps: 15 })), "solana_swap.fee_not_as_disclosed", feeOpts);
  await check(withJup(slots({ 6: [fee, W] }), newVenue({ feeBps: 16 })), "solana_swap.fee_not_as_disclosed", feeOpts);
  await check(withJup(slots(), newVenue({ feeBps: 15 })), "solana_swap.fee_not_as_disclosed", feeOpts);
});

test("balanceDeltas: wrapping, unwrapping and closing net to zero; new USDC accounts' rent is counted; other tokens are watched", () => {
  const agent = "Agent1111111111111111111111111111111111111";
  const tok = (accountIndex, mint, amount, owner = agent) => ({ accountIndex, mint, owner, uiTokenAmount: { amount: String(amount) } });
  // keys: 0 agent, 1 wSOL account (created and closed), 2 USDC account (created in this tx), 3 stranger
  const out = S.balanceDeltas(
    {
      keys: [agent, "w", "u", "x"],
      preBalances: [10_000_000_000, 0, 0, 5],
      postBalances: [10_000_000_000 - 1_000_000_000 - 5_000 - 2_039_280, 0, 2_039_280, 5],
      preTokenBalances: [],
      postTokenBalances: [tok(2, USDC_MINT, 100_000_000)],
    },
    agent,
  );
  assert.equal(out.usdc.delta, 100_000_000n);
  assert.equal(out.sol.delta, -1_000_005_000n - 2_039_280n, "the SOL the agent gave up, with fee and rent");
  assert.equal(out.created_usdc_rent, 2_039_280n);
  // Pre-existing wSOL account closed into the agent: neutral.
  const closed = S.balanceDeltas(
    {
      keys: [agent, "w"],
      preBalances: [1_000, 2_039_280 + 500],
      postBalances: [1_000 + 2_039_280 + 500 - 5_000, 0],
      preTokenBalances: [tok(1, WSOL, 500)],
      postTokenBalances: [],
    },
    agent,
  );
  assert.equal(closed.sol.delta, -5_000n, "only the network fee");
  // Tokens of other mints are reported when they move.
  const other = S.balanceDeltas({ keys: [agent, "o"], preBalances: [1, 1], postBalances: [1, 1], preTokenBalances: [tok(1, "OtherMint", 10)], postTokenBalances: [tok(1, "OtherMint", 4)] }, agent);
  assert.deepEqual(other.others, [{ mint: "OtherMint", delta: -6n }]);
  // Someone else's token accounts are not the agent's.
  const theirs = S.balanceDeltas({ keys: [agent, "o"], preBalances: [1, 1], postBalances: [1, 1], preTokenBalances: [tok(1, USDC_MINT, 10, "Stranger")], postTokenBalances: [tok(1, USDC_MINT, 0, "Stranger")] }, agent);
  assert.equal(theirs.usdc.delta, 0n);
});

// ----------------------------------------------------------------- execute

async function readdressed(fx, to, extraMints = [], planOpts = {}) {
  // Same recorded swap, but for a throwaway key, so it can really be signed in the test.
  const T = to.address;
  const ata = async (mint, program = TOKEN_PROGRAM_ADDRESS) => (await findAssociatedTokenPda({ owner: address(T), mint: address(mint), tokenProgram: program }))[0];
  const oldAta = async (mint, program = TOKEN_PROGRAM_ADDRESS) => (await findAssociatedTokenPda({ owner: address(fx.wallet), mint: address(mint), tokenProgram: program }))[0];
  const map = new Map([[fx.wallet, T], [await oldAta(USDC_MINT), await ata(USDC_MINT)], [await oldAta(WSOL), await ata(WSOL)]]);
  // A long-tail mint's account, under either token program.
  for (const m of extraMints) for (const program of [TOKEN_PROGRAM_ADDRESS, TOKEN_2022_PROGRAM]) map.set(await oldAta(m, program), await ata(m, program));
  const swapAll = (text) => [...map].reduce((t, [a, b]) => t.split(a).join(b), text);
  const next = JSON.parse(swapAll(JSON.stringify(fx)));
  next.wallet = T;
  // The simulated token accounts carry their owner as raw bytes (inside base64), which a text swap cannot reach.
  const enc = getAddressEncoder();
  for (const entry of next.rpc.find((c) => c.method === "simulateTransaction").result.value.accounts) {
    const raw = Buffer.from(entry.data[0], "base64");
    if (![TOKEN_PROGRAM_ADDRESS, TOKEN_2022_PROGRAM].includes(entry.owner) || raw.length < 165) continue;
    if (Buffer.compare(raw.subarray(32, 64), Buffer.from(enc.encode(address(fx.wallet)))) === 0) {
      Buffer.from(enc.encode(address(T))).copy(raw, 32);
      entry.data[0] = raw.toString("base64");
    }
  }
  const plan = await planFrom(fx, planOpts);
  const tx = mutate(plan.swap_transaction, (c) => {
    c.staticAccounts = c.staticAccounts.map((a) => map.get(a) ?? a);
  });
  return { fx: next, plan: { ...plan, agent: T, swap_transaction: tx } };
}

async function setup(fxName = USDC_SOL, o = {}) {
  const signer = await generateKeyPairSigner();
  const { fx, plan } = await readdressed(fxName, signer, o.extraMints, o.planOpts);
  const rig = fakeRpc(fx, { accountKeys: compiledOf(plan.swap_transaction).staticAccounts, ...o });
  // usdNotional is what the orchestrator measures independently; the plan's own estimate is never used.
  // intent.fee_bps: the fee Sato Hub disclosed, as the orchestrator passes it (run.js intentFor).
  const deps = { rpc: rig.rpc, signer, now: () => plan.built_at + 2_000, sleep: async () => {}, minGapMs: 0, pollMs: 0, usdNotional: 25, intent: { fee_bps: fx.request.satoFeeBps, fee_tier: "major" }, ...(o.deps ?? {}) };
  return { signer, fx, plan, rig, deps };
}
const policyAllow = (perTx = "50", perDay = "100") => setPolicy({ perTx, perDay, chains: "solana", swapSlippageBps: "500", maxTradesPerDay: "none" });
const rowsOf = (id) => entries().filter((e) => e.id === id);
const lastRows = () => entries().filter((e) => e.kind === "swap" || e.status);

test("the owner's stop, at every moment of a Solana swap", async (t) => {
  const { inACopy, signedFirst, sweep, stoppedThenResumed } = await import("./stop-helpers.js");
  inACopy(t);
  policyAllow("50", "1000");
  const world = async () => {
    const { plan, rig, deps } = await setup();
    return { run: () => S.executeSolanaSwap(plan, deps), sent: () => rig.sent.length };
  };
  const { list } = await sweep(world, { usd: 25 });
  assert.deepEqual(list, ["refused 0/0", "refused 0/0", "pending 1/0", "ok 1/1"]);
  await stoppedThenResumed(world);
  await signedFirst(world);
});

test("execute: reserve, sign, record the signature, broadcast, confirm, record the real amount out", async () => {
  policyAllow();
  const before = entries().length;
  const { signer, plan, rig, deps } = await setup();
  const out = await S.executeSolanaSwap(plan, deps);
  assert.equal(out.asset_in, "USDC");
  assert.equal(out.asset_out, "SOL");
  assert.equal(out.amount_in, "25000000");
  assert.equal(out.usd, 25);
  assert.match(out.explorer, /^https:\/\/solscan\.io\/tx\//);
  assert.equal(out.fee.account, "FMEXEnUt2fxKkZewdWq5PKebLw4vs1ddyayJjKap4LGo");
  assert.equal(out.amount_out, out.verification.simulated.output_inflow, "confirmed output (before the network fee) equals what the verified simulation delivered");
  assert.ok(BigInt(out.amount_out) >= BigInt(plan.quote.min_out));

  // What was sent: the verified message, signed by the agent's key, once.
  assert.equal(rig.sent.length, 1);
  assert.equal(rig.sent[0].opts.encoding, "base64");
  const sent = getTransactionDecoder().decode(b64e.encode(rig.sent[0].wire));
  assert.deepEqual(Object.keys(sent.signatures), [signer.address]);
  assert.ok(sent.signatures[signer.address], "signed");
  assert.deepEqual(sent.messageBytes, getTransactionDecoder().decode(b64e.encode(plan.swap_transaction)).messageBytes, "the signed bytes are the verified bytes");

  // The ledger: submitted (with the swap fields) -> signed (with the signature) -> confirmed (with amount out).
  const rows = entries().slice(before);
  assert.deepEqual(rows.map((r) => r.status), ["submitted", "signed", "confirmed"]);
  assert.deepEqual({ kind: rows[0].kind, chain: rows[0].chain, usd: rows[0].usd, to: rows[0].to, asset_in: rows[0].asset_in, asset_out: rows[0].asset_out, amount_in: rows[0].amount_in, min_out: rows[0].min_out }, {
    kind: "swap", chain: "solana", usd: 25, to: "jupiter", asset_in: "USDC", asset_out: "SOL", amount_in: "25000000", min_out: plan.quote.min_out,
  });
  assert.equal(rows[1].tx, out.tx);
  assert.equal(rows[2].amount_out, out.amount_out);
});

test("execute: a swap over the owner's limit is refused before anything is signed or sent", async () => {
  policyAllow("10", "100");
  const before = entries().length;
  const { plan, rig, deps } = await setup();
  await assert.rejects(S.executeSolanaSwap(plan, deps), (e) => e instanceof Refused && rules(e).includes("max_usd_per_tx"));
  assert.equal(rig.sent.length, 0);
  assert.equal(entries().length, before, "nothing reserved");
});

test("execute: a plan whose blockhash is old is rebuilt, never signed (by age, and by the chain saying the blockhash is gone)", async () => {
  policyAllow();
  const before = entries().length;
  const old = await setup(USDC_SOL);
  await assert.rejects(S.executeSolanaSwap(old.plan, { ...old.deps, now: () => old.plan.built_at + S.PLAN_MAX_AGE_MS + 1 }), S.PlanStale);

  // The chain is asked about the blockhash that is inside the bytes to be signed, at confirmed.
  let asked;
  const gone = await setup(USDC_SOL, { blockhashValid: false, onBlockhashCheck: (hash, opts) => (asked = { hash, opts }) });
  await assert.rejects(S.executeSolanaSwap(gone.plan, gone.deps), (e) => e instanceof S.PlanStale && /no longer valid; rebuild/.test(e.message));
  assert.equal(asked.hash, compiledOf(gone.plan.swap_transaction).lifetimeToken);
  assert.equal(asked.opts.commitment, "confirmed");
  assert.equal(gone.rig.sent.length, 0);
  assert.equal(entries().length, before, "nothing reserved for a stale plan");
});

test("execute: Jupiter's lastValidBlockHeight is not consulted; a plan that claims none or a stale one still signs when the chain says the blockhash is valid", async () => {
  policyAllow("50", "10000");
  const a = await setup(USDC_SOL);
  const b = await setup(USDC_SOL);
  a.plan.last_valid_block_height = 1;
  b.plan.last_valid_block_height = Number.MAX_SAFE_INTEGER;
  for (const x of [a, b]) {
    // The chain's own height is read for the ledger only (`reconcile` needs it), and is recorded whatever the plan claimed.
    x.deps.rpc.getBlockHeight = () => ({ send: async () => 1000n });
    const out = await S.executeSolanaSwap(x.plan, x.deps);
    assert.ok(out.tx);
    assert.equal(entries().filter((e) => e.status === "signed").at(-1).expires_by_height, 1151, "1000 plus the longest life of a blockhash");
  }
});

test("execute: if the chain cannot say whether the blockhash is valid, nothing is signed (an error, not a rebuild)", async () => {
  policyAllow();
  const before = entries().length;
  const { plan, rig, deps } = await setup(USDC_SOL, { blockhashThrows: "429 too many requests" });
  await assert.rejects(S.executeSolanaSwap(plan, deps), (e) => !(e instanceof S.PlanStale) && /could not check that the swap's blockhash is still valid.*nothing was signed/.test(e.message));
  assert.equal(rig.sent.length, 0);
  assert.equal(entries().length, before);
});

test("execute: the blockhash running out while reserving still stops before signing, and gives the reservation back", async () => {
  policyAllow();
  const before = entries().length;
  let checks = 0;
  const { plan, rig, deps } = await setup(USDC_SOL, { blockhashValid: () => ++checks === 1 });
  await assert.rejects(S.executeSolanaSwap(plan, deps), S.PlanStale);
  assert.equal(checks, 2, "checked once before verifying and once right before signing");
  assert.equal(rig.sent.length, 0);
  const rows = entries().slice(before);
  assert.deepEqual(rows.map((r) => r.status), ["submitted", "failed"]);
  assert.equal(spentLast24h().usd >= 0, true);
});

test("execute: usdNotional is required and the plan's own USD estimate is never used in its place", async () => {
  policyAllow("50", "10000");
  const before = entries().length;
  const { plan, rig, deps } = await setup(USDC_SOL);
  assert.equal(plan.usd_estimate, 25, "the plan carries an estimate, which must not be a fallback");
  for (const bad of [undefined, null, 0, -5, NaN, Infinity, "25", {}]) {
    const { usdNotional, ...rest } = deps;
    void usdNotional;
    await assert.rejects(S.executeSolanaSwap(plan, bad === undefined ? rest : { ...rest, usdNotional: bad }), /usdNotional is required.*nothing was signed/, `usdNotional ${String(bad)}`);
  }
  assert.equal(rig.sent.length, 0);
  assert.equal(entries().length, before, "nothing reserved");
  // A real value is what the limits are checked against, not the plan's 25.
  policyAllow("10", "100");
  await assert.rejects(S.executeSolanaSwap(plan, { ...deps, usdNotional: 40 }), (e) => e instanceof Refused && rules(e).includes("max_usd_per_tx"));
});

test("execute: a verification failure (the simulation delivers too little) stops before reserving", async () => {
  policyAllow();
  const before = entries().length;
  const { plan, rig, deps } = await setup(USDC_SOL, { editSim: shiftAgentLamports(-10_000_000_000n) });
  await assert.rejects(S.executeSolanaSwap(plan, deps), (e) => e instanceof Refused && rules(e)[0] === "solana_swap.sim_output_inflow");
  assert.equal(rig.sent.length, 0);
  assert.equal(entries().length, before);
});

test("execute: the RPC's own preflight refusing the signed swap is not proof: Pending, still counted; found in a block, it is confirmed", async () => {
  policyAllow("50", "10000");
  const refused = () => Object.assign(new Error("Transaction simulation failed"), { context: { __code: -32002 } });
  const before = entries().length;
  const spentBefore = spentLast24h().usd;
  const { plan, rig, deps } = await setup(USDC_SOL, { sendThrows: refused(), statuses: Array(10).fill("none") });
  await assert.rejects(S.executeSolanaSwap(plan, deps), (e) => e instanceof Pending && /not proof.*sato-agent reconcile/s.test(e.message));
  assert.equal(rig.sent.length, 1, "sent once");
  assert.deepEqual(entries().slice(before).map((r) => r.status), ["submitted", "signed"]);
  assert.equal(spentLast24h().usd - spentBefore, 25);
  const there = await setup(USDC_SOL, { sendThrows: refused() });
  await S.executeSolanaSwap(there.plan, there.deps);
  assert.equal(entries().at(-1).status, "confirmed");
});

test("execute: any other broadcast error is Pending and stays counted (do not retry, do not re-sign)", async () => {
  policyAllow("50", "10000");
  const before = entries().length;
  const { plan, rig, deps } = await setup(USDC_SOL, { sendThrows: new Error("Solana RPC timed out after 20000 ms") });
  const sentBefore = spentLast24h().usd;
  await assert.rejects(S.executeSolanaSwap(plan, deps), (e) => e instanceof Pending && /Do NOT retry/.test(e.message) && !!e.details.tx);
  assert.equal(rig.sent.length, 1, "broadcast once");
  const rows = entries().slice(before);
  assert.deepEqual(rows.map((r) => r.status), ["submitted", "signed"]);
  assert.equal(spentLast24h().usd - sentBefore, 25, "the spend stays counted");
});

test("execute: a flaky status read continues; an onchain error gives the spend back; no confirmation in time is Pending", async () => {
  policyAllow("50", "10000");
  const flaky = await setup(USDC_SOL, { statuses: ["throw", "none", { confirmationStatus: "processed", err: null }, { confirmationStatus: "finalized", err: null }] });
  const done = await S.executeSolanaSwap(flaky.plan, flaky.deps);
  assert.ok(done.tx);

  const before = entries().length;
  const err = { InstructionError: [2, { Custom: 6001 }] };
  const reverted = await setup(USDC_SOL, { statuses: [{ confirmationStatus: "confirmed", err }, { confirmationStatus: "confirmed", err }, { confirmationStatus: "finalized", err }] });
  await assert.rejects(S.executeSolanaSwap(reverted.plan, reverted.deps), (e) => /failed onchain/.test(e.message) && !(e instanceof Pending));
  assert.deepEqual(entries().slice(before).map((r) => r.status), ["submitted", "signed", "failed"]);
  // An error that never gets final while the command waits proves nothing; one that turns into a success is a success.
  const open = await setup(USDC_SOL, { statuses: Array(40).fill({ confirmationStatus: "confirmed", err }) });
  await assert.rejects(S.executeSolanaSwap(open.plan, open.deps), (e) => e instanceof Pending && /failed onchain.*not final yet/s.test(e.message));
  assert.equal(entries().at(-1).status, "signed");
  const forked = await setup(USDC_SOL, { statuses: [{ confirmationStatus: "confirmed", err }, { confirmationStatus: "finalized", err: null }] });
  await S.executeSolanaSwap(forked.plan, forked.deps);
  assert.equal(entries().at(-1).status, "confirmed");

  const slow = await setup(USDC_SOL, { statuses: Array(5).fill("none") });
  slow.deps.maxPolls = 5;
  await assert.rejects(S.executeSolanaSwap(slow.plan, slow.deps), (e) => e instanceof Pending && /not confirmed/.test(e.message));
});

test("execute: if the confirmed transaction cannot be read, the amount out is null (never zero)", async () => {
  policyAllow("50", "10000");
  const { plan, deps } = await setup(USDC_SOL, { txThrows: true });
  const out = await S.executeSolanaSwap(plan, deps);
  assert.equal(out.amount_out, null);
  assert.equal(entries().at(-1).amount_out, null);
});

test("execute: a signing key that is not the agent's is refused before anything is sent, and the reservation is released", async () => {
  policyAllow("50", "10000");
  const before = entries().length;
  const { plan, rig, deps } = await setup();
  deps.signer = await generateKeyPairSigner();
  await assert.rejects(S.executeSolanaSwap(plan, deps), /not the agent/);
  assert.equal(rig.sent.length, 0);
  assert.deepEqual(entries().slice(before).map((r) => r.status), ["submitted", "failed"]);
});

test("dry run: plans and verifies, reserves nothing, signs nothing, and leaves out the transaction bytes", async () => {
  policyAllow();
  const before = entries().length;
  const { fetch } = fakeFetch(USDC_SOL);
  const rig = fakeRpc(USDC_SOL);
  const out = await S.dryRunSolanaSwap(USDC_SOL.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch, rpc: rig.rpc, minGapMs: 0 });
  assert.equal(out.dry_run, true);
  assert.equal(out.verification.ok, true);
  assert.equal("swap_transaction" in out.plan, false);
  assert.match(out.plan.disclosure.join("\n"), /Sato Hub fee/);
  assert.equal(rig.sent.length, 0);
  assert.equal(entries().length, before);
});

// ================================================================= any SPL / Token-2022 mint against USDC or SOL
//
// The fixtures are real mainnet builds (see TAIL_FIXTURES above). Mint data for the extension rules is synthetic:
// built here, byte by byte, in the layout spl-token and spl-token-2022 use.

const ENC = getAddressEncoder();
const SIM_TAIL = 4; // in a fee-carrying fixture's `accounts` read-back: agent, USDC, wrapped SOL, fee account, the token's account

/** Token-2022 mint-extension bodies (type numbers and sizes are spl-token-2022's ExtensionType). */
const EXT = {
  PermanentDelegate: [12, () => Buffer.alloc(32, 7)],
  TransferHook: [14, () => Buffer.alloc(64, 7)],
  NonTransferable: [9, () => Buffer.alloc(0)],
  ConfidentialTransferMint: [4, () => Buffer.alloc(65, 1)],
  ConfidentialTransferFeeConfig: [16, () => Buffer.alloc(129, 1)],
  ConfidentialMintBurn: [24, () => Buffer.alloc(196, 1)],
  DefaultAccountStateFrozen: [6, () => Buffer.from([2])],
  DefaultAccountStateInitialized: [6, () => Buffer.from([1])],
  PausablePaused: [26, () => Buffer.concat([Buffer.alloc(32, 3), Buffer.from([1])])],
  PausableLive: [26, () => Buffer.concat([Buffer.alloc(32, 3), Buffer.from([0])])],
  MintCloseAuthority: [3, () => Buffer.alloc(32, 5)],
  InterestBearingConfig: [10, () => Buffer.alloc(52, 1)],
  ScaledUiAmountConfig: [25, () => Buffer.alloc(56, 1)],
  MetadataPointer: [18, () => Buffer.alloc(64, 2)],
  TokenMetadata: [19, () => Buffer.alloc(90, 65)],
  TransferFeeConfig: [1, (bps = 250, newerBps = bps) => {
    const b = Buffer.alloc(108);
    Buffer.alloc(32, 9).copy(b, 0); // transfer fee config authority
    b.writeBigUInt64LE(1n, 72); b.writeBigUInt64LE(5_000n, 80); b.writeUInt16LE(bps, 88); // older fee
    b.writeBigUInt64LE(2n, 90); b.writeBigUInt64LE(7_000n, 98); b.writeUInt16LE(newerBps, 106); // newer fee
    return b;
  }],
  Unknown: [99, () => Buffer.alloc(8)],
};
const ext = (name, ...args) => [EXT[name][0], EXT[name][1](...args)];

/** An RPC mint account: spl-token's 82 bytes, and for Token-2022 padding to 165, the account-type byte and a TLV list. */
function mintEntry({ program = TOKEN_PROGRAM_ADDRESS, decimals = 6, mintAuthority = null, freezeAuthority = null, extensions = [], initialized = true, space } = {}) {
  const base = Buffer.alloc(82);
  if (mintAuthority) { base.writeUInt32LE(1, 0); Buffer.from(ENC.encode(address(mintAuthority))).copy(base, 4); }
  base.writeBigUInt64LE(1_000_000_000n, 36);
  base[44] = decimals;
  base[45] = initialized ? 1 : 0;
  if (freezeAuthority) { base.writeUInt32LE(1, 46); Buffer.from(ENC.encode(address(freezeAuthority))).copy(base, 50); }
  let raw = base;
  if (program === TOKEN_2022_PROGRAM && extensions.length) {
    const tlv = Buffer.concat(extensions.map(([type, data]) => {
      const h = Buffer.alloc(4);
      h.writeUInt16LE(type, 0); h.writeUInt16LE(data.length, 2);
      return Buffer.concat([h, data]);
    }));
    raw = Buffer.concat([base, Buffer.alloc(165 - 82), Buffer.from([1]), tlv]);
  }
  return { data: [raw.toString("base64"), "base64"], executable: false, lamports: "1461600", owner: program, rentEpoch: "1", space: String(space ?? raw.length) };
}
/** A resolver rig over the recorded fixtures' RPC that serves `entry` for `mint`. */
const rpcFor = (mint, entry) => fakeRpc(BONK_BUY, { accounts: { [mint]: entry } }).rpc;

test("tokens: USDC and SOL are pinned (by symbol, in any case, or by mint) and read nothing from the chain", async () => {
  const noChain = { rpc: new Proxy({}, { get: () => () => { throw new Error("the chain must not be read for a major"); } }) };
  const usdc = await S.resolveSolanaToken("usdc", noChain);
  assert.deepEqual({ mint: usdc.mint, decimals: usdc.decimals, program: usdc.program, major: usdc.major, onchain: usdc.onchain }, { mint: USDC_MINT, decimals: 6, program: TOKEN_PROGRAM_ADDRESS, major: "USDC", onchain: false });
  const sol = await S.resolveSolanaToken("SOL", noChain);
  assert.deepEqual({ mint: sol.mint, decimals: sol.decimals, major: sol.major }, { mint: WSOL, decimals: 9, major: "SOL" });
  assert.equal((await S.resolveSolanaToken(USDC_MINT, noChain)).major, "USDC");
  assert.equal((await S.resolveSolanaToken(WSOL, noChain)).major, "SOL", "the wrapped-SOL mint is SOL");
  for (const t of [usdc, sol]) assert.deepEqual([t.extensions, t.refusals], [[], []]);
});

test("tokens: a classic SPL mint is read from the chain: program, decimals, authorities, no extensions (BONK, recorded)", async () => {
  const t = await S.resolveSolanaToken(BONK, { rpc: fakeRpc(BONK_BUY).rpc });
  assert.equal(t.mint, BONK);
  assert.equal(t.program, TOKEN_PROGRAM_ADDRESS);
  assert.equal(t.program_name, "Token");
  assert.equal(t.decimals, 5);
  assert.equal(t.major, null);
  assert.equal(t.onchain, true);
  assert.equal(t.mint_authority, null);
  assert.equal(t.freeze_authority, null);
  assert.deepEqual(t.extensions, []);
  assert.deepEqual(t.refusals, []);
  assert.equal(t.transfer_fee, null);
  assert.ok(t.notes.some((n) => /No freeze authority/.test(n)) && t.notes.some((n) => /No mint authority/.test(n)));
});

test("tokens: a Token-2022 mint with a transfer fee is read from the chain, the fee reported with its bps, and it is allowed (SI, recorded)", async () => {
  const t = await S.resolveSolanaToken(SI, { rpc: fakeRpc(SI_BUY).rpc });
  assert.equal(t.program, TOKEN_2022_PROGRAM);
  assert.equal(t.program_name, "Token-2022");
  assert.equal(t.decimals, 6);
  assert.deepEqual(t.extensions, ["MetadataPointer", "TransferFeeConfig", "TokenMetadata"]);
  assert.equal(t.transfer_fee.bps, 100);
  assert.equal(t.extension_details.TransferFeeConfig.bps, 100);
  assert.deepEqual(t.refusals, []);
  assert.match(t.notes.join("\n"), /transfer fee of 1% \(100 bps/);
  S.assertSolanaTokenTradable(t); // does not throw
});

test("tokens: Token-2022 extensions that stop a sale, or that the kit cannot read, are refused, naming the extension", async () => {
  const mint = await randomAddress();
  for (const name of ["NonTransferable", "ConfidentialMintBurn"]) {
    // On its own and among harmless ones.
    for (const extensions of [[ext(name)], [ext("MetadataPointer"), ext(name), ext("TokenMetadata")]]) {
      const t = await S.resolveSolanaToken(mint, { rpc: rpcFor(mint, mintEntry({ program: TOKEN_2022_PROGRAM, extensions })) });
      assert.deepEqual(t.refusals.map((r) => r.rule), ["solana_swap.token_extension_refused"], name);
      assert.match(t.refusals[0].message, new RegExp(`\\b${name}\\b`), "the refusal names the extension");
      assert.throws(() => S.assertSolanaTokenTradable(t), (e) => e instanceof Refused && rules(e).includes("solana_swap.token_extension_refused"));
    }
  }
  // A mint whose new accounts start frozen, or that is paused right now, cannot be sold; one the kit has no table entry for could do anything.
  for (const [extensions, re] of [[[ext("DefaultAccountStateFrozen")], /DefaultAccountState.*frozen/], [[ext("PausablePaused")], /paused right now/], [[ext("Unknown")], /does not know \(type 99\)/]]) {
    const t = await S.resolveSolanaToken(mint, { rpc: rpcFor(mint, mintEntry({ program: TOKEN_2022_PROGRAM, extensions })) });
    assert.deepEqual(t.refusals.map((r) => r.rule), ["solana_swap.token_extension_refused"]);
    assert.match(t.refusals[0].message, re);
  }
  // A refused extension among issuer powers: only the refused one is a refusal, the powers are still listed for the owner.
  const all = await S.resolveSolanaToken(mint, { rpc: rpcFor(mint, mintEntry({ program: TOKEN_2022_PROGRAM, extensions: [ext("PermanentDelegate"), ext("TransferHook"), ext("NonTransferable")] })) });
  assert.equal(all.refusals.length, 1);
  assert.match(all.refusals[0].message, /\bNonTransferable\b/);
  assert.deepEqual(all.confirm.map((c) => c.extension), ["PermanentDelegate", "TransferHook"]);
  assert.deepEqual(Object.keys(S.TOKEN_2022_EXTENSION_POLICY.refuse).sort(), ["ConfidentialMintBurn", "NonTransferable"]);
  assert.deepEqual(Object.keys(S.TOKEN_2022_EXTENSION_POLICY.confirm).sort(), ["ConfidentialTransferFeeConfig", "ConfidentialTransferMint", "PermanentDelegate", "TransferHook"]);
});

test("tokens: a permanent delegate, a transfer hook or confidential transfers are not refused: they are listed for the owner to confirm, trade by trade", async () => {
  const mint = await randomAddress();
  const private_ = "confidential transfers are enabled on this token; plain transfers still work, but the issuer can configure accounts for private balances";
  const want = {
    PermanentDelegate: "the issuer can move or burn this token in your wallet",
    TransferHook: "the issuer's program runs on every transfer and can block a sale",
    ConfidentialTransferMint: private_,
    ConfidentialTransferFeeConfig: private_.replace("transfers are", "transfers with a fee are"),
  };
  for (const name of ["PermanentDelegate", "TransferHook", "ConfidentialTransferMint", "ConfidentialTransferFeeConfig"]) {
    for (const extensions of [[ext(name)], [ext("MetadataPointer"), ext(name), ext("TokenMetadata")]]) {
      const t = await S.resolveSolanaToken(mint, { rpc: rpcFor(mint, mintEntry({ program: TOKEN_2022_PROGRAM, extensions })) });
      assert.deepEqual(t.refusals, [], name);
      assert.deepEqual(t.confirm, [{ extension: name, why: want[name] }], name);
      assert.match(t.notes.join("\n"), new RegExp(`${name} extension: ${want[name].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      S.assertSolanaTokenTradable(t); // does not throw
    }
  }
  // Majors and plain mints have none.
  assert.deepEqual((await S.resolveSolanaToken("SOL")).confirm, []);
  assert.deepEqual((await S.resolveSolanaToken(mint, { rpc: rpcFor(mint, mintEntry()) })).confirm, []);
});

test("tokens: a transfer fee, a freeze or mint authority, metadata and the like are reported and allowed", async () => {
  const mint = await randomAddress();
  const auth = await randomAddress();
  const t = await S.resolveSolanaToken(mint, { rpc: rpcFor(mint, mintEntry({ program: TOKEN_2022_PROGRAM, freezeAuthority: auth, mintAuthority: auth, extensions: [ext("MetadataPointer"), ext("TransferFeeConfig", 250, 400), ext("MintCloseAuthority"), ext("PausableLive"), ext("InterestBearingConfig"), ext("DefaultAccountStateInitialized"), ext("TokenMetadata")] })) });
  assert.deepEqual(t.refusals, []);
  assert.equal(t.freeze_authority, auth);
  assert.equal(t.mint_authority, auth);
  assert.equal(t.transfer_fee.bps, 400, "the higher of the older and newer fee, so the owner is never shown less than may be charged");
  assert.equal(t.transfer_fee.older.bps, 250);
  assert.equal(t.transfer_fee.newer.bps, 400);
  const notes = t.notes.join("\n");
  assert.match(notes, new RegExp(`freeze authority is set \\(${auth}\\)`));
  assert.match(notes, new RegExp(`mint authority is set \\(${auth}\\)`));
  assert.match(notes, /transfer fee of 4% \(400 bps/);
  assert.match(notes, /can be paused/);
  assert.match(notes, /can be closed/);
  assert.match(notes, /metadata/);
  assert.match(notes, /interest-adjusted/);
  assert.doesNotMatch(notes, /\b(safe|secure|trusted|guaranteed?|scam|malicious)\b/i);
  S.assertSolanaTokenTradable(t);
  // ...and the powers that can stop a sale or make it return less are listed for the owner to confirm: a freeze authority, pausable
  // transfers, a transfer fee above 300 bps (400 bps here, in the band "upto_4pct")
  assert.deepEqual(t.confirm.map((c) => [c.extension, c.code]), [["FreezeAuthority", "freeze_authority_set"], ["PausableConfig", "transfers_pausable"], ["TransferFeeConfig", "transfer_fee_upto_4pct"]]);
  const low = await S.resolveSolanaToken(mint, { rpc: rpcFor(mint, mintEntry({ program: TOKEN_2022_PROGRAM, extensions: [ext("TransferFeeConfig", 300, 300)] })) });
  assert.deepEqual(low.confirm, [], "300 bps is the line: not above it");
  const odd = await S.resolveSolanaToken(mint, { rpc: rpcFor(mint, mintEntry({ program: TOKEN_2022_PROGRAM, extensions: [ext("TransferFeeConfig", 301, 301)] })) });
  assert.deepEqual(odd.confirm.map((c) => c.code), ["transfer_fee_upto_4pct"], "301 bps rounds up to the 4% band");
  // A classic mint reports its authorities too.
  const classic = await S.resolveSolanaToken(mint, { rpc: rpcFor(mint, mintEntry({ freezeAuthority: auth })) });
  assert.equal(classic.freeze_authority, auth);
  assert.equal(classic.mint_authority, null);
  assert.deepEqual(classic.refusals, []);
});

test("tokens: an address that is not a readable mint is refused or errors, never guessed at", async () => {
  const mint = await randomAddress();
  const refused = async (entry, re) => {
    await assert.rejects(S.resolveSolanaToken(mint, { rpc: rpcFor(mint, entry) }), (e) => e instanceof Refused && rules(e)[0] === "solana_swap.token_not_a_mint" && re.test(e.message), re.source);
  };
  await refused(null, /nothing exists at that address/);
  await refused({ ...mintEntry(), owner: "11111111111111111111111111111111" }, /owned by 1111/);
  await refused({ ...mintEntry(), owner: S.JUPITER_PROGRAM }, /not a token mint/);
  await refused(tokenAccountEntry({ mint: USDC_MINT, owner: WALLET }), /token account/); // 165 bytes under the Token program
  await refused(mintEntry({ initialized: false }), /never initialised/);
  await refused({ data: ["AAAA", "base64"], executable: false, lamports: "1", owner: TOKEN_PROGRAM_ADDRESS, space: "3" }, /too short/);
  // Token-2022: a token account (type byte 2) in place of a mint; a truncated extension list; an extension of the wrong size listed twice.
  const t22 = mintEntry({ program: TOKEN_2022_PROGRAM, extensions: [ext("MetadataPointer")] });
  const raw = Buffer.from(t22.data[0], "base64");
  const asAccount = Buffer.from(raw); asAccount[165] = 2;
  await refused({ ...t22, data: [asAccount.toString("base64"), "base64"] }, /not a mint/);
  await refused({ ...t22, data: [raw.subarray(0, raw.length - 10).toString("base64"), "base64"] }, /malformed extension list/);
  const wrongSize = mintEntry({ program: TOKEN_2022_PROGRAM, extensions: [[12, Buffer.alloc(33)]] }); // a PermanentDelegate of 33 bytes
  await refused(wrongSize, /PermanentDelegate extension is 33 bytes, not the 32/);
  await refused(mintEntry({ program: TOKEN_2022_PROGRAM, extensions: [ext("MetadataPointer"), ext("MetadataPointer")] }), /lists the MetadataPointer extension twice/);
  // A tag other than 0 or 1 in an optional field.
  const bad = Buffer.from(mintEntry().data[0], "base64"); bad.writeUInt32LE(7, 0);
  await refused({ ...mintEntry(), data: [bad.toString("base64"), "base64"] }, /malformed authority field/);
  // Not an address at all, and an RPC that fails: errors before anything is signed.
  await assert.rejects(S.resolveSolanaToken("BONK", { rpc: rpcFor(mint, null) }), /"BONK" is not USDC, SOL, cbBTC or a Solana mint address/);
  await assert.rejects(S.resolveSolanaToken(mint, { rpc: fakeRpc(BONK_BUY, { accountsThrow: "rpc down" }).rpc }), /could not be read from the chain \(rpc down\); nothing was signed/);
});

test("tokens: a swap with a refused mint, or with the same asset twice is refused before Jupiter is asked", async () => {
  const mint = await randomAddress();
  const calls = [];
  const fetch = async (u) => (calls.push(String(u)), new Response("{}"));
  const base = (entry) => ({ agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch, minGapMs: 0, rpc: rpcFor(mint, entry) });
  const frozen = mintEntry({ program: TOKEN_2022_PROGRAM, extensions: [ext("NonTransferable")] });
  await assert.rejects(S.planSolanaSwap({ from: "USDC", to: mint, amount: "5" }, base(frozen)), (e) => e instanceof Refused && rules(e)[0] === "solana_swap.token_extension_refused" && /NonTransferable/.test(e.message));
  await assert.rejects(S.planSolanaSwap({ from: mint, to: "SOL", amount: "5" }, base(frozen)), (e) => e instanceof Refused && rules(e)[0] === "solana_swap.token_extension_refused");
  // An issuer power is not a refusal here: the plan goes on to Jupiter (which this separate stub answers with nothing usable).
  const hooked = mintEntry({ program: TOKEN_2022_PROGRAM, extensions: [ext("TransferHook")] });
  const asked = [];
  await assert.rejects(S.planSolanaSwap({ from: "USDC", to: mint, amount: "5" }, { ...base(hooked), fetch: async (u) => (asked.push(String(u)), new Response("{}")) }), (e) => !(e instanceof Refused));
  assert.ok(asked.length > 0, "Jupiter was asked for a token with a transfer hook");
  // One token for another goes to Jupiter, unless either cannot be sold.
  const other = await randomAddress();
  const two = (a, b) => ({ ...base(mintEntry()), rpc: fakeRpc(BONK_BUY, { accounts: { [mint]: a, [other]: b } }).rpc });
  for (const [a, b] of [[frozen, mintEntry()], [mintEntry(), frozen]]) await assert.rejects(S.planSolanaSwap({ from: mint, to: other, amount: "5" }, two(a, b)), (e) => e instanceof Refused && rules(e)[0] === "solana_swap.token_extension_refused");
  const pairAsked = [];
  await assert.rejects(S.planSolanaSwap({ from: mint, to: other, amount: "5" }, { ...two(mintEntry(), mintEntry()), fetch: async (u) => (pairAsked.push(new URL(u)), new Response("{}")) }), (e) => !(e instanceof Refused));
  const q = pairAsked[0].searchParams;
  assert.deepEqual([q.get("inputMint"), q.get("outputMint"), q.get("platformFeeBps"), q.get("onlyDirectRoutes") === "true"], [mint, other, null, false], "multi-hop routes, and no fee asked for");
  await assert.rejects(S.planSolanaSwap({ from: mint, to: mint, amount: "5" }, base(mintEntry())), /two different assets/);
  await assert.rejects(S.planSolanaSwap({ from: WSOL, to: "SOL", amount: "1" }, base(mintEntry())), /two different assets/);
  assert.deepEqual(calls, [], "Jupiter was never asked");
});


// ----------------------------------------------------------------- plan: a long-tail token

test("plan: a long-tail token asks for shared accounts and multi-hop routes, and the fee account is always the USDC or SOL one", async () => {
  const cases = [
    // fixture, the fee mint, the fee leg
    [BONK_BUY, USDC_MINT, "input"],
    [BONK_SELL, USDC_MINT, "output"],
    [SOL_BONK, WSOL, "input"],
    [BONK_SOL, WSOL, "output"],
    [WIF_BUY, USDC_MINT, "input"],
    [GOAT_SELL, USDC_MINT, "output"],
    [SI_BUY, USDC_MINT, "input"],
    [SI_SELL, USDC_MINT, "output"],
  ];
  for (const [fx, feeMint, leg] of cases) {
    const { fetch, calls } = fakeFetch(fx);
    const plan = await S.planSolanaSwap(fx.request, { agent: fx.wallet, satoFeeBps: 15, satoFeeTier: "major", fetch, rpc: fakeRpc(fx).rpc, minGapMs: 0, now: () => fx.built_at });
    const q = new URL(calls[0].url).searchParams;
    assert.equal(q.get("onlyDirectRoutes"), null, "a long-tail token may be routed through other tokens");
    assert.equal(q.get("restrictIntermediateTokens"), "true");
    assert.equal(q.get("platformFeeBps"), "15");
    const body = JSON.parse(calls[1].init.body);
    assert.equal(body.useSharedAccounts, true, "the hops sit in Jupiter's own accounts");
    assert.equal(body.feeAccount, S.SATO_FEE_ACCOUNTS[feeMint], `${fx.request.from} -> ${fx.request.to}: the fee account is the one for ${feeMint === USDC_MINT ? "USDC" : "wrapped SOL"}`);
    assert.notEqual(plan.fee.mint, plan.token.mint, "never the long-tail token");
    assert.equal(plan.fee.mint, feeMint);
    assert.equal(plan.fee.leg, leg);
    assert.equal(plan.fee.account, S.SATO_FEE_ACCOUNTS[feeMint]);
    // from / to: the symbol for USDC and SOL, the mint for the token.
    const tokenMint = plan.token.mint;
    assert.deepEqual([plan.from, plan.to].filter((x) => x === tokenMint), [tokenMint]);
    assert.ok([plan.mint_in, plan.mint_out].includes(tokenMint));
    assert.equal(plan.tokens.in.mint, plan.mint_in);
    assert.equal(plan.tokens.out.mint, plan.mint_out);
    assert.equal(plan.tokens.in.decimals, plan.mint_in === tokenMint ? plan.token.decimals : plan.mint_in === USDC_MINT ? 6 : 9);
    assert.match(plan.disclosure.join("\n"), new RegExp(`mint ${tokenMint}`));
    assert.equal(plan.quote.route_hops, plan.quote.route.length || plan.quote.route_hops);
    assert.doesNotMatch(plan.disclosure.join("\n"), /\b(safe|secure|trusted|guaranteed?)\b/i);
  }
  // USDC <-> SOL is unchanged: direct routes, no shared accounts.
  const { fetch, calls } = fakeFetch(USDC_SOL);
  await S.planSolanaSwap(USDC_SOL.request, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch, minGapMs: 0 });
  assert.equal(new URL(calls[0].url).searchParams.get("onlyDirectRoutes"), "true");
  assert.equal(JSON.parse(calls[1].init.body).useSharedAccounts, false);
});

test("plan: the fee text says which leg it comes from; an output fee is a share of the payout, never of the other token", async () => {
  const buy = await planFrom(BONK_BUY);
  assert.match(buy.fee.text, /0\.15% of the USDC you swap \(up to 0\.0075 USDC\)/);
  assert.equal(buy.fee.max_units, "7500");
  assert.equal(buy.fee.estimated, undefined);
  const sell = await planFrom(BONK_SELL);
  assert.match(sell.fee.text, /0\.15% of the USDC the swap pays out \(about [\d.]+ USDC at Jupiter's estimate\).*FMEXEnUt2fxKkZewdWq5PKebLw4vs1ddyayJjKap4LGo.*same transaction.*nothing is ever taken in the other token/);
  assert.equal(sell.fee.estimated, true);
  // 15 bps of what the pool paid out: out / (1 - 0.0015) x 0.0015, rounded up, plus a unit.
  const out = BigInt(sell.quote.out_amount);
  assert.ok(BigInt(sell.fee.max_units) >= (out * 15n) / 9985n && BigInt(sell.fee.max_units) <= (out * 15n) / 9985n + 2n, sell.fee.max_units);
  const sellSol = await planFrom(BONK_SOL);
  assert.match(sellSol.fee.text, /0\.15% of the SOL the swap pays out/);
});

test("plan: amounts of a token follow the mint's decimals, strictly; SOL <-> token has no USD estimate, USDC <-> token has", async () => {
  const bad = (p, re) => assert.rejects(S.planSolanaSwap(p, { agent: WALLET, satoFeeBps: 15, satoFeeTier: "major", fetch: fakeFetch(BONK_SELL).fetch, rpc: fakeRpc(BONK_SELL).rpc, minGapMs: 0 }), re);
  await bad({ from: BONK, to: "USDC", amount: "1.000001" }, /not a .* amount: "1\.000001" \(a plain number with at most 5 decimals\)/); // BONK has 5
  await bad({ from: BONK, to: "USDC", amount: "0" }, /not a positive/);
  await bad({ from: BONK, to: "USDC", amount: "-1" }, /not a .* amount/);
  await bad({ from: BONK, to: "USDC", amount: "1e3" }, /not a .* amount/);
  await bad({ from: BONK, to: "USDC", amount: "184467440737095516160" }, /too large to count exactly/);
  assert.equal(S.tokenUnits("1.5", 5), 150000n);
  assert.equal(S.tokenUnits("3", 0), 3n);
  assert.throws(() => S.tokenUnits("3.1", 0), /at most 0 decimals/);
  const sell = await planFrom(BONK_SELL);
  assert.equal(sell.amount_in, "50000000000", "500,000 BONK at 5 decimals");
  assert.equal(sell.usd_estimate, Number(sell.quote.out_amount) / 1e6, "read off the USDC leg");
  const buy = await planFrom(BONK_BUY);
  assert.equal(buy.usd_estimate, 5);
  assert.equal((await planFrom(SOL_BONK)).usd_estimate, null, "no USDC leg: the caller prices it independently");
  assert.equal((await planFrom(BONK_SOL)).usd_estimate, null);
});

test("plan: Jupiter's price impact is passed through (as sent, and in basis points), never enforced; a missing one is null", async () => {
  const edit = (impact) => fakeFetch(BONK_SELL, { edit: (path, text) => (path.startsWith("/quote") ? JSON.stringify({ ...JSON.parse(text), priceImpactPct: impact }) : text) });
  const run = (impact) => S.planSolanaSwap(BONK_SELL.request, { agent: BONK_SELL.wallet, satoFeeBps: 15, satoFeeTier: "major", fetch: edit(impact).fetch, rpc: fakeRpc(BONK_SELL).rpc, minGapMs: 0, now: () => BONK_SELL.built_at });
  // Jupiter's priceImpactPct is a fraction: 0.0344 is 3.44% (measured on 2026-10-09).
  const big = await run("0.0344");
  assert.equal(big.quote.price_impact_pct, "0.0344");
  assert.equal(big.quote.price_impact_bps, 344);
  assert.match(big.disclosure.join("\n"), /Price impact: Jupiter estimates this swap moves the price by about 3\.44%/);
  // A 40% impact still plans and still verifies: it is shown, not limited (the caller decides).
  const huge = await run("0.4");
  assert.equal(huge.quote.price_impact_bps, 4000);
  assert.equal((await S.verifySolanaSwapPlan(huge, intentOf(BONK_SELL), verifyDeps(BONK_SELL))).ok, true);
  const none = await run(undefined);
  assert.equal(none.quote.price_impact_pct, null);
  assert.equal(none.quote.price_impact_bps, null);
  assert.doesNotMatch(none.disclosure.join("\n"), /Price impact/);
  const real = await planFrom(BONK_BUY);
  assert.equal(real.quote.price_impact_pct, JSON.parse(BONK_BUY.http[0].text).priceImpactPct, "the recorded value, as sent");
});

test("plan: a fee account other than the pinned one for the USDC or SOL side is refused, with a token on either side", async () => {
  const mk = (extra) => ({ agent: BONK_SELL.wallet, fetch: fakeFetch(BONK_SELL).fetch, rpc: fakeRpc(BONK_SELL).rpc, minGapMs: 0, satoFeeBps: 15, satoFeeTier: "major", ...extra });
  // Selling BONK for USDC: the USDC account is the pinned one; the wrapped-SOL account is not.
  await assert.rejects(S.planSolanaSwap(BONK_SELL.request, mk({ feeAccount: S.SATO_FEE_ACCOUNTS[WSOL] })), (e) => e instanceof Refused && rules(e)[0] === "solana_swap.fee_account_unpinned");
  const ok = await S.planSolanaSwap(BONK_SELL.request, mk({ feeAccount: S.SATO_FEE_ACCOUNTS[USDC_MINT] }));
  assert.equal(ok.fee.account, S.SATO_FEE_ACCOUNTS[USDC_MINT]);
});

// ----------------------------------------------------------------- verify: the recorded long-tail builds

test("verify: every recorded long-tail build passes, read as Jupiter's shared_accounts_route, with the fee on the USDC or SOL side", async () => {
  for (const fx of TAIL_FIXTURES) {
    const label = `${fx.request.from.slice(0, 4)} -> ${fx.request.to.slice(0, 4)}`;
    const plan = await planFrom(fx);
    const v = await S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx));
    assert.equal(v.ok, true, label);
    assert.equal(v.jupiter.instruction, "shared_accounts_route", label);
    assert.equal(v.jupiter.in_amount, plan.amount_in, label);
    assert.equal(v.jupiter.quoted_out, plan.quote.out_amount, label);
    assert.equal(v.jupiter.platform_fee_bps, 15);
    assert.equal(v.jupiter.enforced_min_out, plan.quote.min_out);
    assert.ok(BigInt(v.simulated.output_inflow) >= BigInt(plan.quote.min_out), label);
    assert.equal(v.simulated.fee_leg, plan.fee.leg);
    // The fee observed in the USDC or SOL account is within the disclosed share.
    assert.ok(BigInt(v.simulated.fee_observed_units) > 0n && BigInt(v.simulated.fee_observed_units) <= BigInt(v.simulated.fee_disclosed_max_units), label);
    if (plan.fee.leg === "input") assert.equal(v.simulated.fee_observed_units, ((BigInt(plan.amount_in) * 15n) / 10000n).toString(), "15 bps of the input");
    assert.equal(v.token.mint, plan.token.mint);
    assert.equal(v.token.program, plan.token.program);
    assert.ok(v.programs.every((p) => S.SWAP_PROGRAM_ALLOWLIST[p.id]), label);
  }
  // Two or more hops, through Jupiter's accounts: the agent holds no account for the middle tokens.
  assert.ok((await S.verifySolanaSwapPlan(await planFrom(WIF_BUY), intentOf(WIF_BUY), verifyDeps(WIF_BUY))).jupiter.route_steps >= 2);
  assert.ok((await S.verifySolanaSwapPlan(await planFrom(GOAT_SELL), intentOf(GOAT_SELL), verifyDeps(GOAT_SELL))).jupiter.route_steps >= 3);
});

test("verify: a Token-2022 buy creates the agent's account under Token-2022 (rent counted), and a transfer fee leaves the plan's minimum as the check", async () => {
  const plan = await planFrom(SI_BUY);
  const v = await S.verifySolanaSwapPlan(plan, intentOf(SI_BUY), verifyDeps(SI_BUY));
  assert.deepEqual(v.token.extensions, ["MetadataPointer", "TransferFeeConfig", "TokenMetadata"]);
  assert.equal(v.token.transfer_fee_bps, 100);
  assert.equal(v.token.program_name, "Token-2022");
  assert.ok(BigInt(v.simulated.created_token_rent_lamports) > 0n && BigInt(v.simulated.created_token_rent_lamports) < 3_000_000n, "the new Token-2022 account's rent");
  assert.equal(v.simulated.created_usdc_rent_lamports, "0");
  assert.ok(v.programs.some((p) => p.name === "Associated Token"));
  // The agent's net balance is what is held to the minimum: it may land under it by the 1% the mint itself declares, which the
  // owner is told, and by nothing more.
  assert.ok(!("findings" in v), "above the minimum there is nothing to say");
  const minOut = BigInt(plan.quote.min_out);
  const least = (minOut * 99n) / 100n;
  const landing = (units) => ({ editSim: (sim) => {
    const keys = [...compiledOf(plan.swap_transaction).staticAccounts, ...sim.loadedAddresses.writable, ...sim.loadedAddresses.readonly];
    const i = keys.indexOf(PLAN_TAIL_ATA.get(SI_BUY));
    const t = sim.postTokenBalances.find((b) => b.accountIndex === i);
    const before = BigInt(sim.preTokenBalances.find((b) => b.accountIndex === i)?.uiTokenAmount.amount ?? 0);
    t.uiTokenAmount.amount = (before + units).toString();
  } });
  for (const units of [minOut - 1n, least]) {
    const taxed = await S.verifySolanaSwapPlan(plan, intentOf(SI_BUY), verifyDeps(SI_BUY, landing(units)));
    assert.deepEqual(taxed.findings.map((f) => [f.approval_code, f.severity]), [["transfer_tax_upto_1pct", "info"]]);
    assert.match(taxed.findings[0].message, /^This token takes 1% of every transfer\. The simulation delivers .*, and you receive at least .*: the minimum of .* less that fee\.$/);
  }
  assert.deepEqual(await refusedBy(plan, SI_BUY, landing(least - 1n)), ["solana_swap.sim_output_inflow"], "a unit below the minimum less the declared fee is a worse price, not the fee");
  // A token that declares no fee has no such room.
  const bonk = await planFrom(BONK_BUY);
  assert.deepEqual(await refusedBy(bonk, BONK_BUY, { editSim: (sim) => {
    const keys = [...compiledOf(bonk.swap_transaction).staticAccounts, ...sim.loadedAddresses.writable, ...sim.loadedAddresses.readonly];
    const i = keys.indexOf(PLAN_TAIL_ATA.get(BONK_BUY));
    const before = BigInt(sim.preTokenBalances.find((b) => b.accountIndex === i)?.uiTokenAmount.amount ?? 0);
    sim.postTokenBalances.find((b) => b.accountIndex === i).uiTokenAmount.amount = (before + BigInt(bonk.quote.min_out) - 1n).toString();
  } }), ["solana_swap.sim_output_inflow"]);
});

const PLAN_TAIL_ATA = new Map();
for (const [fx, program] of [[BONK_BUY, TOKEN_PROGRAM_ADDRESS], [BONK_SELL, TOKEN_PROGRAM_ADDRESS], [SOL_BONK, TOKEN_PROGRAM_ADDRESS], [BONK_SOL, TOKEN_PROGRAM_ADDRESS], [SI_BUY, TOKEN_2022_PROGRAM], [SI_SELL, TOKEN_2022_PROGRAM]]) {
  const mint = [fx.request.from, fx.request.to].find((x) => x !== "USDC" && x !== "SOL");
  PLAN_TAIL_ATA.set(fx, (await findAssociatedTokenPda({ owner: address(fx.wallet), mint: address(mint), tokenProgram: address(program) }))[0]);
}

test("verify: the plan is checked against what the chain says about the mint, read again here", async () => {
  const plan = await planFrom(BONK_BUY);
  // The mint now carries an extension that stops a sale (the fake chain says so): the swap is refused though the transaction is untouched.
  const stuck = mintEntry({ program: TOKEN_2022_PROGRAM, extensions: [ext("NonTransferable")] });
  const deps = { rpc: fakeRpc(BONK_BUY, { accounts: { [BONK]: stuck } }).rpc, minGapMs: 0 };
  await assert.rejects(S.verifySolanaSwapPlan(plan, intentOf(BONK_BUY), deps), (e) => e instanceof Refused && rules(e).includes("solana_swap.token_extension_refused"));
  // A permanent delegate is an issuer power for the owner to confirm, not a refusal of its own (the program change is still caught).
  const delegated = mintEntry({ program: TOKEN_2022_PROGRAM, extensions: [ext("PermanentDelegate")] });
  await assert.rejects(S.verifySolanaSwapPlan(plan, intentOf(BONK_BUY), { rpc: fakeRpc(BONK_BUY, { accounts: { [BONK]: delegated } }).rpc, minGapMs: 0 }), (e) => e instanceof Refused && !rules(e).includes("solana_swap.token_extension_refused"));
  // A plan that describes the token differently from the chain (here: decimals) is refused.
  const lied = { ...plan, token: { ...plan.token, decimals: 9 } };
  assert.ok((await refusedBy(lied, BONK_BUY)).includes("solana_swap.intent"));
  // A token on both sides, and a USDC swap where the plan names a token that is not what was asked.
  const swapped = { ...plan, to: "SOL", mint_out: WSOL };
  assert.ok((await refusedBy(swapped, BONK_BUY)).includes("solana_swap.intent"));
  const intentTokens = { ...intentOf(BONK_BUY), from: BONK, to: SI };
  await assert.rejects(S.verifySolanaSwapPlan(plan, intentTokens, { rpc: fakeRpc(BONK_BUY, { accounts: { [SI]: fakeRpc(SI_BUY).rpc && mintEntry() } }).rpc }), (e) => e instanceof Refused && rules(e).includes("solana_swap.intent"));
});

test("verify: the fee is held to the USDC or SOL side whatever the plan says (an account for the token, the wrong side, or the wrong leg is refused)", async () => {
  const stranger = await randomAddress();
  const plan = await planFrom(BONK_SELL);
  const run = (fee) => refusedBy({ ...plan, fee: { ...plan.fee, ...fee } }, BONK_SELL);
  assert.ok((await run({ account: stranger })).includes("solana_swap.fee_account"));
  assert.ok((await run({ account: S.SATO_FEE_ACCOUNTS[WSOL] })).includes("solana_swap.fee_account"), "the wrapped-SOL account is not the one for a USDC payout");
  assert.ok((await run({ mint: BONK })).includes("solana_swap.fee_account"), "a fee in the token being sold");
  assert.ok((await run({ leg: "input" })).includes("solana_swap.fee_account"), "a sell's fee comes from the payout");
  const buy = await planFrom(BONK_BUY);
  assert.ok((await refusedBy({ ...buy, fee: { ...buy.fee, leg: "output" } }, BONK_BUY)).includes("solana_swap.fee_account"));
  assert.ok((await refusedBy({ ...buy, fee: { ...buy.fee, mint: BONK } }, BONK_BUY)).includes("solana_swap.fee_account"));
});

// ----------------------------------------------------------------- Jupiter's shared_accounts_route: decode

const ixData = (fx) => jupiterIxs(compiledOf(JSON.parse(fx.http.find((h) => h.url === "/swap").text).swapTransaction))[0].data;

test("decode: shared_accounts_route is the route's data with an id byte in front; the arguments are read where the route plan ends", () => {
  assert.equal(S.JUPITER_SHARED_ROUTE_DISCRIMINATOR, "c1209b3341d69c81");
  assert.equal(createHash("sha256").update("global:shared_accounts_route").digest().subarray(0, 8).toString("hex"), S.JUPITER_SHARED_ROUTE_DISCRIMINATOR, "Anchor's rule");
  for (const fx of TAIL_FIXTURES) {
    const data = ixData(fx);
    assert.equal(Buffer.from(data).subarray(0, 8).toString("hex"), S.JUPITER_SHARED_ROUTE_DISCRIMINATOR);
    const r = S.decodeJupiterRoute(data);
    assert.equal(r.instruction, "shared_accounts_route");
    assert.equal(r.id, data[8]);
    assert.ok(r.id >= 0 && r.id <= 255 && r.steps >= 1);
    const plan = JSON.parse(fx.http.find((h) => h.url.startsWith("/quote")).text);
    assert.equal(r.inAmount.toString(), plan.inAmount);
    assert.equal(r.quotedOut.toString(), plan.outAmount);
    assert.equal(r.slippageBps, fx.request.slippageBps);
    assert.equal(r.platformFeeBps, 15);
  }
  const honest = ixData(BONK_BUY);
  assert.throws(() => S.decodeJupiterRoute(Uint8Array.from([...honest, 0])), /extra or missing bytes/);
  assert.throws(() => S.decodeJupiterRoute(honest.subarray(0, honest.length - 1)), /extra or missing bytes|runs past/);
  assert.throws(() => S.decodeJupiterRoute(Uint8Array.from(honest.subarray(0, 13))), /too short/);
  // The id byte is not part of the route plan: a plan length read from the wrong place is refused, not misread.
  const shifted = Uint8Array.from([...honest.subarray(0, 8), ...honest.subarray(9)]); // the id byte removed, still the shared discriminator
  assert.throws(() => S.decodeJupiterRoute(shifted), /RouteLayout|extra or missing|runs past|claims more|newer|malformed|too short/);
  // A route (not shared) read with the id byte in the front of its plan is not accepted either.
  const asRoute = Uint8Array.from(honest); asRoute.set(Buffer.from(S.JUPITER_ROUTE_DISCRIMINATOR, "hex"), 0);
  assert.throws(() => S.decodeJupiterRoute(asRoute), /RouteLayout|extra or missing|runs past|claims more|newer|malformed|too short/);
  // The Swap variants of a shared route are found to their end like a route's.
  const { encode, byName } = idlWalker(JUP_IDL.types);
  const swapN = byName.Swap.type.variants.length;
  const tail = [...u64le(1_000_000), ...u64le(900_000), ...u16le(50), 15];
  for (let v = 0; v < swapN; v += 7) {
    const swapBytes = encode({ defined: { name: "Swap" } }, { optSome: true, variant: (name, n) => (name === "Swap" ? v : 0) });
    const d = Uint8Array.from([...Buffer.from(S.JUPITER_SHARED_ROUTE_DISCRIMINATOR, "hex"), 4, ...u32le(2), ...swapBytes, 100, 0, 1, 0, 100, 1, 2, ...tail]);
    const r = S.decodeJupiterRoute(d);
    assert.deepEqual([r.instruction, r.id, r.steps, r.inAmount, r.quotedOut, r.slippageBps, r.platformFeeBps], ["shared_accounts_route", 4, 2, 1_000_000n, 900_000n, 50, 15], `variant ${v}`);
  }
});

test("decode: the account indices the kit reads are the IDL's (names, order, optional ones) and the stored IDL has both forms", () => {
  assert.equal(JUP_IDL.instructions.shared_accounts_route, S.JUPITER_SHARED_ROUTE_DISCRIMINATOR);
  const names = JUP_IDL.shared_accounts_route.accounts.map((a) => a.name);
  const L = S.ROUTE_ACCOUNTS.shared_accounts_route;
  assert.equal(names[L.tokenProgram], "token_program");
  assert.equal(names[L.programAuthority], "program_authority");
  assert.equal(names[L.authority], "user_transfer_authority");
  assert.equal(JUP_IDL.shared_accounts_route.accounts[L.authority].signer, true);
  assert.equal(names[L.source], "source_token_account");
  assert.equal(names[L.programSource], "program_source_token_account");
  assert.equal(names[L.programDest], "program_destination_token_account");
  assert.equal(names[L.dest], "destination_token_account");
  assert.equal(names[L.sourceMint], "source_mint");
  assert.equal(names[L.destMint], "destination_mint");
  assert.equal(names[L.fee], "platform_fee_account");
  assert.equal(names[L.token2022Program], "token_2022_program");
  assert.equal(names[L.program], "program");
  assert.deepEqual(JUP_IDL.shared_accounts_route.accounts.filter((a) => a.optional).map((a) => a.name), ["platform_fee_account", "token_2022_program"]);
  assert.equal(names.length, L.min, "a shared route has this many accounts before the venues' own");
  assert.deepEqual(JUP_IDL.shared_accounts_route.args.map((a) => a.name), ["id", "route_plan", "in_amount", "quoted_out_amount", "slippage_bps", "platform_fee_bps"]);
  assert.deepEqual(JUP_IDL.shared_accounts_route.args.map((a) => a.type).filter((t) => typeof t === "string"), ["u8", "u64", "u64", "u16", "u8"]);
  const R = S.ROUTE_ACCOUNTS.route;
  const rnames = JUP_IDL.route.accounts.map((a) => a.name);
  assert.deepEqual([rnames[R.tokenProgram], rnames[R.authority], rnames[R.source], rnames[R.dest], rnames[R.destMint], rnames[R.fee], rnames[R.program]], ["token_program", "user_transfer_authority", "source_token_account".replace("source_token_account", "user_source_token_account"), "user_destination_token_account", "destination_mint", "platform_fee_account", "program"]);
  assert.ok(Object.isFrozen(S.ROUTE_ACCOUNTS) && Object.isFrozen(S.ROUTE_ACCOUNTS.route) && Object.isFrozen(S.ROUTE_ACCOUNTS.shared_accounts_route) && Object.isFrozen(S.ROUTE_ACCOUNTS.route_v2));
});

test("decode: the real builds' accounts are where the IDL says: program authority, its accounts, the agent's accounts, the fee account, the mints", async () => {
  const { getProgramDerivedAddress } = await import("@solana/kit");
  for (const fx of TAIL_FIXTURES) {
    const plan = await planFrom(fx);
    const swap = JSON.parse(fx.http.find((h) => h.url === "/swap").text).swapTransaction;
    const c = compiledOf(swap);
    const tx = getTransactionDecoder().decode(b64e.encode(swap));
    void tx;
    const alts = await fetchAddressesForLookupTables([...new Set((c.addressTableLookups ?? []).map((l) => l.lookupTableAddress))], fakeRpc(fx).rpc);
    const keys = [...c.staticAccounts, ...c.addressTableLookups.flatMap((l) => l.writableIndexes.map((i) => alts[l.lookupTableAddress][i])), ...c.addressTableLookups.flatMap((l) => l.readonlyIndexes.map((i) => alts[l.lookupTableAddress][i]))];
    const ixn = jupiterIxs(c)[0];
    const at = (i) => keys[ixn.accountIndices[i]];
    const L = S.ROUTE_ACCOUNTS.shared_accounts_route;
    const id = ixn.data[8];
    const [authority] = await getProgramDerivedAddress({ programAddress: address(S.JUPITER_PROGRAM), seeds: [new TextEncoder().encode("authority"), Uint8Array.of(id)] });
    assert.equal(at(L.programAuthority), authority, "PDA ['authority', [id]] of Jupiter's program");
    assert.equal(at(L.authority), fx.wallet);
    assert.equal(at(L.sourceMint), plan.mint_in);
    assert.equal(at(L.destMint), plan.mint_out);
    assert.equal(at(L.fee), plan.fee.account);
    assert.equal(at(L.program), S.JUPITER_PROGRAM);
    assert.equal(at(L.tokenProgram), TOKEN_PROGRAM_ADDRESS, "the classic Token program in slot 0, even for a Token-2022 mint");
    const prog = (mint) => (mint === SI ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM_ADDRESS);
    const ata = async (owner, mint) => (await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: address(prog(mint)) }))[0];
    assert.equal(at(L.source), await ata(fx.wallet, plan.mint_in), "the agent's own associated account for the input");
    assert.equal(at(L.dest), await ata(fx.wallet, plan.mint_out), "the agent's own associated account for the output");
    // The slots in the middle: the authority's own account, or (seen for a Token-2022 output) the agent's.
    assert.ok([await ata(authority, plan.mint_in), await ata(fx.wallet, plan.mint_in)].includes(at(L.programSource)));
    assert.ok([await ata(authority, plan.mint_out), await ata(fx.wallet, plan.mint_out)].includes(at(L.programDest)));
    assert.ok([S.JUPITER_PROGRAM, TOKEN_2022_PROGRAM].includes(at(L.token2022Program)));
  }
});

// ----------------------------------------------------------------- verify: tampering with a shared_accounts_route

test("verify refuses (shared route): in_amount, quoted_out, slippage and platform_fee_bps rewritten in Jupiter's instruction", async () => {
  for (const fx of [BONK_BUY, BONK_SELL, WIF_BUY]) {
    const plan = await planFrom(fx);
    const amount = BigInt(plan.amount_in);
    for (const inAmount of [1n, amount - 1n, amount + 1n]) {
      const got = await refusalsOf(withArgs(plan, { inAmount }), fx);
      assert.deepEqual(got.map((r) => r.rule), ["solana_swap.jupiter_amount_mismatch"], `${fx.request.to.slice(0, 4)} in_amount ${inAmount}`);
    }
    // The minimum output: quoted_out=1, slippage 10000, and both; an honest-looking copy of the tail appended after tampered ones.
    for (const a of [{ quotedOut: 1n }, { slippageBps: 10_000 }, { quotedOut: 1n, slippageBps: 10_000 }, { slippageBps: 0 }, { slippageBps: 51 }]) {
      assert.ok((await refusedBy(withArgs(plan, a), fx)).includes("solana_swap.min_out_not_enforced"), JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    }
    const trailing = withTx(plan, mutate(plan.swap_transaction, (c) => {
      const jix = jupiterIxs(c)[0];
      const honestTail = Buffer.from(jix.data).subarray(jix.data.length - ARGS);
      writeArgs(jix, { quotedOut: 1n, slippageBps: 10_000 });
      jix.data = new Uint8Array(Buffer.concat([Buffer.from(jix.data), honestTail]));
    }));
    assert.deepEqual(await refusedBy(trailing, fx), ["solana_swap.jupiter_instruction_unrecognized"]);
    // The fee: a different rate, none, and a higher one.
    for (const feeBps of [0, 14, 16, 255]) {
      assert.ok((await refusedBy(withArgs(plan, { feeBps }), fx)).includes("solana_swap.fee_not_as_disclosed"), `fee ${feeBps}`);
    }
  }
});

test("verify refuses (shared route): the fee, the destination, the source and the authority pointed at accounts that are not the agent's or Sato's", async () => {
  const stranger = await randomAddress();
  const L = S.ROUTE_ACCOUNTS.shared_accounts_route;
  for (const fx of [BONK_BUY, BONK_SELL, SI_BUY, SI_SELL]) {
    const plan = await planFrom(fx);
    const tag = `${fx.request.from.slice(0, 4)} -> ${fx.request.to.slice(0, 4)}`;
    const want = {
      [L.fee]: "solana_swap.fee_not_as_disclosed",
      [L.dest]: "solana_swap.recipient_not_agent",
      [L.source]: "solana_swap.jupiter_source_not_agent",
      [L.authority]: "solana_swap.jupiter_authority_not_agent",
      [L.programAuthority]: "solana_swap.jupiter_account_mismatch",
      [L.programSource]: "solana_swap.jupiter_account_mismatch",
      [L.programDest]: "solana_swap.jupiter_account_mismatch",
      [L.sourceMint]: "solana_swap.jupiter_account_mismatch",
      [L.destMint]: "solana_swap.jupiter_account_mismatch",
      [L.program]: "solana_swap.jupiter_account_mismatch",
      [L.tokenProgram]: "solana_swap.jupiter_account_mismatch",
      [L.token2022Program]: "solana_swap.jupiter_account_mismatch",
    };
    for (const [slot, rule] of Object.entries(want)) {
      const got = await refusedBy(withAccount(plan, Number(slot), stranger), fx);
      assert.ok(got.includes(rule), `${tag}: slot ${slot} -> ${rule}, got ${got.join()}`);
    }
    // The authority's id: a different id byte names a different program authority than the accounts do.
    const otherId = withTx(plan, mutate(plan.swap_transaction, (c) => {
      const jix = jupiterIxs(c)[0];
      const d = Buffer.from(jix.data); d[8] = (d[8] + 1) % 256; jix.data = new Uint8Array(d);
    }));
    assert.deepEqual(await refusedBy(otherId, fx), ["solana_swap.jupiter_account_mismatch"], tag);
  }
  // The agent's own destination and source swapped for one another's mint, or the agent's USDC account for the token's.
  const buy = await planFrom(BONK_BUY);
  const bonkAta = (await findAssociatedTokenPda({ owner: address(BONK_BUY.wallet), mint: address(BONK), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
  assert.ok((await refusedBy(withAccount(buy, L.source, bonkAta), BONK_BUY)).includes("solana_swap.jupiter_source_not_agent"), "the input taken from the account of the token being bought");
});

test("verify refuses (shared route): a shared route in a USDC <-> SOL swap, and the other Jupiter forms everywhere", async () => {
  // USDC <-> SOL keeps the direct, non-shared route: the shared form is refused by name there.
  const plan = await planFrom(USDC_SOL);
  const disc = (hex) => mutate(plan.swap_transaction, (c) => {
    const d = Buffer.from(jupiterIxs(c)[0].data);
    Buffer.from(hex, "hex").copy(d, 0);
    jupiterIxs(c)[0].data = new Uint8Array(d);
  });
  const got = await refusalsOf(withTx(plan, disc(S.JUPITER_SHARED_ROUTE_DISCRIMINATOR)), USDC_SOL);
  assert.deepEqual(got.map((r) => r.rule), ["solana_swap.jupiter_instruction_unrecognized"]);
  assert.match(got[0].message, /Jupiter's shared_accounts_route, which this kit does not read or allow/);
  // With a token, every other form is still refused by name.
  const tail = await planFrom(BONK_BUY);
  const tdisc = (hex) => withTx(tail, mutate(tail.swap_transaction, (c) => {
    const d = Buffer.from(jupiterIxs(c)[0].data);
    Buffer.from(hex, "hex").copy(d, 0);
    jupiterIxs(c)[0].data = new Uint8Array(d);
  }));
  for (const [hex, name] of Object.entries(S.JUPITER_INSTRUCTION_NAMES)) {
    if (name === "route" || name === "shared_accounts_route") continue;
    const r = await refusalsOf(tdisc(hex), BONK_BUY);
    assert.deepEqual(r.map((x) => x.rule), ["solana_swap.jupiter_instruction_unrecognized"], name);
    assert.match(r[0].message, new RegExp(`is Jupiter's ${name}, which this kit does not read or allow`));
  }
  // A second Jupiter instruction beside a shared route is refused as a count (and the extra one by name).
  const two = withTx(tail, mutate(tail.swap_transaction, (c) => {
    const jix = jupiterIxs(c)[0];
    c.instructions.splice(c.instructions.indexOf(jix) + 1, 0, { ...jix, accountIndices: [...jix.accountIndices], data: new Uint8Array(jix.data) });
  }));
  assert.deepEqual(await refusedBy(two, BONK_BUY), ["solana_swap.jupiter_route_count"]);
  // Too few accounts for a shared route.
  const short = withTx(tail, mutate(tail.swap_transaction, (c) => { jupiterIxs(c)[0].accountIndices = jupiterIxs(c)[0].accountIndices.slice(0, 11); }));
  assert.deepEqual(await refusedBy(short, BONK_BUY), ["solana_swap.jupiter_instruction_unrecognized"]);
});

// ----------------------------------------------------------------- the agent's account for the token: creation, balance, post-state

/** Decode and inspect a recorded build (lookup tables from the fixture), as verify does before the simulation. */
async function inspectFixture(fx, { tx, tail, feeBps = 15 } = {}) {
  const plan = await planFrom(fx);
  const swap = tx ?? plan.swap_transaction;
  const rpc = fakeRpc(fx).rpc;
  const tables = [...new Set((compiledOf(swap).addressTableLookups ?? []).map((l) => l.lookupTableAddress))];
  const alts = tables.length ? await fetchAddressesForLookupTables(tables, rpc) : {};
  const t = tail ?? (await S.resolveSolanaToken(plan.token.mint, { rpc }));
  return S.inspectSolanaSwapTransaction(swap, { agent: fx.wallet, mintIn: plan.mint_in, mintOut: plan.mint_out, amountIn: BigInt(plan.amount_in), feeAccount: feeBps ? plan.fee.account : null, feeBps, slippageBps: fx.request.slippageBps, minOut: BigInt(plan.quote.min_out), tail: { mint: t.mint, program: t.program } }, alts);
}
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const ataIxs = (c) => c.instructions.filter((i) => c.staticAccounts[i.programAddressIndex] === ATA_PROGRAM);
/** Point one account slot of the first instruction of a program at another address (added as a read-only key). */
function rewire(tx64, programId, slot, addr, which = 0) {
  return mutate(tx64, (c) => {
    const old = c.staticAccounts.length;
    c.staticAccounts.push(addr);
    c.header.numReadonlyNonSignerAccounts += 1;
    for (const i of c.instructions) {
      if (i.accountIndices) i.accountIndices = i.accountIndices.map((x) => (x >= old ? x + 1 : x));
      if (i.programAddressIndex >= old) i.programAddressIndex += 1;
    }
    c.instructions.filter((i) => c.staticAccounts[i.programAddressIndex] === programId)[which].accountIndices[slot] = old;
  });
}

test("accounts: a brand-new agent's real builds (BONK buy and sell) inspect cleanly, and the buy creates exactly one account: the agent's own for BONK", async () => {
  const buy = await inspectFixture(FRESH_BUY);
  assert.deepEqual(buy.refusals, []);
  const bonkAta = (await findAssociatedTokenPda({ owner: address(FRESH_BUY.wallet), mint: address(BONK), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
  assert.deepEqual(buy.facts.created_atas, [bonkAta]);
  assert.equal(buy.facts.route.instruction, "shared_accounts_route");
  assert.ok(buy.facts.route.steps >= 2);
  const sell = await inspectFixture(FRESH_SELL);
  assert.deepEqual(sell.refusals, []);
  assert.equal(sell.facts.created_atas.length, 1, "the wrapped-SOL account for the payout");
  // The creation in the buy is idempotent, under the Token program, payer and owner the agent.
  const c = compiledOf(FRESH_BUY.http.find((h) => h.url === "/swap").text && JSON.parse(FRESH_BUY.http.find((h) => h.url === "/swap").text).swapTransaction);
  const create = ataIxs(c);
  assert.equal(create.length, 1);
  assert.deepEqual(Array.from(create[0].data), [1]);
});

test("accounts: the creation is only the agent's own account, idempotent, for the swapped token, once; anything else about it is refused", async () => {
  const stranger = await randomAddress();
  const swap = JSON.parse(FRESH_BUY.http.find((h) => h.url === "/swap").text).swapTransaction;
  const bad = async (tx, re) => {
    const r = await inspectFixture(FRESH_BUY, { tx });
    assert.ok(r.refusals.some((x) => x.rule === "solana_swap.ata_instruction" && re.test(x.message)), `${re}: ${r.refusals.map((x) => x.rule + " " + x.message).join(" | ")}`);
  };
  await bad(rewire(swap, ATA_PROGRAM, 2, stranger), /not exactly the agent's own idempotent account/); // an account for someone else
  await bad(rewire(swap, ATA_PROGRAM, 1, stranger), /not exactly the agent's own idempotent account/); // not the derived address
  await bad(rewire(swap, ATA_PROGRAM, 0, stranger), /not exactly the agent's own idempotent account/); // someone else pays
  await bad(rewire(swap, ATA_PROGRAM, 5, TOKEN_2022_PROGRAM), /not exactly the agent's own idempotent account/); // BONK is a classic mint
  await bad(rewire(swap, ATA_PROGRAM, 3, stranger), /neither|not the agent's own USDC, wrapped-SOL or swapped-token account/); // a mint that is not the swapped one
  await bad(mutate(swap, (c) => { const d = ataIxs(c)[0]; d.data = new Uint8Array([0]); }), /not exactly the agent's own idempotent account/); // plain create, not idempotent
  await bad(mutate(swap, (c) => { const d = ataIxs(c)[0]; d.data = new Uint8Array([2]); }), /Associated Token instruction this kit does not allow/);
  // A second creation of the same account.
  await bad(mutate(swap, (c) => { const d = ataIxs(c)[0]; c.instructions.splice(c.instructions.indexOf(d) + 1, 0, { ...d, accountIndices: [...d.accountIndices], data: new Uint8Array(d.data) }); }), /a second time/);
  // The Token-2022 buy (recorded, funded): the creation is under Token-2022, and the same changes are refused there.
  const siPlan = await planFrom(SI_BUY);
  const siTx = (fn) => withTx(siPlan, fn(siPlan.swap_transaction));
  assert.equal(ataIxs(compiledOf(siPlan.swap_transaction)).length, 1, "the recorded Token-2022 buy creates the agent's account");
  assert.deepEqual(await refusedBy(siTx((t) => rewire(t, ATA_PROGRAM, 5, TOKEN_PROGRAM_ADDRESS)), SI_BUY), ["solana_swap.ata_instruction"], "a Token-2022 mint's account made under the classic Token program");
  assert.deepEqual(await refusedBy(siTx((t) => rewire(t, ATA_PROGRAM, 2, stranger)), SI_BUY), ["solana_swap.ata_instruction"]);
});

test("accounts: the same creation rules on a plain `route` with a token, built by hand (classic and Token-2022 mints)", async () => {
  const agent = (await generateKeyPairSigner()).address;
  const SYS = "11111111111111111111111111111111";
  for (const program of [TOKEN_PROGRAM_ADDRESS, TOKEN_2022_PROGRAM]) {
    const mint = await randomAddress();
    const usdcAta = (await findAssociatedTokenPda({ owner: address(agent), mint: address(USDC_MINT), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
    const tokenAta = (await findAssociatedTokenPda({ owner: address(agent), mint: address(mint), tokenProgram: program }))[0];
    const create = (a, m, kind = 1, prog = program) => ix(ATA_PROGRAM, [[agent, WS], [a, W], [agent, R], [m, R], [SYS, R], [prog, R]], [kind]);
    const route = ix(S.JUPITER_PROGRAM, [[TOKEN_PROGRAM_ADDRESS, R], [agent, WS], [usdcAta, W], [tokenAta, W], [S.JUPITER_PROGRAM, R], [mint, R], [S.JUPITER_PROGRAM, R], [EVENT_AUTHORITY, R], [S.JUPITER_PROGRAM, R]], routeData({ inAmount: 5_000_000n, quotedOut: 900n, slippageBps: 50 }));
    const opts = { agent, mintIn: USDC_MINT, mintOut: mint, amountIn: 5_000_000n, feeAccount: null, feeBps: 0, slippageBps: 50, minOut: 895n, tail: { mint, program } };
    const budget = ix("ComputeBudget111111111111111111111111111111", [], [2, 160, 134, 1, 0]);
    const good = await S.inspectSolanaSwapTransaction(await synthetic(agent, [budget, create(tokenAta, mint), route]), opts, {});
    assert.deepEqual(good.refusals, [], program);
    assert.deepEqual(good.facts.created_atas, [tokenAta]);
    const check = async (instrs, o = opts, re = /ata_instruction/) => {
      const r = await S.inspectSolanaSwapTransaction(await synthetic(agent, instrs), o, {});
      assert.ok(r.refusals.some((x) => re.test(x.rule)), `${program} ${r.refusals.map((x) => x.rule)}`);
    };
    await check([budget, create(tokenAta, mint), create(tokenAta, mint), route]); // twice
    await check([budget, create(tokenAta, mint, 0), route]); // not idempotent
    await check([budget, create(tokenAta, mint, 1, program === TOKEN_PROGRAM_ADDRESS ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM_ADDRESS), route]); // the other token program
    await check([budget, create(usdcAta, mint), route]); // the USDC account's address for the token
    const other = await randomAddress();
    await check([budget, create((await findAssociatedTokenPda({ owner: address(agent), mint: address(other), tokenProgram: program }))[0], other), route]); // some other mint
    // A token swap without `tail` given: the same creation is refused (the kit does not guess which mint is the token).
    await check([budget, create(tokenAta, mint), route], { ...opts, tail: undefined });
    // A shared route is refused when there is no token, and a plain route with a token passes.
    assert.ok((await S.inspectSolanaSwapTransaction(await synthetic(agent, [budget, route]), opts, {})).refusals.length === 0);
  }
  // `tail` that is neither side is bad input.
  await assert.rejects(S.inspectSolanaSwapTransaction(await synthetic(agent, []), { agent, mintIn: USDC_MINT, mintOut: WSOL, amountIn: 1n, feeAccount: null, feeBps: 0, slippageBps: 50, minOut: 1n, tail: { mint: BONK, program: TOKEN_PROGRAM_ADDRESS } }, {}), /tail is neither side/);
});

test("accounts: after the swap the agent's account for the token is held to the same rules as its USDC account (owner, delegate, close authority, program)", async () => {
  const stranger = await randomAddress();
  for (const [fx, program] of [[BONK_BUY, TOKEN_PROGRAM_ADDRESS], [BONK_SELL, TOKEN_PROGRAM_ADDRESS], [SI_BUY, TOKEN_2022_PROGRAM], [SI_SELL, TOKEN_2022_PROGRAM]]) {
    const tag = fx.request.to.slice(0, 4) + "/" + fx.request.from.slice(0, 4);
    const plan = await planFrom(fx);
    const mint = plan.token.mint;
    const edit = (fn) => refusalsOf(plan, fx, { editSim: (v) => { v.accounts[SIM_TAIL] = fn(v.accounts[SIM_TAIL]); } });
    const mk = (o) => (entry) => ({ ...tokenAccountEntry({ mint, owner: fx.wallet, program, ...o }), lamports: entry.lamports });
    // As recorded it passes (and the account really is there).
    assert.ok(S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx)), tag);
    const recorded = JSON.parse(JSON.stringify(fx.rpc.find((c) => c.method === "simulateTransaction").result.value.accounts[SIM_TAIL]));
    assert.equal(recorded.owner, program, `${tag}: the account is owned by the mint's program`);
    for (const [name, o, re] of [
      ["a delegate", { delegate: stranger }, /would have a delegate/],
      ["a different owner", { owner: stranger }, /would be owned by/],
      ["a close authority", { closeAuthority: stranger }, /would have a close authority/],
      ["a different mint", { mint: USDC_MINT }, /would hold a different token/],
    ]) {
      const got = await edit(mk(o));
      assert.deepEqual([...new Set(got.map((r) => r.rule))], ["solana_swap.account_authority_changed"], `${tag}: ${name}`);
      assert.match(got[0].message, re);
      assert.match(got[0].message, /the agent's .* account/);
    }
    // The wrong token program for the mint: refused as not a plain account of it.
    const otherProgram = program === TOKEN_PROGRAM_ADDRESS ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM_ADDRESS;
    const got = await edit((entry) => ({ ...tokenAccountEntry({ mint, owner: fx.wallet, program: otherProgram }), lamports: entry.lamports }));
    assert.deepEqual(got.map((r) => r.rule), ["solana_swap.account_authority_changed"]);
    assert.match(got[0].message, new RegExp(`would not be a plain ${program === TOKEN_PROGRAM_ADDRESS ? "Token" : "Token-2022"} account`));
  }
  // A Token-2022 account with extensions (account-type byte 2 after the 165 bytes) is plain; a wrong type byte or an odd size is not.
  const plan = await planFrom(SI_BUY);
  const withExt = (type, size = 182) => (entry) => {
    const e = tokenAccountEntry({ mint: SI, owner: SI_BUY.wallet, program: TOKEN_2022_PROGRAM });
    const raw = Buffer.concat([Buffer.from(e.data[0], "base64"), Buffer.alloc(size - 165)]);
    raw[165] = type;
    return { ...e, data: [raw.toString("base64"), "base64"], lamports: entry.lamports, space: String(size) };
  };
  assert.equal((await refusalsOfOk(plan, SI_BUY, withExt(2))).ok, true);
  assert.equal((await refusedByEdit(plan, SI_BUY, withExt(1))).length, 1);
  const tiny = (entry) => { const e = withExt(2)(entry); const raw = Buffer.from(e.data[0], "base64").subarray(0, 100); return { ...e, data: [raw.toString("base64"), "base64"] }; };
  assert.equal((await refusedByEdit(plan, SI_BUY, tiny)).length, 1);
});
async function refusalsOfOk(plan, fx, fn) {
  return S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx, { editSim: (v) => { v.accounts[SIM_TAIL] = fn(v.accounts[SIM_TAIL]); } }));
}
async function refusedByEdit(plan, fx, fn) {
  try {
    await refusalsOfOk(plan, fx, fn);
  } catch (err) {
    assert.ok(err instanceof Refused, err.stack);
    return err.refusals;
  }
  assert.fail("expected a refusal");
}

test("balanceDeltas: the token being swapped is counted on its own (buy and sell), its new account's rent separately, and it is not an 'other' asset", () => {
  const agent = "Agent1111111111111111111111111111111111111";
  const T = "TokenMint1111111111111111111111111111111111";
  const tok = (accountIndex, mint, amount, owner = agent) => ({ accountIndex, mint, owner, uiTokenAmount: { amount: String(amount) } });
  // Buy: USDC out, the token in to a new account (keys: 0 agent, 1 USDC account, 2 token account created here).
  const buy = S.balanceDeltas({
    keys: [agent, "u", "t"],
    preBalances: [10_000_000_000, 2_039_280, 0],
    postBalances: [10_000_000_000 - 5_000 - 2_074_080, 2_039_280, 2_074_080],
    preTokenBalances: [tok(1, USDC_MINT, 5_000_000)],
    postTokenBalances: [tok(1, USDC_MINT, 0), tok(2, T, 123_456)],
  }, agent, T);
  assert.deepEqual([buy.usdc.delta, buy.tail.delta, buy.tail.pre, buy.tail.post], [-5_000_000n, 123_456n, 0n, 123_456n]);
  assert.equal(buy.created_tail_rent, 2_074_080n);
  assert.equal(buy.created_usdc_rent, 0n);
  assert.deepEqual(buy.others, [], "the token is not an other asset");
  assert.equal(buy.sol.delta, -5_000n - 2_074_080n, "the fee and the new account's rent");
  // Sell: the token out (existing account), USDC in.
  const sell = S.balanceDeltas({
    keys: [agent, "u", "t"],
    preBalances: [10_000_000_000, 2_039_280, 2_039_280],
    postBalances: [10_000_000_000 - 5_000, 2_039_280, 2_039_280],
    preTokenBalances: [tok(1, USDC_MINT, 0), tok(2, T, 900)],
    postTokenBalances: [tok(1, USDC_MINT, 77), tok(2, T, 400)],
  }, agent, T);
  assert.deepEqual([sell.tail.delta, sell.usdc.delta, sell.created_tail_rent], [-500n, 77n, 0n]);
  // Without naming the token, it is an 'other' asset like any (the form every existing caller uses).
  const plain = S.balanceDeltas({ keys: [agent, "u", "t"], preBalances: [1, 1, 1], postBalances: [1, 1, 1], preTokenBalances: [tok(2, T, 900)], postTokenBalances: [tok(2, T, 400)] }, agent);
  assert.equal(plain.tail, null);
  assert.deepEqual(plain.others, [{ mint: T, delta: -500n }]);
  // Other agents' accounts of the token do not count as the agent's.
  const theirs = S.balanceDeltas({ keys: [agent, "x"], preBalances: [1, 1], postBalances: [1, 1], preTokenBalances: [tok(1, T, 10, "Stranger")], postTokenBalances: [tok(1, T, 0, "Stranger")] }, agent, T);
  assert.equal(theirs.tail.delta, 0n);
});

// ----------------------------------------------------------------- verify: the simulation, with a token

test("verify refuses on the simulation (token): too little of the token comes back, too much of it leaves, SOL leaves beyond fees and rent", async () => {
  const keysOf = (plan, v) => [...compiledOf(plan.swap_transaction).staticAccounts, ...v.loadedAddresses.writable, ...v.loadedAddresses.readonly];
  const tailRows = (plan, fx, v) => {
    const i = keysOf(plan, v).indexOf(PLAN_TAIL_ATA.get(fx));
    assert.ok(i > 0, "the agent's token account is in the transaction");
    return { post: v.postTokenBalances.find((b) => b.accountIndex === i), pre: v.preTokenBalances.find((b) => b.accountIndex === i) };
  };
  // Buy: the token's balance rises by less than the minimum.
  const buy = await planFrom(BONK_BUY);
  const less = await refusedBy(buy, BONK_BUY, { editSim: (v) => { const { post, pre } = tailRows(buy, BONK_BUY, v); post.uiTokenAmount.amount = (BigInt(pre.uiTokenAmount.amount) + 1n).toString(); } });
  assert.deepEqual(less, ["solana_swap.sim_output_inflow"]);
  // Sell: more of the token leaves than was swapped.
  const sell = await planFrom(BONK_SELL);
  const more = await refusedBy(sell, BONK_SELL, { editSim: (v) => { const { post } = tailRows(sell, BONK_SELL, v); post.uiTokenAmount.amount = (BigInt(post.uiTokenAmount.amount) - 1n).toString(); } });
  assert.deepEqual(more, ["solana_swap.sim_input_outflow"]);
  // A buy that costs SOL beyond the network fee and the rent of an account.
  const drained = await refusedBy(buy, BONK_BUY, { editSim: shiftAgentLamports(-3_000_000_000) });
  assert.deepEqual(drained, ["solana_swap.sim_input_outflow"]);
  // The token's tokens are only that: another mint draining is still caught as an 'other' asset.
  const otherMint = await randomAddress();
  const drain = await refusedBy(buy, BONK_BUY, { editSim: (v) => {
    v.preTokenBalances.push({ accountIndex: 1, mint: otherMint, owner: WALLET, uiTokenAmount: { amount: "50" } });
    v.postTokenBalances.push({ accountIndex: 1, mint: otherMint, owner: WALLET, uiTokenAmount: { amount: "0" } });
  } });
  assert.deepEqual(drain, ["solana_swap.sim_other_asset"]);
});

// ----------------------------------------------------------------- verify: what a swap may cost the agent, for every kind of pair

/** Every kind of pair, as recorded, and the two kinds of sale in the plain form too. */
const PAIRS = [
  ["USDC for SOL", USDC_SOL], ["SOL for USDC", SOL_USDC],
  ["USDC for a token", BONK_BUY], ["SOL for a token", SOL_BONK],
  ["a token for USDC", BONK_SELL], ["a token for SOL", BONK_SOL],
  ["a token for USDC, plain", BONK_SELL, true], ["a token for SOL, plain", BONK_SOL, true],
];
const pairPlan = (fx, plain) => planFrom(fx, plain ? { fetch: sharedNeverBuilds(fx).fetch } : {});
const amountOf = (row) => BigInt(row.uiTokenAmount.amount);
const setAmount = (row, n) => {
  row.uiTokenAmount.amount = n.toString();
};
/** One more token account in the simulation, at a place no token account or wallet has. A side left out: the agent's account does not exist then. */
function tokenAccountInSim(v, { mint, pre = null, post = null, program = TOKEN_PROGRAM_ADDRESS }) {
  const used = new Set([0, ...v.preTokenBalances, ...v.postTokenBalances].map((b) => b.accountIndex ?? 0));
  const i = v.preBalances.findLastIndex((_n, k) => !used.has(k));
  assert.ok(i > 0, "a free place in the transaction");
  const row = ({ amount = 0n, owner = WALLET }) => ({ accountIndex: i, mint, owner, programId: program, uiTokenAmount: { amount: String(amount), decimals: 6 } });
  if (pre) v.preTokenBalances.push(row(pre));
  if (post) v.postTokenBalances.push(row(post));
  v.preBalances[i] = String(pre ? pre.lamports ?? 2_039_280 : 0);
  v.postBalances[i] = String(post ? post.lamports ?? 2_039_280 : 0);
}
/** The agent's own balance of a mint falls by `n`: in the account the recording shows, or in one of its accounts added to it. */
function takeToken(v, mint, n, owner = WALLET) {
  const row = v.postTokenBalances.find((b) => b.mint === mint && b.owner === owner);
  if (row) return setAmount(row, amountOf(row) - n);
  tokenAccountInSim(v, { mint, pre: { amount: 50_000_000n }, post: { amount: 50_000_000n - n } });
}
/** The other side pays this much more than recorded, so a small loss cannot show up as "below the minimum". */
const payMoreSol = (v) => shiftAgentLamports(50_000_000n)(v);
const TAKEN = "solana_swap.sim_other_asset";
const TOO_MUCH = "solana_swap.sim_input_outflow";
const TOO_LITTLE = "solana_swap.sim_output_inflow";
/** The rules a plan is refused by with this simulation; none when it passes. */
const rulesOn = async (plan, fx, o) => {
  try {
    await S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx, o));
  } catch (err) {
    failOnHookThrow();
    assert.ok(err instanceof Refused, `expected Refused, got: ${err.stack}`);
    return rules(err);
  }
  return [];
};
/** One loss, on every pair: each must be refused by exactly the rule named, and by nothing when the simulation is as recorded. */
const onEveryPair = async (loss, rulesFor, editFor) => {
  const got = {};
  const want = {};
  for (const [name, fx, plain] of PAIRS) {
    const plan = await pairPlan(fx, plain);
    if (plain) assert.equal(plan.build, "plain", name);
    assert.deepEqual(await rulesOn(plan, fx), [], `${name}: passes as recorded`);
    got[name] = await rulesOn(plan, fx, { editSim: (v) => editFor(v, fx) });
    want[name] = rulesFor(fx);
  }
  assert.deepEqual(got, want, loss);
};
const from = (fx, mint) => fx.request.from === mint || (mint === USDC_MINT && fx.request.from === "USDC") || (mint === WSOL && fx.request.from === "SOL");
const to = (fx, mint) => fx.request.to === mint || (mint === USDC_MINT && fx.request.to === "USDC") || (mint === WSOL && fx.request.to === "SOL");
/** A sale's fee is a share of what the agent received, so a loss of what it was paid in shows there too. */
const tooLittle = (fx) => [TOO_LITTLE, ...(from(fx, BONK) ? ["solana_swap.fee_account"] : [])];
const solRule = (fx) => (to(fx, WSOL) ? tooLittle(fx) : [TOO_MUCH]);
const sideRule = (fx, mint, otherwise) => (from(fx, mint) ? [TOO_MUCH] : to(fx, mint) ? tooLittle(fx) : [otherwise]);

test("verify: a swap between SOL and a token that takes the agent's USDC is refused as another asset (a sale in both forms, and a purchase)", async () => {
  for (const [fx, plain] of [[BONK_SOL, false], [BONK_SOL, true], [SOL_BONK, false]]) {
    const plan = await pairPlan(fx, plain);
    const name = `${fx.request.from.slice(0, 4)} for ${fx.request.to.slice(0, 4)}${plain ? ", plain" : ""}`;
    const usdc = (pre, post) => ({ editSim: (v) => tokenAccountInSim(v, { mint: USDC_MINT, pre: { amount: pre }, post: { amount: post } }) });
    const got = await refusalsOf(plan, fx, usdc(5_000_000n, 4_000_000n));
    assert.deepEqual(got.map((r) => r.rule), [TAKEN], name);
    assert.match(got[0].message, /reduce the agent's balance of USDC by 1000000/, name);
    assert.deepEqual(await refusedBy(plan, fx, usdc(5_000_000n, 4_999_999n)), [TAKEN], `${name}: one unit is enough`);
    // USDC that stays, or a little that a route through USDC leaves behind, is no loss.
    assert.deepEqual(await rulesOn(plan, fx, usdc(5_000_000n, 5_000_000n)), [], name);
    assert.deepEqual(await rulesOn(plan, fx, usdc(5_000_000n, 5_000_003n)), [], name);
  }
});

test("verify: two real plain builds (WIF for USDC through SOL, JTO for SOL through USDC) pass every check, and stop when the account of the hop loses something", async () => {
  // Built by Jupiter and simulated on mainnet on 2026-12-27, unsigned (record.mjs). The converted builds above have no hop in the agent's
  // own accounts; these do. The first wallet had no wrapped SOL account: the build opens one for the hop and closes it.
  for (const [name, mints] of [["wif-to-usdc-plain", [WIF, WSOL, USDC_MINT]], ["jto-to-sol-plain", ["jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", USDC_MINT, WSOL]]]) {
    const fx = fixture(name);
    const quote = JSON.parse(fx.http.find((h) => h.url.startsWith("/quote")).text);
    assert.deepEqual(quote.routePlan.map((r) => [r.swapInfo.inputMint, r.swapInfo.outputMint]), [[mints[0], mints[1]], [mints[1], mints[2]]], `${name}: two steps, one after the other`);
    assert.equal(fx.http.find((h) => h.url.startsWith("/swap")).body.useSharedAccounts, false);
    const plan = await planFrom(fx, { routeMemory: { plain: { code: "solana_swap.no_buildable_route", what: "x" } } });
    assert.equal(plan.build, "plain");
    const ok = await S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx));
    assert.ok(BigInt(ok.simulated.output_inflow) >= BigInt(plan.quote.min_out));
    if (mints[2] === WSOL) {
      // The hop's account is the agent's own USDC: as much goes in as comes out, and one unit less is a loss.
      assert.deepEqual(await refusedBy(plan, fx, { editSim: (v) => takeToken(v, USDC_MINT, 1n, fx.wallet) }), ["solana_swap.sim_other_asset"], name);
    } else {
      assert.deepEqual(await refusedBy(plan, fx, { editSim: shiftAgentLamports(-20_000_000n) }), ["solana_swap.sim_input_outflow"], name);
    }
    assert.deepEqual(await refusedBy(plan, fx, { editSim: (v) => takeToken(v, mints[0], 1n, fx.wallet) }), ["solana_swap.sim_input_outflow"], `${name}: more of the token than was asked`);
  }
});

test("verify: on every kind of pair, a loss of the agent's USDC, SOL, wrapped SOL, the token or any other token is refused", async () => {
  await onEveryPair("USDC", (fx) => sideRule(fx, USDC_MINT, TAKEN), (v) => takeToken(v, USDC_MINT, 40_000_000n));
  // SOL and wrapped SOL are one balance to the kit: out of the wallet, or out of a wrapped-SOL account of the agent's.
  await onEveryPair("SOL", solRule, (v) => shiftAgentLamports(-5_000_000_000n)(v));
  await onEveryPair("wrapped SOL", solRule, (v) => tokenAccountInSim(v, { mint: WSOL, pre: { amount: 5_000_000_000n, lamports: 5_002_039_280 }, post: { amount: 0n } }));
  await onEveryPair("a wrapped-SOL account given away", solRule, (v) => tokenAccountInSim(v, { mint: WSOL, pre: { amount: 5_000_000_000n, lamports: 5_002_039_280 }, post: { amount: 5_000_000_000n, lamports: 5_002_039_280, owner: S.JUPITER_PROGRAM } }));
  // The token swapped; on USDC and SOL it is a token like any other.
  await onEveryPair("the token", (fx) => sideRule(fx, BONK, TAKEN), (v, fx) => takeToken(v, BONK, to(fx, BONK) ? 1_000_000_000_000n : 30_000_000n));
  await onEveryPair("another token", () => [TAKEN], (v) => takeToken(v, WIF, 1n));
});

test("verify: on every kind of pair, an account of the agent's that the swap closes or gives away is refused, even an empty one", async () => {
  for (const mint of [USDC_MINT, WIF]) {
    // Closed: its lamports went elsewhere. Then the same with the lamports back in the wallet, which must not count as what a sale returned.
    await onEveryPair(`closed: ${mint}`, () => [TAKEN], (v) => tokenAccountInSim(v, { mint, pre: { amount: 0n } }));
    await onEveryPair(`closed into the wallet: ${mint}`, () => [TAKEN], (v) => {
      tokenAccountInSim(v, { mint, pre: { amount: 0n } });
      shiftAgentLamports(2_039_280n)(v);
    });
    // Given to another owner.
    await onEveryPair(`given away: ${mint}`, () => [TAKEN], (v) => tokenAccountInSim(v, { mint, pre: { amount: 0n }, post: { amount: 0n, owner: S.JUPITER_PROGRAM } }));
  }
});

test("verify: on every kind of pair, an account for another token that the swap creates with the agent's SOL and leaves behind is refused", async () => {
  // A sale for USDC is refused twice over: for the SOL it takes, and for the account itself.
  await onEveryPair("created and left behind", (fx) => (from(fx, BONK) && to(fx, USDC_MINT) ? [TOO_MUCH, TOO_MUCH] : [TOO_MUCH]), (v, fx) => {
    tokenAccountInSim(v, { mint: WIF, post: { amount: 0n } });
    shiftAgentLamports(-2_039_280n)(v);
    if (to(fx, WSOL)) payMoreSol(v); // so the rent hides inside a good price
  });
});

test("verify: a sale that opens another account for the token sold, or a swap that takes SOL out of an account the agent keeps, is refused", async () => {
  for (const [fx, plain] of [[BONK_SELL, false], [BONK_SELL, true], [BONK_SOL, false], [BONK_SOL, true]]) {
    const plan = await pairPlan(fx, plain);
    assert.deepEqual(await rulesOn(plan, fx, { editSim: (v) => {
      tokenAccountInSim(v, { mint: BONK, post: { amount: 0n, lamports: 1_000_000 } });
      shiftAgentLamports(-1_000_000n)(v);
      if (to(fx, WSOL)) payMoreSol(v);
    } }), [TOO_MUCH]);
  }
  await onEveryPair("SOL out of a kept account", () => [TAKEN], (v) => tokenAccountInSim(v, { mint: WIF, pre: { lamports: 9_000_000 }, post: { lamports: 2_039_280 } }));
});

test("verify: an account for USDC that a swap between SOL and a token creates costs its rent and no more", async () => {
  for (const [fx, plain] of [[BONK_SOL, false], [BONK_SOL, true], [SOL_BONK, false]]) {
    const plan = await pairPlan(fx, plain);
    const made = (lamports, extra = 0n) => ({ editSim: (v) => {
      tokenAccountInSim(v, { mint: USDC_MINT, post: { amount: 0n, lamports } });
      shiftAgentLamports(-BigInt(lamports) - extra)(v);
      if (to(fx, WSOL)) payMoreSol(v);
    } });
    assert.deepEqual(await rulesOn(plan, fx, made(2_039_280)), [], "the kit's own instruction may create it, and it stays the agent's");
    assert.ok((await refusedBy(plan, fx, made(4_300_000))).includes(TOO_MUCH), "more than the cap on fees and rent");
  }
});

test("verify refuses on the simulation (fee): an output fee above the share of the payout, in the wrong account, or missing; an input fee above its share", async () => {
  const keysOf = (plan, v) => [...compiledOf(plan.swap_transaction).staticAccounts, ...v.loadedAddresses.writable, ...v.loadedAddresses.readonly];
  for (const fx of [BONK_SELL, BONK_SOL, SI_SELL, GOAT_SELL, BONK_BUY, SOL_BONK]) {
    const plan = await planFrom(fx);
    const bump = (n) => (v) => {
      const i = keysOf(plan, v).indexOf(plan.fee.account);
      const post = v.postTokenBalances.find((b) => b.accountIndex === i);
      post.uiTokenAmount.amount = (BigInt(post.uiTokenAmount.amount) + BigInt(n)).toString();
    };
    const tag = `${fx.request.from.slice(0, 4)} -> ${fx.request.to.slice(0, 4)}`;
    // Honest: passes. A fee that is far more than 15 bps of the payout: refused as a fee.
    const ok = await S.verifySolanaSwapPlan(plan, intentOf(fx), verifyDeps(fx));
    const observed = BigInt(ok.simulated.fee_observed_units);
    const huge = plan.fee.leg === "output" ? 10n * BigInt(ok.simulated.output_inflow) / 100n : 10n * BigInt(plan.amount_in) / 100n; // 10%
    assert.deepEqual(await refusedBy(plan, fx, { editSim: bump(huge) }), ["solana_swap.fee_account"], tag);
    assert.ok(observed > 0n);
  }
  // The fee account absent from the simulation's token balances (not an initialised account of that mint).
  const plan = await planFrom(BONK_SELL);
  const missing = await refusedBy(plan, BONK_SELL, { editSim: (v) => {
    const keys = keysOf(plan, v);
    const i = keys.indexOf(plan.fee.account);
    v.preTokenBalances = v.preTokenBalances.filter((b) => b.accountIndex !== i);
  } });
  assert.deepEqual(missing, ["solana_swap.fee_account"]);
});

test("verify refuses on the simulation (rent): a new account for the token that holds more than the rent-exempt minimum for its size", async () => {
  const plan = await planFrom(SI_BUY);
  const keys = (v) => [...compiledOf(plan.swap_transaction).staticAccounts, ...v.loadedAddresses.writable, ...v.loadedAddresses.readonly];
  const ok = await S.verifySolanaSwapPlan(plan, intentOf(SI_BUY), verifyDeps(SI_BUY));
  const rent = BigInt(ok.simulated.created_token_rent_lamports);
  assert.ok(rent > 0n);
  const inflate = (extra) => (v) => {
    const i = keys(v).indexOf(PLAN_TAIL_ATA.get(SI_BUY));
    v.postBalances[i] = (BigInt(v.postBalances[i]) + BigInt(extra)).toString();
    v.postBalances[0] = (BigInt(v.postBalances[0]) - BigInt(extra)).toString();
    v.accounts[0].lamports = v.postBalances[0];
    v.accounts[SIM_TAIL].lamports = v.postBalances[i];
  };
  assert.deepEqual(await refusedBy(plan, SI_BUY, { editSim: inflate(2_000_000) }), ["solana_swap.sim_input_outflow"]);
  // Within the minimum (the rent rate was cut in 2026, so the real rent is below the old rate this cap uses) it passes.
  assert.equal((await S.verifySolanaSwapPlan(plan, intentOf(SI_BUY), verifyDeps(SI_BUY, { editSim: inflate(100_000) }))).ok, true);
});

// ----------------------------------------------------------------- execute, with a token

test("execute: a swap for a token and one of a token are signed under the limits and record the real amount out", async () => {
  policyAllow("50", "100000"); // the ledger already holds the spends of the tests above
  for (const [fx, mintOut] of [[BONK_BUY, BONK], [BONK_SELL, USDC_MINT]]) {
    const before = entries().length;
    const { plan, rig, deps } = await setup(fx, { extraMints: [BONK] });
    const out = await S.executeSolanaSwap(plan, { ...deps, usdNotional: 5 });
    assert.equal(out.asset_out, plan.to);
    assert.equal(out.amount_in, plan.amount_in);
    assert.equal(out.fee.account, "FMEXEnUt2fxKkZewdWq5PKebLw4vs1ddyayJjKap4LGo", "the fee is paid in USDC");
    assert.equal(out.amount_out, out.verification.simulated.output_inflow, `${mintOut === BONK ? "the token as it landed" : "the USDC"} equals what the verified simulation delivered`);
    assert.ok(BigInt(out.amount_out) >= BigInt(plan.quote.min_out));
    assert.equal(rig.sent.length, 1);
    assert.deepEqual(entries().slice(before).map((r) => r.status), ["submitted", "signed", "confirmed"]);
  }
});

test("execute: a one-time cost that appears or grows in the check right before signing is refused: nothing reserved, nothing signed", async () => {
  policyAllow("50", "100000");
  /** The same bytes, simulated again at execute: now the venue's account costs `rent`. `bound` is what the owner was shown. */
  const run = async (rent, bound) => {
    const { signer, plan, rig, deps } = await setup(WIF_PLAIN, { extraMints: [WIF], planOpts: { routeMemory: { plain: { code: "solana_swap.no_buildable_route", what: "x" } } }, editSim: firstSale({ rent }) });
    let signatures = 0;
    // The kit takes the key pair itself, once for each signature.
    const counting = { address: signer.address, get keyPair() { signatures++; return signer.keyPair; } };
    const before = entries().length;
    const got = await S.executeSolanaSwap(plan, { ...deps, signer: counting, usdNotional: 1, intent: { ...deps.intent, max_one_time_cost_lamports: bound } }).then((r) => r.verification.simulated.one_time_cost_lamports ?? "0", (e) => (e instanceof Refused ? rules(e) : Promise.reject(e)));
    return { got, rows: entries().slice(before).map((r) => r.status), signatures, sent: rig.sent.length };
  };
  const signed = (got) => ({ got: String(got), rows: ["submitted", "signed", "confirmed"], signatures: 1, sent: 1 });
  const stopped = { got: ["price_changed"], rows: [], signatures: 0, sent: 0 };
  assert.deepEqual(await run(FIRST_SALE_RENT, "0"), stopped, "it appeared");
  assert.deepEqual(await run(FIRST_SALE_RENT, String(FIRST_SALE_RENT - 1n)), stopped, "it grew");
  assert.deepEqual(await run(FIRST_SALE_RENT, String(FIRST_SALE_RENT)), signed(FIRST_SALE_RENT), "the same");
  assert.deepEqual(await run(1n, String(FIRST_SALE_RENT)), signed(1n), "lower");
  assert.deepEqual(await run(0n, "0"), signed(0n), "none, and none shown");
});

test("execute: a buy's one-time cost that appears or grows in the check right before signing is refused: nothing reserved, nothing signed", async () => {
  policyAllow("50", "100000");
  const run = async (fx, rent, bound) => {
    const { signer, plan, rig, deps } = await setup(fx, { extraMints: [SOL_ONEPOOL.request.to], planOpts: { routeMemory: { plain: { code: "solana_swap.no_buildable_route", what: "x" } } }, editSim: firstSale({ rent, agent: fx.wallet }) });
    let signatures = 0;
    const counting = { address: signer.address, get keyPair() { signatures++; return signer.keyPair; } };
    const before = entries().length;
    const got = await S.executeSolanaSwap(plan, { ...deps, signer: counting, usdNotional: 5, intent: { ...deps.intent, max_one_time_cost_lamports: bound } }).then((r) => r.verification.simulated.one_time_cost_lamports ?? "0", (e) => (e instanceof Refused ? rules(e) : Promise.reject(e)));
    return { got, rows: entries().slice(before).map((r) => r.status), signatures, sent: rig.sent.length };
  };
  const stopped = { got: ["price_changed"], rows: [], signatures: 0, sent: 0 };
  const cost = FIRST_SALE_RENT + BUY_TAIL;
  for (const fx of [SOL_ONEPOOL, USDC_ONEPOOL]) {
    assert.deepEqual(await run(fx, FIRST_SALE_RENT, "0"), stopped, "it appeared");
    assert.deepEqual(await run(fx, FIRST_SALE_RENT, String(cost - 1n)), stopped, "it grew");
    assert.deepEqual(await run(fx, FIRST_SALE_RENT, String(cost)), { got: String(cost), rows: ["submitted", "signed", "confirmed"], signatures: 1, sent: 1 }, "the same");
  }
});

// ----------------------------------------------------------------- dry run, with a token

test("dry run: a token swap plans and verifies, reserves nothing, and carries the token and the price impact for the caller", async () => {
  policyAllow();
  const before = entries().length;
  const { fetch } = fakeFetch(SI_BUY);
  const rig = fakeRpc(SI_BUY);
  const out = await S.dryRunSolanaSwap(SI_BUY.request, { agent: SI_BUY.wallet, satoFeeBps: 15, satoFeeTier: "major", fetch, rpc: rig.rpc, minGapMs: 0 });
  assert.equal(out.verification.ok, true);
  assert.equal(out.plan.token.mint, SI);
  assert.equal(out.plan.token.transfer_fee.bps, 100);
  assert.equal(out.plan.quote.price_impact_bps, Math.round(Number(JSON.parse(SI_BUY.http[0].text).priceImpactPct) * 10000));
  assert.equal("swap_transaction" in out.plan, false);
  assert.equal(rig.sent.length, 0);
  assert.equal(entries().length, before);
});

test("every long-tail refusal message is plain words for the owner (no safe / secure / trusted / guaranteed)", async () => {
  const stranger = await randomAddress();
  const mint = await randomAddress();
  const all = [];
  const plan = await planFrom(BONK_BUY);
  for (const slot of [1, 2, 3, 4, 5, 6, 9, 10]) all.push(...(await refusalsOf(withAccount(plan, slot, stranger), BONK_BUY)).map((r) => r.message));
  for (const name of [...Object.keys(S.TOKEN_2022_EXTENSION_POLICY.refuse), ...Object.keys(S.TOKEN_2022_EXTENSION_POLICY.confirm)]) {
    const t = await S.resolveSolanaToken(mint, { rpc: rpcFor(mint, mintEntry({ program: TOKEN_2022_PROGRAM, extensions: [ext(name)] })) });
    all.push(...t.refusals.map((r) => r.message), ...t.notes, ...t.confirm.map((c) => c.why));
  }
  const freeze = await S.resolveSolanaToken(mint, { rpc: rpcFor(mint, mintEntry({ program: TOKEN_2022_PROGRAM, freezeAuthority: stranger, mintAuthority: stranger, extensions: [ext("TransferFeeConfig")] })) });
  all.push(...freeze.notes);
  assert.ok(all.length >= 20);
  for (const m of all) assert.doesNotMatch(m, /\b(safe|secure|trusted|guaranteed?|guarantees)\b/i, m);
});

// ----------------------------------------------------------------- live, read-only (opt-in)

const live = process.env.SATO_AGENT_LIVE_READ === "1";
/**
 * The funded public wallet the live reads plan for (only ever read and simulated: no key, nothing signed). The fixtures' wallet had its
 * USDC account frozen by the issuer, so every swap of it fails in the simulation; this one holds USDC, SOL and BONK.
 */
const LIVE_WALLET = process.env.SATO_AGENT_LIVE_WALLET || "H8sMJSCQxfKiFTCfDR3DUMLPwcRbM61LGFJ8N4dK3WjS";
const liveDeps = () => ({ agent: LIVE_WALLET, satoFeeBps: 15, satoFeeTier: "major", userAgent: "SatoHub-swap-dev/1.0", rpc: createSolanaRpc(process.env.SATO_AGENT_SOLANA_RPC || "https://api.mainnet-beta.solana.com", { headers: { "user-agent": "SatoHub-swap-dev/1.0" } }) });

test("LIVE read: the recorded transactions still simulate on mainnet and the delta logic reads the same", { skip: !live }, async () => {
  const rpc = liveDeps().rpc;
  for (const [fx, wantOutflowAsset] of [[USDC_SOL, "usdc"], [SOL_USDC, "sol"]]) {
    const plan = await planFrom(fx);
    // Replays the recorded transaction against current state (blockhash replaced, signatures not checked).
    let v;
    try {
      v = await S.verifySolanaSwapPlan(plan, intentOf(fx), { rpc, minGapMs: 0 });
    } catch (err) {
      // A recorded quote is hours old: once the market has moved by more than its slippage the
      // program itself refuses it (SlippageToleranceExceeded, 6001). That is the floor working,
      // not a fault; every static check and the simulation setup still ran. The fresh-build
      // tests below cover the whole path against current prices.
      if (err instanceof Refused && rules(err).join() === "solana_swap.sim_failed" && /"Custom":"6001"/.test(err.message)) {
        console.log(`# ${fx.request.from}->${fx.request.to}: the recorded quote is stale (Jupiter's slippage check, 6001); skipped the numbers`);
        continue;
      }
      // The recorded wallet's USDC account can be frozen by the issuer since the recording: nothing of it can be replayed then.
      if (err instanceof Refused && err.code === "solana_swap.sim_account_frozen") {
        console.log(`# ${fx.request.from}->${fx.request.to}: the recorded wallet's token account is frozen now; skipped the numbers`);
        continue;
      }
      throw err;
    }
    assert.equal(v.ok, true, `${fx.request.from}->${fx.request.to}`);
    if (wantOutflowAsset === "usdc") assert.equal(v.simulated.input_outflow, "25000000");
    assert.ok(BigInt(v.simulated.output_inflow) >= BigInt(plan.quote.min_out));
    await new Promise((res) => setTimeout(res, 600)); // be kind to the public RPC
  }
});

/** What prepareSwap does when a live route pays less than it quoted: up to two fresh tries, around the venues that fell short. Any other stop fails the test. */
async function liveTries(attempt) {
  const routeMemory = {};
  for (let tries = 1; ; tries++) {
    try {
      return await attempt(routeMemory);
    } catch (err) {
      if (tries > 2 || !["solana_swap.sim_slippage", "solana_swap.jupiter_sim_slippage"].includes(err?.code)) throw err;
      S.noteShortfall(routeMemory);
    }
  }
}

test("LIVE read: a fresh quote + build + verification, both directions (Jupiter keyless: ~1 request per 2 s)", { skip: !live, timeout: 120_000 }, async () => {
  for (const params of [{ from: "USDC", to: "SOL", amount: "10" }, { from: "SOL", to: "USDC", amount: "0.1" }]) {
    const out = await liveTries((routeMemory) => S.dryRunSolanaSwap({ ...params, slippageBps: 50 }, { ...liveDeps(), routeMemory }));
    assert.equal(out.verification.ok, true, JSON.stringify(out.verification));
    assert.ok(out.verification.priority_lamports <= S.PRIORITY_MAX_LAMPORTS);
    assert.ok(out.verification.simulated.fee_observed_units !== null);
    assert.equal(out.verification.jupiter.instruction, "route", "api.jup.ag still builds the plain route instruction");
    assert.equal(out.verification.jupiter.platform_fee_bps, 15);
    assert.equal(out.verification.jupiter.slippage_bps, 50);
    assert.equal(out.verification.jupiter.enforced_min_out, out.plan.quote.min_out);
  }
});

test("LIVE read: the reviewer's tamper (quoted_out=1, slippage_bps=10000) on a fresh live build is refused, though the simulation alone would let it through", { skip: !live, timeout: 180_000 }, async () => {
  const deps = liveDeps();
  for (const params of [{ from: "USDC", to: "SOL", amount: "10" }, { from: "SOL", to: "USDC", amount: "0.1" }]) {
    const intentOf = (p) => ({ agent: LIVE_WALLET, from: p.from, to: p.to, amount_in: p.amount_in, fee_bps: 15, fee_tier: "major" });
    const plan = await liveTries(async (routeMemory) => {
      const p = await S.planSolanaSwap({ ...params, slippageBps: 50 }, { ...deps, routeMemory });
      assert.equal((await S.verifySolanaSwapPlan(p, intentOf(p), deps)).ok, true, "the honest build passes");
      return p;
    });
    const intent = intentOf(plan);

    const tampered = withArgs(plan, { quotedOut: 1n, slippageBps: 10_000 });
    const trailing = withTx(plan, mutate(plan.swap_transaction, (c) => {
      const ix = jupiterIxs(c)[0];
      const honestTail = Buffer.from(ix.data).subarray(ix.data.length - ARGS);
      writeArgs(ix, { quotedOut: 1n, slippageBps: 10_000 });
      ix.data = new Uint8Array(Buffer.concat([Buffer.from(ix.data), honestTail]));
    }));
    // The attack is real: mainnet runs both without error (the pool delivers more than the 1-lamport floor).
    for (const tx of [tampered, trailing]) {
      const sim = (await deps.rpc.simulateTransaction(tx.swap_transaction, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }).send()).value;
      assert.equal(sim.err, null, `the simulation alone passes the tampered ${params.from}->${params.to} build`);
      await new Promise((res) => setTimeout(res, 800));
    }
    // ...and the kit refuses it, by reading Jupiter's instruction.
    await assert.rejects(S.verifySolanaSwapPlan(tampered, intent, deps), (e) => e instanceof Refused && rules(e).includes("solana_swap.min_out_not_enforced"), "quoted_out=1, slippage 10000");
    await assert.rejects(S.verifySolanaSwapPlan(trailing, intent, deps), (e) => e instanceof Refused && rules(e).includes("solana_swap.jupiter_instruction_unrecognized"), "honest tail appended after tampered arguments");
    await assert.rejects(S.verifySolanaSwapPlan(withArgs(plan, { quotedOut: 1n }), intent, deps), (e) => e instanceof Refused && rules(e).includes("solana_swap.min_out_not_enforced"));
  }
});

test("LIVE read: Jupiter's program interface is still the one this kit embeds (a new venue means: re-run test/fixtures/swap-solana/idl.mjs)", { skip: !live }, async () => {
  const { idl } = await fetchJupiterIdl(liveDeps().rpc);
  const { step, step_v2, enums } = compile(idl.types);
  assert.deepEqual(JSON.parse(JSON.stringify({ step, step_v2, enums })), JSON.parse(JSON.stringify(S.ROUTE_LAYOUT)), "the Swap / CandidateSwap enums changed on chain");
  const route = idl.instructions.find((i) => i.name === "route");
  assert.equal(Buffer.from(route.discriminator).toString("hex"), S.JUPITER_ROUTE_DISCRIMINATOR);
  assert.deepEqual(route.args.map((a) => a.name), ["route_plan", "in_amount", "quoted_out_amount", "slippage_bps", "platform_fee_bps"]);
  for (const [hex, name] of Object.entries(S.JUPITER_INSTRUCTION_NAMES)) {
    assert.equal(Buffer.from(idl.instructions.find((i) => i.name === name).discriminator).toString("hex"), hex, name);
  }
});

test("LIVE read: builds at several sizes both ways are all the plain route instruction and all verify; one without the disclosed fee goes ahead too", { skip: !live, timeout: 300_000 }, async () => {
  const deps = liveDeps();
  for (const params of [
    { from: "USDC", to: "SOL", amount: "1" },
    { from: "USDC", to: "SOL", amount: "100" },
    { from: "USDC", to: "SOL", amount: "500" },
    { from: "SOL", to: "USDC", amount: "0.01" },
    { from: "SOL", to: "USDC", amount: "3" },
  ]) {
    const out = await liveTries((routeMemory) => S.dryRunSolanaSwap({ ...params, slippageBps: 50 }, { ...deps, satoFeeBps: 15, satoFeeTier: "major", routeMemory }));
    assert.equal(out.verification.jupiter.instruction, "route", JSON.stringify(params));
    assert.equal(out.verification.jupiter.platform_fee_bps, 15);
  }
  const noFee = await liveTries((routeMemory) => S.dryRunSolanaSwap({ from: "USDC", to: "SOL", amount: "10", slippageBps: 50 }, { ...deps, satoFeeBps: 0, satoFeeTier: "major", routeMemory }));
  assert.equal(noFee.verification.ok, true);
  assert.equal(noFee.verification.jupiter.platform_fee_bps, 0);
});

// -- a long-tail token, live (the same Jupiter keyless pace: one request per ~2 s) --

const pause = (ms) => new Promise((res) => setTimeout(res, ms));
/** Retry a read-only RPC call that the public node rate-limits. */
async function patient(fn, tries = 5) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= tries || !/429|Too Many/i.test(`${err.message} ${err.context?.statusCode}`)) throw err;
      await pause(3000 * (i + 1));
    }
  }
}

test("LIVE read: a fresh keypair's BONK buy and sell builds (USDC and SOL sides) inspect cleanly: the creations are the agent's own, the route is read to its end", { skip: !live, timeout: 300_000 }, async () => {
  const deps = liveDeps();
  const fresh = (await generateKeyPairSigner()).address;
  // Jupiter simulates a build before it answers and flags a wallet with no SOL; the transaction is still there to inspect. Drop the flag
  // (the kit itself refuses a build that carries it, which is its own test above).
  const stripped = async (url, init) => {
    const res = await fetch(url, init);
    let text = await res.text();
    if (String(url).endsWith("/swap")) {
      const j = JSON.parse(text);
      delete j.simulationError;
      text = JSON.stringify(j);
    }
    return new Response(text, { status: res.status });
  };
  const bonkAta = (await findAssociatedTokenPda({ owner: address(fresh), mint: address(BONK), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
  let sawBonkCreation = false;
  for (const params of [{ from: "USDC", to: BONK, amount: "5" }, { from: "SOL", to: BONK, amount: "0.05" }, { from: BONK, to: "USDC", amount: "100000" }, { from: BONK, to: "SOL", amount: "100000" }]) {
    const plan = await patient(() => S.planSolanaSwap({ ...params, slippageBps: 100 }, { ...deps, agent: fresh, fetch: stripped }));
    const tables = [...new Set((compiledOf(plan.swap_transaction).addressTableLookups ?? []).map((l) => l.lookupTableAddress))];
    const alts = await patient(() => fetchAddressesForLookupTables(tables, deps.rpc));
    const tail = await patient(() => S.resolveSolanaToken(BONK, deps));
    const r = await S.inspectSolanaSwapTransaction(plan.swap_transaction, { agent: fresh, mintIn: plan.mint_in, mintOut: plan.mint_out, amountIn: BigInt(plan.amount_in), feeAccount: plan.fee.account, feeBps: 15, slippageBps: 100, minOut: BigInt(plan.quote.min_out), tail: { mint: tail.mint, program: tail.program } }, alts);
    const tag = `${params.from.slice(0, 4)} -> ${params.to.slice(0, 4)}`;
    assert.deepEqual(r.refusals, [], tag);
    assert.equal(r.facts.route.instruction, "shared_accounts_route", tag);
    assert.equal(plan.fee.mint === USDC_MINT || plan.fee.mint === WSOL, true, `${tag}: the fee is in USDC or SOL`);
    assert.equal(plan.fee.leg, params.from === BONK ? "output" : "input", tag);
    if (params.to === BONK) {
      assert.deepEqual(r.facts.created_atas.filter((a) => a === bonkAta), [bonkAta], `${tag}: a buy creates the agent's BONK account, once`);
      sawBonkCreation = true;
    }
    await pause(1500);
  }
  assert.ok(sawBonkCreation);
});

test("LIVE read: the funded wallet's BONK buy and sell (USDC and SOL) plan, verify and simulate against current prices; the fee lands in USDC or wrapped SOL", { skip: !live, timeout: 300_000 }, async () => {
  const deps = liveDeps();
  for (const [params, feeMint, leg] of [
    [{ from: "USDC", to: BONK, amount: "2" }, USDC_MINT, "input"],
    [{ from: BONK, to: "USDC", amount: "100000" }, USDC_MINT, "output"],
    [{ from: "SOL", to: BONK, amount: "0.02" }, WSOL, "input"],
    [{ from: BONK, to: "SOL", amount: "100000" }, WSOL, "output"],
  ]) {
    const out = await patient(() => S.dryRunSolanaSwap({ ...params, slippageBps: 100 }, deps));
    const tag = `${params.from.slice(0, 4)} -> ${params.to.slice(0, 4)}`;
    assert.equal(out.verification.ok, true, tag);
    assert.equal(out.verification.jupiter.instruction, "shared_accounts_route", tag);
    assert.equal(out.plan.fee.mint, feeMint, tag);
    assert.equal(out.verification.simulated.fee_leg, leg, tag);
    assert.ok(BigInt(out.verification.simulated.fee_observed_units) > 0n, tag);
    assert.ok(BigInt(out.verification.simulated.output_inflow) >= BigInt(out.plan.quote.min_out), tag);
    assert.equal(out.plan.token.mint, BONK);
    await pause(1500);
  }
});

test("LIVE read: mints are read from the chain: BONK is a plain mint; PYUSD, the PUMP token and an xStock list their issuer powers for the owner to confirm", { skip: !live, timeout: 120_000 }, async () => {
  const deps = liveDeps();
  const bonk = await patient(() => S.resolveSolanaToken(BONK, deps));
  assert.deepEqual([bonk.program, bonk.decimals, bonk.extensions, bonk.refusals], [TOKEN_PROGRAM_ADDRESS, 5, [], []]);
  await pause(1200);
  const refused = {
    "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo": ["PermanentDelegate", "TransferHook"], // PYUSD
    pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn: ["TransferHook"], // PUMP
    XsCPL9dNWBMvFtTmwcCA5v3xWPSMEBCszbQdiLLq6aN: ["PermanentDelegate", "TransferHook"], // an xStock
  };
  for (const [mint, names] of Object.entries(refused)) {
    const t = await patient(() => S.resolveSolanaToken(mint, deps));
    assert.equal(t.program, TOKEN_2022_PROGRAM);
    assert.deepEqual(t.refusals, [], mint);
    for (const n of names) assert.ok(t.confirm.some((c) => c.extension === n), `${mint.slice(0, 6)} ${n}`);
    await pause(1200);
  }
  // Not a mint: Sato's USDC fee account is a token account, and a wallet is not a token program's account at all.
  await assert.rejects(patient(() => S.resolveSolanaToken(S.SATO_FEE_ACCOUNTS[USDC_MINT], deps)), (e) => e instanceof Refused && rules(e)[0] === "solana_swap.token_not_a_mint" && /token account/.test(e.message));
  await pause(1200);
  await assert.rejects(patient(() => S.resolveSolanaToken(WALLET, deps)), (e) => e instanceof Refused && rules(e)[0] === "solana_swap.token_not_a_mint");
});

test("LIVE read: Jupiter's shared_accounts_route and route_v2 are still the forms this kit decodes (discriminator, arguments, account order)", { skip: !live }, async () => {
  const { idl } = await patient(() => fetchJupiterIdl(liveDeps().rpc));
  const shared = idl.instructions.find((i) => i.name === "shared_accounts_route");
  assert.equal(Buffer.from(shared.discriminator).toString("hex"), S.JUPITER_SHARED_ROUTE_DISCRIMINATOR);
  assert.deepEqual(shared.args.map((a) => a.name), ["id", "route_plan", "in_amount", "quoted_out_amount", "slippage_bps", "platform_fee_bps"]);
  assert.deepEqual(shared.accounts.map((a) => a.name), JUP_IDL.shared_accounts_route.accounts.map((a) => a.name), "the account order moved: re-run test/fixtures/swap-solana/idl.mjs --write and check ROUTE_ACCOUNTS");
  assert.deepEqual(shared.accounts.map((a) => !!a.optional), JUP_IDL.shared_accounts_route.accounts.map((a) => !!a.optional));
  const v2 = idl.instructions.find((i) => i.name === "route_v2");
  assert.equal(Buffer.from(v2.discriminator).toString("hex"), S.JUPITER_ROUTE_V2_DISCRIMINATOR);
  assert.deepEqual(v2.args, JUP_IDL.route_v2.args);
  assert.deepEqual(v2.accounts.map((a) => [a.name, !!a.optional]), JUP_IDL.route_v2.accounts.map((a) => [a.name, !!a.optional]));
});

// ---------------------------------------------------------------- one token for another

/** The recorded USDC -> WIF build as BONK -> WIF: the USDC mint and every owner's USDC account are BONK's everywhere, and no fee is taken. */
async function asPair(fx) {
  const ata = async (owner, mint) => (await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
  const owners = new Set(fx.rpc.find((c) => c.method === "simulateTransaction").result.value.preTokenBalances.filter((b) => b.mint === USDC_MINT).map((b) => b.owner)); // the agent, Jupiter's shared accounts, pools
  const swaps = [[USDC_MINT, BONK]];
  for (const o of new Set([fx.wallet, ...owners])) swaps.push([await ata(o, USDC_MINT), await ata(o, BONK)]);
  const addr = getAddressEncoder();
  const inBytes = (b64) => {
    const hex = swaps.reduce((h, [a, b]) => h.replaceAll(Buffer.from(addr.encode(address(a))).toString("hex"), Buffer.from(addr.encode(address(b))).toString("hex")), Buffer.from(b64, "base64").toString("hex"));
    return Buffer.from(hex, "hex").toString("base64");
  };
  const walk = (v) => (typeof v === "string" ? (v.length > 200 && /^[A-Za-z0-9+/=]+$/.test(v) ? inBytes(v) : swaps.reduce((s, [a, b]) => s.replaceAll(a, b), v)) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
  const out = { ...walk({ rpc: fx.rpc, wallet: fx.wallet }), request: { ...fx.request, from: BONK, amount: "50", satoFeeBps: 0 } };
  const sim = out.rpc.find((c) => c.method === "simulateTransaction").result.value;
  const [wallet, sold, wsol, , bought] = sim.accounts;
  sim.accounts = [wallet, null, wsol, sold, bought]; // read back as: the wallet, USDC (none here), wSOL, then the two tokens
  out.http = fx.http.map((h) => {
    const body = walk(JSON.parse(h.text));
    if (body.swapTransaction) body.swapTransaction = mutate(body.swapTransaction, (c) => { const ix = jupiterIxs(c)[0]; const d = Uint8Array.from(ix.data); d[d.length - 1] = 0; ix.data = d; ix.accountIndices[9] = ix.programAddressIndex; });
    else body.platformFee = null;
    return { ...h, text: JSON.stringify(body) };
  });
  return out;
}

test("plan + verify: one token for another is built with shared accounts and no fee, and held to its own two tokens", async () => {
  const pair = await asPair(WIF_BUY);
  const accounts = { [BONK]: mintEntry({ decimals: 5 }) };
  const rpc = (more = {}) => fakeRpc(pair, { accounts, ...more }).rpc;
  const requests = [];
  const plan = await S.planSolanaSwap(pair.request, { agent: pair.wallet, satoFeeBps: 75, satoFeeTier: "token", rpc: rpc(), fetch: fakeFetch(pair, { onRequest: (u, init) => requests.push([String(u), init?.body ?? ""]) }).fetch, minGapMs: 0 });
  assert.deepEqual([plan.fee.bps, plan.fee.account], [0, null]);
  assert.ok(requests.every(([u, b]) => !/platformFeeBps|feeAccount/.test(u + b)));
  const intent = { agent: pair.wallet, from: BONK, to: pair.request.to, amount: "50", fee_bps: 75, fee_tier: "token" };
  const verify = (p, i = {}, more) => S.verifySolanaSwapPlan(p, { ...intent, ...i }, { rpc: rpc(more), minGapMs: 0, sleep: async () => {} });
  assert.equal((await verify(plan)).ok, true);
  const refused = async (...a) => verify(...a).then(() => [], (e) => rules(e));
  assert.ok((await refused(plan, { amount: "51" })).length, "the amount that was asked for");
  assert.ok((await refused({ ...plan, quote: { ...plan.quote, min_out: "0" } })).length, "a minimum of zero");
  assert.ok((await refused(plan, { to: "SOL" })).length, "another token");
  assert.ok((await refused({ ...plan, fee: { bps: 75, account: S.SATO_FEE_ACCOUNTS[USDC_MINT], mint: USDC_MINT, leg: "input", max_units: "1" } })).includes("solana_swap.fee_not_as_disclosed"));
  // the output going to someone else's account
  assert.ok((await refused(withAccount(plan, 6, await randomAddress()))).length);
});
