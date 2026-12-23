// `sign release` with SATO_AGENT_AUTHORITY=on: the owner's release clears the authority's hold on the same spend too, once.

import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { freshHome, raisesInForce } from "./helpers.js";

const home = freshHome();
process.env.SATO_AGENT_AUTHORITY = "on";
const { initWallet } = await import("../src/wallet.js");
const { loadPolicy, setPolicy: setPolicyAt } = await import("../src/policy.js");
const { record, reserve } = await import("../src/ledger.js");
const { createAuthority } = await import("../src/authority/index.js");

initWallet();
raisesInForce(setPolicyAt)({ chains: "base", perTx: "none", perDay: "none" });
globalThis.fetch = async (url) => assert.fail(`made a network request: ${url}`);

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, SATO_AGENT_HOME: home }, encoding: "utf8", timeout: 60_000 });
const json = (...args) => {
  const r = run(...args, "--json");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout);
};

/** `sign release <id>` as the owner does it: asked, then run again with the code. */
function release(id) {
  const asked = run("sign", "release", id);
  assert.equal(asked.status, 5, asked.stdout + asked.stderr);
  return json("sign", "release", id, "--approve", /--approve ([0-9a-f]{8})/.exec(asked.stdout + asked.stderr)[1]);
}

const spend = (job_id, usd) => reserve(loadPolicy(), { kind: "swap", chain: "base", usd, to: "0x00000000000000000000000000000000000000bb", asset_in: "USDC", job_id });
const waiting = (entry, ref) => record({ id: entry.id, signer: "phone", signer_state: "awaiting_approval", signer_ref: ref });
const held = () => json("holds").holds.map((h) => h.job_id).sort();

test("one release clears the job's hold, and a job with an approval and a swap on the ledger is cleared once", async () => {
  const first = await spend("one-row", 5);
  waiting(first, "req-1");
  // One job, several ledger lines: the reservation, the approval, the wait at the signer.
  const swap = await spend("approve-swap", 7);
  record({ id: swap.id, approve_tx: `0x${"2".repeat(64)}` });
  waiting(swap, "req-2");
  // One job id on two reservations: the authority names each by its ledger row.
  const earlier = await spend("two-rows", 3);
  waiting(earlier, "req-3");
  const later = await spend("two-rows", 4);
  waiting(later, "req-4");
  assert.equal(createAuthority().importFromLedger().ok, true);
  const two = [`ledger:${earlier.id}`, `ledger:${later.id}`];
  assert.deepEqual(held(), ["approve-swap", "one-row", ...two].sort());

  const one = release(first.id);
  assert.deepEqual([one.released, one.job_id, one.authority_hold_cleared], [first.id, "one-row", true]);
  assert.deepEqual(held(), ["approve-swap", ...two].sort());

  const approved = release(swap.id);
  assert.deepEqual([approved.released, approved.authority_hold_cleared], [swap.id, true]);
  assert.deepEqual(held(), [...two].sort());
  assert.equal(createAuthority().get("approve-swap").state, "failed");
  assert.equal(run("sign", "release", swap.id, "--json").status, 1, "there is nothing left to release");

  const after = release(later.id);
  assert.deepEqual([after.released, after.authority_hold_cleared], [later.id, true]);
  assert.deepEqual(held(), [`ledger:${earlier.id}`], "the other reservation under the same job id is still held");
});
