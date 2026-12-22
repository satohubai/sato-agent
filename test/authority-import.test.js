// importFromLedger(): over generated ledgers, what is left of the daily limit is what the ledger itself says is left, except
// where the ledger forgets an unresolved spend after 24 hours and the authority keeps holding it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { freshHome, writeOldPolicy } from "./helpers.js";
import { record, spentLast24h } from "../src/ledger.js";
import { SPEND_STATUS } from "../src/reconcile.js";
import { evaluate, loadPolicy } from "../src/policy.js";
import { paths } from "../src/store.js";
import { createAuthority } from "../src/authority/index.js";
import { FINISHED } from "../src/authority/import.js";

const HOUR = 3_600_000;
const DAY_PLUS = 24 * HOUR;

test("the statuses the import calls finished are the ledger's own", () => {
  for (const [kind, { finished, unfinished }] of Object.entries(SPEND_STATUS)) {
    if (kind === "perp") continue;
    const ours = FINISHED[kind];
    assert.ok(ours, `no statuses for "${kind}"`);
    assert.deepEqual([...ours].sort(), finished.filter((s) => s !== "failed").sort(), kind);
    for (const s of unfinished) assert.ok(!ours.includes(s), `${kind}: ${s} is unfinished`);
  }
});

/** A small seeded generator, so a failure can be run again. */
function random(seed) {
  let a = seed;
  return () => {
    a = (a * 1103515245 + 12345) % 2147483648;
    return a / 2147483648;
  };
}

const KINDS = ["send", "x402", "swap", "bridge", "order", "checkout"];

