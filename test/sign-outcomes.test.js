// What a call site gets when an adapter answers with something other than a signature (src/signers/sign.js). The local wallet adapter
// never answers these two; an external one can.
import assert from "node:assert/strict";
import test from "node:test";

import { NeedsApproval, Pending } from "../src/errors.js";
import { SignerAwaiting, SignerUnknown, sign } from "../src/signers/sign.js";

const adapter = (outcome) => ({ id: "fake", signTx: async () => outcome });
const ask = (outcome) => sign(adapter(outcome), "tx", "payload", { requestId: "r-1", purpose: "solana_transfer" });

test("awaiting_approval is thrown as `needs the owner` (exit 5) and carries the signer's ref", async () => {
  await assert.rejects(ask({ status: "awaiting_approval", ref: "ref-7" }), (err) => {
    assert.ok(err instanceof SignerAwaiting && err instanceof NeedsApproval);
    assert.equal(err.exitCode, new NeedsApproval({}, { code: "", expires_at: null }).exitCode);
    assert.equal(err.signer, "fake");
    assert.equal(err.ref, "ref-7");
    return true;
  });
});

test("dispatch_unknown is thrown as pending, and the adapter is asked once", async () => {
  let asked = 0;
  const once = { id: "fake", signTx: async () => (asked++, { status: "dispatch_unknown", ref: "ref-8" }) };
  await assert.rejects(sign(once, "tx", "payload", { requestId: "r-2", purpose: "solana_transfer" }), (err) => err instanceof SignerUnknown && err instanceof Pending);
  assert.equal(asked, 1);
});
