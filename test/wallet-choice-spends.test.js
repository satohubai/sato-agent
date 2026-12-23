// Spending with "an account you already have", through the real command: swap and pay, on EVM and Solana, signed by the chosen
// outside wallet (test/outside-world.js).

import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { decodeFunctionData, parseTransaction, recoverTransactionAddress } from "viem";
import { KYBER_ROUTER_ABI } from "../src/swap/kyber-abi.js";
import { compiledOf, EVM, folder, ROUTER, seen, signedBy, SVM, USDC, useSolanaSwap } from "./outside-world.js";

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