/** A synthetic folder: a policy and a ledger of finished, failed, unresolved and unpriced spends over the last three days. */
function history(seed, now, { openOld }) {
  const r = random(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  freshHome();
  const cap = pick([20, 100, 500, 1234.567891]);
  writeOldPolicy({ schema: "sato-agent.policy/v2", set_at: new Date(now - 10 * DAY_PLUS).toISOString(), max_usd_per_tx: cap, max_usd_per_day: cap, allow_recipients: null, chains: ["base", "solana"], approval: "auto" });
  const count = 1 + Math.floor(r() * 14);
  let heldOld = 0;
  for (let i = 0; i < count; i++) {
    const kind = pick(KINDS);
    // Never within a minute of the 24-hour edge: the test's clock and the ledger's are read at slightly different moments.
    let age = r() * 72 * HOUR;
    if (Math.abs(age - DAY_PLUS) < 60_000) age += 2 * 60_000;
    const unpriced = kind === "send" && r() < 0.4; // only a send can be of a token with no price
    const usd = unpriced ? null : Math.round(r() * 40 * 1e6) / 1e6;
    let fate = pick(["finished", "finished", "failed", "open"]);
    if (fate === "open" && age >= DAY_PLUS && !openOld) fate = "finished";
    const id = `${seed}-${i}`;
    const ts = new Date(now - age).toISOString();
    record({ id, ts, kind, status: "submitted", chain: pick(["base", "solana"]), usd, ...(unpriced ? { unpriced: true } : {}), to: "0xabc" });
    if (fate === "finished") record({ id, status: pick(SPEND_STATUS[kind].finished.filter((s) => s !== "failed")) });
    else if (fate === "failed") record({ id, status: "failed", reason: "synthetic" });
    else {
      if (r() < 0.5) record({ id, status: pick(SPEND_STATUS[kind].unfinished) });
      if (age >= DAY_PLUS && !unpriced) heldOld += Math.round(usd * 1e6);
    }
  }
  return { cap, heldOld };
}

const left = (cap, micro) => Math.max(0, Math.floor(cap * 1e6 + 1e-7) - micro) / 1e6;

function compare(seed, { openOld }) {
  const now = Date.now();
  const { cap, heldOld } = history(seed, now, { openOld });
  const before = [fs.readFileSync(paths.ledger()), fs.readFileSync(paths.policy()), fs.readFileSync(paths.integrity())];
  const authority = createAuthority({ now: () => now });
  const got = authority.importFromLedger();
  assert.equal(got.ok, true, `seed ${seed}`);
  for (const [i, path] of [paths.ledger(), paths.policy(), paths.integrity()].entries()) assert.ok(before[i].equals(fs.readFileSync(path)), `seed ${seed}: ${path} was not changed`);

  const old = spentLast24h(now);
  const oldMicro = Math.round(old.usd * 1e6);
  const ours = authority.spent();
  assert.equal(ours.usd_micro, oldMicro + heldOld, `seed ${seed}: taken`);
  assert.equal(ours.held_micro, heldOld, `seed ${seed}: held`);
  assert.equal(ours.remaining_usd, left(cap, oldMicro + heldOld), `seed ${seed}: left`);
  assert.equal(ours.swaps >= old.swaps, true, `seed ${seed}: swaps`);
  if (!heldOld) assert.equal(ours.swaps, old.swaps, `seed ${seed}: swaps`);

  // The same next spend gets the same answer, unless an old unresolved one is what stands in the way.
  const usd = Math.round(random(seed + 7)() * cap * 1e6) / 1e6 + 0.000001;
  const spend = { kind: "send", chain: "base", usd, to: "0xabc" };
  const oldSays = evaluate(loadPolicy(), spend, old).length === 0;
  const newSays = authority.reserve({ client: "cli", terms: { operation: "send", chain: "base", usd, payee: "0xabc" } }).decision === "allow";
  if (!heldOld) assert.equal(newSays, oldSays, `seed ${seed}: next spend of ${usd}`);
  else assert.ok(oldSays || !newSays, `seed ${seed}: the authority is never looser than the ledger`);
  return heldOld;
}

test("40 generated histories: what is left matches the ledger's own arithmetic", () => {
  for (let seed = 1; seed <= 40; seed++) assert.equal(compare(seed, { openOld: false }), 0);
});

test("40 histories with old unresolved spends: the difference is exactly what the ledger forgot", () => {
  let cases = 0;
  for (let seed = 1001; seed <= 1040; seed++) if (compare(seed, { openOld: true })) cases += 1;
  assert.ok(cases >= 10, `only ${cases} histories had an old unresolved spend`);
});

test("the pause, the waiting raises and the open items carry over; a second import and a frozen folder are refused", () => {
  const now = Date.now();
  freshHome();
  writeOldPolicy({ schema: "sato-agent.policy/v2", set_at: new Date(now).toISOString(), max_usd_per_tx: 5, max_usd_per_day: 50, allow_recipients: null, chains: ["base"], approval: "ask", pending: { per_tx: { values: { max_usd_per_tx: 40 }, requested_at: new Date(now).toISOString(), effective_at: new Date(now + DAY_PLUS).toISOString() } } });
  record({ id: "open", kind: "swap", status: "submitted", chain: "base", usd: 3 });
  record({ id: "open", status: "signed", tx: "0xfeed" });
  record({ id: "p", kind: "perp", status: "reserved", notional_usd: 100 });
  const clock = { t: now };
  const authority = createAuthority({ now: () => clock.t });
  assert.deepEqual(authority.importFromLedger(), { ok: true, jobs: 1, skipped: { perp: 1 } });
  const job = authority.get("ledger:open");
  assert.deepEqual([job.state, job.provider_ref, job.terms.operation], ["held", "0xfeed", "swap"]);
  const ask = authority.reserve({ client: "cli", terms: { operation: "send", chain: "base", usd: 20, payee: "0xabc" } });
  assert.deepEqual([ask.decision, ask.refusals.map((r) => r.rule), ask.owner_approval], ["refuse", ["max_usd_per_tx"], true]);
  clock.t = now + DAY_PLUS + 1000;
  assert.equal(authority.reserve({ client: "cli", terms: { operation: "send", chain: "base", usd: 20, payee: "0xabc" } }).decision, "allow", "the raise took effect at its time");
  assert.deepEqual(authority.importFromLedger(), { ok: false, reason: "not_empty" });

  fs.appendFileSync(paths.ledger(), "not a ledger line\n");
  const frozen = createAuthority().importFromLedger();
  assert.deepEqual([frozen.ok, frozen.reason], [false, "frozen"]);
});
