// Compacting the authority's journal (a crash after each step reads the same state), the swap minimum checked at dispatch, and a
// standing unit cap being a raise like any other.

import assert from "node:assert/strict";
import { statSync, writeFileSync } from "node:fs";
import test from "node:test";
import { createAuthority } from "../src/authority/index.js";
import { AuthorityDamaged, baseFile, compact, journalFile, load } from "../src/authority/journal.js";
import { assertJobMinimum } from "../src/jobs.js";
import { fold, raisesBetween, setPolicy } from "../src/policy.js";
import { RAISE_DELAY_MS } from "../src/facts.js";
import { freshHome } from "./helpers.js";

test("compaction: stopped after any step, the state reads the same and the journal goes on", () => {
  for (const stopAfter of [1, 2, 3]) {
    freshHome();
    const authority = createAuthority();
    authority.stop({ by: "owner", reason: "one" });
    authority.resume({ by: "owner" });
    authority.stop({ by: "owner", reason: "two" });
    const before = load();
    compact(before, { stopAfter });
    const after = load();
    assert.deepEqual(after.state, before.state, `step ${stopAfter}: the state`);
    assert.deepEqual([after.seq, after.head], [before.seq, before.head], `step ${stopAfter}: the chain`);
    createAuthority().resume({ by: "owner" });
    const next = load();
    assert.equal(next.seq, before.seq + 1, `step ${stopAfter}: the next event`);
    assert.equal(next.state.stop, null);
  }
  assert.ok(statSync(journalFile()).size > 0);
  writeFileSync(baseFile(), '{"schema":"sato-agent.authority-base/v1","seq":1,"digest":"x","state":{}}');
  assert.throws(() => load(), AuthorityDamaged);
});

test("a swap is dispatched only with the minimum it was reserved with", () => {
  assert.doesNotThrow(() => assertJobMinimum({ min_out_units: "990" }, 990n));
  assert.doesNotThrow(() => assertJobMinimum({ min_out: "990" }, "990"));
  for (const [row, units] of [[{ min_out_units: "990" }, 989n], [{}, 990n], [{ min_out: "990" }, undefined]]) {
    assert.throws(() => assertJobMinimum(row, units), (err) => err.refusals[0].rule === "min_received_mismatch");
  }
});

test("a standing unit cap is set by the owner; adding or widening one waits 24 hours, lowering one does not", () => {
  freshHome();
  const token = "0x6982508145454Ce325dDbE47a25d4ec3d2311933";
  const first = setPolicy({ perTx: "5", perDay: "50", chains: "base" });
  assert.equal(first.policy.unit_caps, undefined);
  const added = setPolicy({ unitCaps: [`base:${token}:10:100`] });
  assert.deepEqual(added.policy.unit_caps ?? [], []);
  const later = fold(added.policy, Date.now() + RAISE_DELAY_MS + 1000);
  assert.deepEqual(later.unit_caps, [{ chain: "base", asset: token, per_tx_units: "10", per_24h_units: "100" }]);
  assert.deepEqual(raisesBetween(later, { ...later, unit_caps: [{ ...later.unit_caps[0], per_24h_units: "50" }] }), []);
  assert.deepEqual(raisesBetween(later, { ...later, unit_caps: [{ ...later.unit_caps[0], per_24h_units: "101" }] }), ["unit_caps widened"]);
  assert.deepEqual(raisesBetween(later, { ...later, unit_caps: [{ ...later.unit_caps[0], per_tx_units: null }] }), ["unit_caps widened"]);
  assert.throws(() => setPolicy({ unitCaps: ["base:nothing:1:2"] }), /--unit-cap is/);
});
