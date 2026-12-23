// "An account you already have", start to finish through the real command: a new folder, limits set once, the outside wallet
// chosen with the owner's yes, then send, swap and pay inside the limits with no further question, a send over the limit refused,
// and the folder's own wallet again after `wallet use local`.

import assert from "node:assert/strict";
import test from "node:test";
import { recoverTransactionAddress } from "viem";
import { EVM, folder, seen, TO } from "./outside-world.js";

const send = (amount) => ["send", "--chain", "base", "--to", TO, "--amount", amount, "--asset", "USDC"];
const signer = (tx) => recoverTransactionAddress({ serializedTransaction: tx });

test("one choice of wallet and one set of limits: send, swap and pay then run with no prompt, over the limit refuses, and local signs again", async () => {
  const w = await folder({ choose: [], ops: ["signTx", "signTypedData"] });
  await w.owner("wallet", "use", "external-command", "evm");
  const requests = () => w.ledger().filter((r) => r.kind === "approval" && r.status === "requested").length;
  const asked = requests();
  assert.ok(asked > 0, "the choice itself was the owner's yes");

  const before = seen.sent.length;
  for (const args of [send("2"), ["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "100"], ["pay", "https://x402.test/evm", "--chain", "base"]]) {
    const r = await w.run(args);
    assert.equal(r.status, 0, `${args[0]}: ${r.all}`);
    assert.doesNotMatch(r.all, /--approve [0-9a-f]{8}/, args[0]);
  }
  assert.equal(requests(), asked, "no approval was asked of the owner");
  const sent = seen.sent.slice(before);
  assert.equal(sent.length, 3, "the send, the approval and the swap");
  for (const tx of sent) assert.equal(await signer(tx), EVM);
  assert.deepEqual(w.signed(), ["evm signTx", "evm signTx", "evm signTx", "evm signTypedData"]);
  assert.deepEqual(w.spends().map((r) => [r.kind, r.signer, r.signer_address]), ["send", "swap", "x402"].map((k) => [k, "external-command", EVM]));

  const over = await w.run(send("500"));
  assert.equal(over.status, 3, over.all);
  assert.match(over.all, /max_usd_per_tx/);
  assert.equal(w.signed().length, 4);

  await w.owner("wallet", "use", "local", "evm");
  const own = await w.run(send("1"));
  assert.equal(own.status, 0, own.all);
  assert.equal(await signer(seen.sent.at(-1)), w.mine.base);
  assert.equal(w.signed().length, 4, "the outside wallet is not asked");
  assert.notEqual(w.spends().at(-1).signer, "external-command", "the row names the folder's own wallet, not the outside one");
});
