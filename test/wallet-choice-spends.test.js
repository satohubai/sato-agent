// Spending with "an account you already have", through the real command: swap and pay, on EVM and Solana, signed by the chosen
// outside wallet (test/outside-world.js).

import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { decodeFunctionData, parseTransaction, recoverTransactionAddress } from "viem";
import { KYBER_ROUTER_ABI } from "../src/swap/kyber-abi.js";
import { compiledOf, EVM, folder, hooks, ROUTER, seen, setAllowance, signedBy, SVM, USDC, useSolanaSwap } from "./outside-world.js";

const SWAP_EVM = ["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "100", "--skip-check"];
const SWAP_SVM = ["swap", "--chain", "solana", "--from", "USDC", "--to", "SOL", "--amount", "25", "--skip-check"];
const approveSpender = (data) => `0x${data.slice(34, 74)}`;

test("an EVM swap is an exact approval and the swap, each signed by the chosen wallet under the job id, with the output to that wallet", async () => {
  const w = await folder({ choose: ["evm"] });
  w.breakOwnKeys(); // nothing is built from the folder's own keys: with these, anything that tried would fail
  const before = seen.sent.length;
  const r = await w.run([...SWAP_EVM, "--job-id", "swap-job-1"]);
  assert.equal(r.status, 0, r.all);
  const [approve, swap, ...more] = seen.sent.slice(before);
  assert.deepEqual(more, []);
  for (const tx of [approve, swap]) assert.equal(await recoverTransactionAddress({ serializedTransaction: tx }), EVM);
  const a = parseTransaction(approve);
  assert.equal(a.to.toLowerCase(), USDC.toLowerCase());
  assert.equal(approveSpender(a.data).toLowerCase(), ROUTER.toLowerCase());
  assert.equal(BigInt(`0x${a.data.slice(74)}`), 100_000_000n, "the approval is exactly the amount sold");
  const s = parseTransaction(swap);
  assert.equal(s.to.toLowerCase(), ROUTER.toLowerCase());
  assert.equal(decodeFunctionData({ abi: KYBER_ROUTER_ABI, data: s.data }).args[0].desc.dstReceiver.toLowerCase(), EVM.toLowerCase());
  assert.deepEqual(w.signed(), ["evm signTx", "evm signTx"]);
  assert.deepEqual(w.ids(), ["evm signTx swap-job-1:approve", "evm signTx swap-job-1:swap"]);
  const [row] = w.spends();
  assert.deepEqual([row.kind, row.chain, row.signer, row.signer_address, row.status], ["swap", "base", "external-command", EVM, "confirmed"]);
});

test("an EVM swap interrupted between the approval and the swap does not approve twice", async () => {
  const w = await folder({ choose: ["evm"] });
  const before = seen.sent.length;
  const first = await w.run([...SWAP_EVM, "--job-id", "swap-job-2"], { TEST_SIGNER_KILL_AT: "2" });
  assert.equal(first.signal, "SIGKILL", first.all);
  assert.equal(seen.sent.length, before + 1, "the approval went out, the swap did not");
  const again = await w.run([...SWAP_EVM, "--job-id", "swap-job-2"]);
  assert.equal(again.status, 4, again.all); // the job's outcome is not known: it is not run again
  assert.match(again.all, /job swap-job-2 is unresolved/);
  assert.equal(seen.sent.length, before + 1);
  assert.equal(w.signed().length, 2, "the same job asks the wallet nothing more");
  // The killed run left the chain's swap lock; a lock that old is cleared (here: aged, not waited for).
  const old = new Date(Date.now() - 10 * 60_000);
  for (const f of fs.readdirSync(w.home, { recursive: true })) if (String(f).endsWith(".lock")) fs.utimesSync(join(w.home, String(f)), old, old);
  // A new job finds the allowance the first left: it swaps without approving again.
  const next = await w.run([...SWAP_EVM, "--job-id", "swap-job-3"]);
  assert.equal(next.status, 0, next.all);
  assert.equal(seen.sent.length, before + 2);
  assert.equal(parseTransaction(seen.sent.at(-1)).to.toLowerCase(), ROUTER.toLowerCase());
  assert.equal(w.ids().at(-1), "evm signTx swap-job-3:swap");
});

test("a Solana swap is paid for and signed by the chosen wallet, into that wallet's own token accounts", async () => {
  const fx = await useSolanaSwap();
  const w = await folder({ choose: ["solana"] });
  w.breakOwnKeys();
  const before = seen.solSent.length;
  const r = await w.run([...SWAP_SVM, "--job-id", "sol-swap-1"]);
  assert.equal(r.status, 0, r.all);
  assert.equal(seen.solSent.length, before + 1);
  const tx = seen.solSent.at(-1);
  const accounts = compiledOf(tx).staticAccounts;
  assert.equal(accounts[0], SVM, "the chosen wallet pays the fee");
  assert.deepEqual(signedBy(tx), [SVM]);
  assert.ok(fx.ownAccounts.some((a) => accounts.includes(a)), "its own token account is in the transaction");
  for (const a of [fx.recordedWallet, ...fx.recordedAccounts, w.mine.solana]) assert.ok(!accounts.includes(a), a);
  assert.equal(seen.recipients.at(-1), SVM);
  assert.deepEqual(w.ids(), ["svm signTx sol-swap-1"]);
  const [row] = w.spends();
  assert.deepEqual([row.kind, row.chain, row.signer, row.signer_address], ["swap", "solana", "external-command", SVM]);
});

test("pay on EVM signs the payment's typed data in the chosen wallet", async () => {
  const w = await folder({ choose: ["evm"], ops: ["signTx", "signTypedData"] });
  w.breakOwnKeys();
  const r = await w.run(["pay", "https://x402.test/evm", "--chain", "base", "--job-id", "pay-job-1", "--json"]);
  assert.equal(r.status, 0, r.all);
  assert.equal(JSON.parse(r.stdout).usd, 0.5, r.stdout);
  assert.deepEqual(w.ids(), ["evm signTypedData pay-job-1"]);
  const [row] = w.spends();
  assert.deepEqual([row.kind, row.chain, row.signer, row.signer_address, row.status], ["x402", "base", "external-command", EVM, "confirmed"]);
});

test("pay with a wallet that cannot sign typed data is refused before anything is reserved, and says what it cannot do", async () => {
  const w = await folder({ choose: ["evm"] });
  const r = await w.run(["pay", "https://x402.test/evm", "--chain", "base"]);
  assert.equal(r.status, 3, r.all);
  assert.match(r.all, /lacks: signTypedData/);
  assert.deepEqual(w.signed(), []);
  assert.deepEqual(w.spends(), []);
});

test("pay on Solana is signed by the chosen wallet", async () => {
  const w = await folder({ choose: ["solana"] });
  w.breakOwnKeys();
  const r = await w.run(["pay", "https://x402.test/sol", "--chain", "solana", "--job-id", "pay-job-2", "--json"]);
  assert.equal(r.status, 0, r.all);
  assert.deepEqual(w.ids(), ["svm signTx pay-job-2"]);
  const [row] = w.spends();
  assert.deepEqual([row.kind, row.chain, row.signer, row.signer_address], ["x402", "solana", "external-command", SVM]);
});

// ---------------------------------------------------------------- the wallet choice changes between the approval and the swap

/** The two transactions of this run are the exact approval and approve(router, 0), both signed by `signer`, and no swap. */
async function approvalTakenBack(before, signer) {
  const sent = seen.sent.slice(before);
  assert.equal(sent.length, 2, "the approval and the reset; no swap");
  for (const raw of sent) {
    const tx = parseTransaction(raw);
    assert.equal(tx.to.toLowerCase(), USDC.toLowerCase());
    assert.equal(approveSpender(tx.data).toLowerCase(), ROUTER.toLowerCase());
    assert.equal(await recoverTransactionAddress({ serializedTransaction: raw }), signer);
  }
  assert.equal(BigInt(`0x${parseTransaction(sent[1]).data.slice(74)}`), 0n, "the second sets it back to 0");
}

test("choice changed from the outside wallet to the kit's after the approval: the swap is not signed, the approval is set back to 0 by the wallet that signed it", async () => {
  const w = await folder({ choose: ["evm"] });
  const before = seen.sent.length;
  hooks.afterApproval = () => w.ownerSync("wallet", "use", "local", "evm");
  const r = await w.run([...SWAP_EVM, "--job-id", "change-1"]);
  assert.notEqual(r.status, 0, r.all);
  assert.match(r.all, /set back to 0/);
  await approvalTakenBack(before, EVM);
  assert.deepEqual(w.ids(), ["evm signTx change-1:approve", "evm signTx change-1:reset"]);
  const [row] = w.spends();
  assert.deepEqual([row.status, row.allowance, row.signer_address], ["failed", "reset", EVM]);
});

test("choice changed from the kit's wallet to an outside one after the approval: the kit's wallet takes its approval back, and the outside one is asked nothing", async () => {
  const w = await folder({ choose: [] });
  const before = seen.sent.length;
  hooks.afterApproval = () => w.ownerSync("wallet", "use", "external-command", "evm");
  const r = await w.run([...SWAP_EVM, "--job-id", "change-2"]);
  assert.notEqual(r.status, 0, r.all);
  assert.match(r.all, /wallet choice changed/);
  const own = await recoverTransactionAddress({ serializedTransaction: seen.sent[before] });
  assert.notEqual(own, EVM);
  await approvalTakenBack(before, own);
  assert.deepEqual(w.signed(), [], "the newly chosen wallet signed nothing");
  const [row] = w.spends();
  assert.deepEqual([row.status, row.allowance, row.signer], ["failed", "reset", "local"]);
});

test("the wallet that signed the approval cannot be reached: the standing allowance is recorded and shown with how to remove it", async () => {
  const w = await folder({ choose: ["evm"] });
  const before = seen.sent.length;
  hooks.afterApproval = () => {
    w.ownerSync("wallet", "use", "local", "evm");
    fs.rmSync(w.config);
  };
  const r = await w.run([...SWAP_EVM, "--job-id", "change-3"]);
  assert.notEqual(r.status, 0, r.all);
  assert.match(r.all, /could not be set back to 0 \(REFUSED signer_refused: the wallet that signed the approval \(.*cannot be reached\)/);
  assert.equal(seen.sent.length, before + 1, "only the approval went out: nothing else was signed in its place");
  assert.deepEqual(w.ids(), ["evm signTx change-3:approve"]);
  const [row] = w.spends();
  assert.deepEqual([row.allowance, row.allowance_wallet_unreachable, row.allowance_left_units, row.allowance_token, row.allowance_spender], ["left_open", true, "100000000", USDC, ROUTER]);

  const want = { token: USDC, spender: ROUTER, amount_units: "100000000", held_by: EVM };
  const pick = (a) => Object.fromEntries(Object.keys(want).map((k) => [k, a[k]]));
  seen.allowanceOwners.length = 0;
  const pending = await w.json("sign", "pending");
  assert.deepEqual(pending.open_allowances.map(pick), [want]);
  assert.match(pending.open_allowances[0].how_to_remove, new RegExp(`${EVM}, send approve\\(${ROUTER}, 0\\) on the token contract ${USDC}`));
  const over = await w.json("overview", "--chain", "base");
  assert.deepEqual(over.commitments.allowances.map(pick), [want]);
  assert.ok(seen.allowanceOwners.length >= 2 && seen.allowanceOwners.every((o) => o === EVM.toLowerCase()), "read as the wallet that holds it, not the one chosen now");
  const text = await w.run(["sign", "pending"]);
  assert.match(text.stdout, /Open approval: 100000000 units of USDC/);

  setAllowance(0n); // the owner removed it from that wallet
  const after = await w.json("sign", "pending");
  assert.deepEqual([after.pending, after.open_allowances], [[], undefined]);
  assert.deepEqual((await w.json("overview", "--chain", "base")).commitments.allowances, []);
});
