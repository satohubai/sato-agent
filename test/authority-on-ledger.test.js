// SATO_AGENT_AUTHORITY=on, at the ledger: when the authority will not dispatch a signed send, the ledger gives the spend back.

import assert from "node:assert/strict";
import test from "node:test";
import { freshHome } from "./helpers.js";

freshHome();
process.env.SATO_AGENT_AUTHORITY = "on";
const { initWallet } = await import("../src/wallet.js");
const { loadPolicy, setPolicy } = await import("../src/policy.js");
const { record, reserve, spentLast24h } = await import("../src/ledger.js");
const { Refused } = await import("../src/errors.js");
const { createAuthority } = await import("../src/authority/index.js");

test("a stop between the reservation and the send: the signed line is refused and nothing stays counted", async () => {
  initWallet();
  setPolicy({ chains: "base", perTx: "50", perDay: "100" });
  const entry = await reserve(loadPolicy(), { kind: "send", chain: "base", asset: "USDC", usd: 5, to: "0x00000000000000000000000000000000000000bb", job_id: "stop-1" });
  assert.equal(spentLast24h().usd, 5);
  createAuthority().stop({ by: "agent" });
  assert.throws(() => record({ id: entry.id, status: "signed", tx: `0x${"1".repeat(64)}` }), (e) => e instanceof Refused && e.refusals.some((r) => r.rule === "kit_stopped"));
  assert.equal(spentLast24h().usd, 0);
  assert.equal(createAuthority().jobs().filter((j) => ["reserved", "dispatched", "held"].includes(j.state)).length, 0);
});
